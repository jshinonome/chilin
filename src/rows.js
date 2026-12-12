import { makeVector, Table, TimeUnit, Type, UnionMode } from 'apache-arrow';
import { bigintToDuration, bigIntToTime, timestampFromNs } from './ipc';

const nsPerUnit = {
  [TimeUnit.SECOND]: 1000000000n,
  [TimeUnit.MILLISECOND]: 1000000n,
  [TimeUnit.MICROSECOND]: 1000n,
  [TimeUnit.NANOSECOND]: 1n,
};

// Arrow exposes Decimal64 as unsigned. Read the signed, unscaled integer
// directly from its little-endian words for all decimal widths.
function decimalString({ type, values, stride }, index) {
  const { bitWidth, scale } = type;
  let raw = 0n;
  for (let j = stride - 1; j >= 0; j--) {
    raw = (raw << 32n) | BigInt(values[index * stride + j]);
  }
  const digits = BigInt.asIntN(bitWidth, raw).toString();
  if (scale <= 0) return digits === '0' ? digits : digits + '0'.repeat(-scale);
  const sign = digits.startsWith('-') ? '-' : '';
  const magnitude = digits.slice(sign.length).padStart(scale + 1, '0');
  return sign + magnitude.slice(0, -scale) + '.' + magnitude.slice(-scale);
}

// Build readers once per batch. A null parent hides all its child values.
function reader(data, options) {
  const read = valueReader(data, options);
  if (!data.nullCount) return read;
  return i => data.getValid(i) ? read(i) : null;
}

function valueReader(data, options) {
  const { type, values, children, valueOffsets } = data;
  const { useBigInt, dateToMillisecond, includeNanosecond } = options;
  switch (type.typeId) {
    case Type.Int:
      if (type.bitWidth === 64 && !useBigInt) return i => Number(values[i]);
      return i => values[i];
    case Type.Decimal:
      return i => decimalString(data, i);
    case Type.Timestamp:
      // Chili datetimes use milliseconds. Finer timestamps need the original
      // integer because Arrow's get() rounds them to floating-point milliseconds.
      if (type.unit === TimeUnit.NANOSECOND || type.unit === TimeUnit.MICROSECOND) {
        const scale = nsPerUnit[type.unit];
        return i => timestampFromNs(values[i] * scale, includeNanosecond);
      }
      // falls through
    case Type.Date: {
      const vector = makeVector(data);
      return dateToMillisecond ? i => vector.get(i) : i => new Date(vector.get(i));
    }
    case Type.Time:
    case Type.Duration: {
      const scale = nsPerUnit[type.unit];
      const format = type.typeId === Type.Time ? bigIntToTime : bigintToDuration;
      return i => format(BigInt(values[i]) * scale);
    }
    case Type.Struct: {
      const names = type.children.map(field => field.name);
      if (new Set(names).size !== names.length) throw new TypeError('Duplicate Arrow field names');
      const fields = children.map(child => reader(child, options));
      return i => Object.fromEntries(names.map((name, j) => [name, fields[j](i)]));
    }
    case Type.List:
    case Type.LargeList:
    case Type.FixedSizeList: {
      const item = reader(children[0], options);
      return i => {
        const start = valueOffsets ? Number(valueOffsets[i]) : i * type.listSize;
        const end = valueOffsets ? Number(valueOffsets[i + 1]) : start + type.listSize;
        const list = [];
        for (let j = start; j < end; j++) list.push(item(j));
        return list;
      };
    }
    case Type.Map: {
      const [key, value] = children[0].children.map(child => reader(child, options));
      return i => {
        const map = new Map();
        for (let j = valueOffsets[i]; j < valueOffsets[i + 1]; j++) map.set(key(j), value(j));
        return map;
      };
    }
    case Type.Dictionary: {
      const chunks = data.dictionary.data.map(chunk => ({ length: chunk.length, read: reader(chunk, options) }));
      return i => {
        let index = Number(values[i]);
        for (const chunk of chunks) {
          if (index < chunk.length) return chunk.read(index);
          index -= chunk.length;
        }
        throw new RangeError('Invalid Arrow dictionary index');
      };
    }
    case Type.Union: {
      const members = children.map(child => reader(child, options));
      return i => {
        const read = members[type.typeIdToChildIndex[data.typeIds[i]]];
        return read(type.mode === UnionMode.Dense ? valueOffsets[i] : i);
      };
    }
    default: {
      const vector = makeVector(data);
      return i => vector.get(i);
    }
  }
}

export function convertTable(table, options) {
  if (!(table instanceof Table)) throw new TypeError('Expected an Apache Arrow Table');
  const rows = [];
  for (const batch of table.batches) {
    const row = reader(batch.data, options);
    for (let i = 0; i < batch.numRows; i++) rows.push(row(i));
  }
  return rows;
}
