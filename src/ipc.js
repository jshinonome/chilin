import { RecordBatchStreamReader, Table, tableToIPC } from 'apache-arrow';


const MS_PER_DAY = 86400000;
const PADDING = [[], [0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0], [0, 0], [0]];
/**
 *
 * @param {BigInt} ns
 * @returns {string}
 */
function bigintToDuration(ns) {
  const sign = ns < 0n ? '-' : '';
  if (ns < 0n) {
    ns = -1n * ns;
  }
  const second = ns / 1000000000n;
  const days = ns / 86400000000000n;
  const hh = second / 3600n % 24n;
  const mm = second / 60n % 60n;
  const ss = second % 60n;
  const SSS = ns % 1000000000n;
  return `${sign}${days}D${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${String(SSS).padStart(9, '0')}`;
}

/**
 *
 * @param {BigInt} ns
 * @returns {string}
 */
function bigIntToTime(ns) {
  let hh, mm, ss, SSS;
  const seconds = ns / 1000000000n;
  hh = seconds / 3600n;
  mm = seconds / 60n % 60n;
  ss = seconds % 60n;
  SSS = ns % 1000000000n;
  return [hh, mm, ss].map(val => String(val).padStart(2, '0')).join(':') + '.' + String(SSS).padStart(9, '0');
}

/**
 *
 * @param {Buffer} buffer
 * @param {boolean} useBigInt
 * @param {boolean} includeNanosecond
 * @returns {any}
 */
function deserialize(buffer, useBigInt = false, includeNanosecond = false) {
  let offset = 16;
  const read = () => {
    let cType = buffer[offset];
    offset += 4;
    switch (cType) {
      case 255: {
        // boolean
        const bool = buffer[offset] === 1;
        offset += 4;
        return bool;
      }
      case 254: {
        const u8 = buffer[offset];
        offset += 4;
        return u8;
      }
      case 253: {
        const i16 = buffer.readInt16LE(offset);
        offset += 4;
        return i16;
      }
      case 252:
      case 250: {
        // short
        const i32 = buffer.readInt32LE(offset);
        offset += 4;
        if (cType === 252) {
          return i32;
        } else {
          return new Date(i32 * MS_PER_DAY);
        }
      }
      case 251:
      case 249:
      case 248:
      case 247:
      case 246: {
        offset += 4;
        const bigI64 = buffer.readBigInt64LE(offset);
        offset += 8;
        if (cType === 251) {
          return useBigInt ? bigI64 : Number(bigI64);
        } else if (cType === 249) {
          return bigIntToTime(bigI64);
        } else if (cType === 248) {
          return new Date(Number(bigI64));
        } else if (cType === 247) {
          let timestamp = new Date(Number(bigI64 / 1000000n));
          if (includeNanosecond) {
            return timestamp.toISOString().slice(0, -1) + String(bigI64 % 1000000n).padStart(6, '0');
          } else {
            return timestamp;
          }
        } else {
          return bigintToDuration(bigI64);
        }
      }
      case 245: {
        let f32 = buffer.readFloatLE(offset);
        offset += 4;
        return f32;
      }
      case 244: {
        offset += 4;
        let f64 = buffer.readDoubleLE(offset);
        offset += 8;
        return f64;
      }
      case 0: {
        offset += 4;
        return null;
      }
      case 243:
      case 242:
      case 128: {
        let byteLen = buffer.readUInt32LE(offset);
        offset += 4;
        let s = buffer.subarray(offset, offset + byteLen).toString('utf8');
        offset += byteLen + PADDING[byteLen % 8].length;
        if (cType === 128) {
          return new Error(s);
        }
        return s;
      }
      // function: [code=154, 0, 0, 0] [lang, 0, 0, 0] [byte_len: u64] [string] [padding]
      case 154: {
        // skip lang byte (4 bytes with padding)
        offset += 4;
        let byteLen = Number(buffer.readBigUInt64LE(offset));
        offset += 8;
        let s = buffer.subarray(offset, offset + byteLen).toString('utf8');
        offset += byteLen + PADDING[byteLen % 8].length;
        return s;
      }
      // Series types 1-19
      case 1: {
        // Boolean series: [code, 0,0,0, 0,0,0,0] [byte_len: u64] [offset: u64] [length: u64] [bitmap data]
        offset += 4;
        let byteLen = Number(buffer.readBigUInt64LE(offset));
        offset += 8;
        let bitmapOffset = Number(buffer.readBigUInt64LE(offset));
        offset += 8;
        let length = Number(buffer.readBigUInt64LE(offset));
        offset += 8;
        let boolArray = new Array(length);
        for (let i = 0; i < length; i++) {
          let byteIndex = Math.floor((i + bitmapOffset) / 8);
          let bitIndex = (i + bitmapOffset) % 8;
          boolArray[i] = (buffer[offset + byteIndex] & (1 << bitIndex)) !== 0;
        }
        offset += byteLen - 16;
        return boolArray;
      }
      case 2:
      case 15: {
        // UInt8 (2) / Int8 (15)
        offset += 4;
        let byteLen = Number(buffer.readBigUInt64LE(offset));
        offset += 8;
        let length = Number(buffer.readBigUInt64LE(offset));
        offset += 8;
        let arr;
        if (cType === 2) {
          arr = new Array(length);
          for (let i = 0; i < length; i++) arr[i] = buffer[offset + i];
        } else {
          arr = new Array(length);
          for (let i = 0; i < length; i++) arr[i] = buffer.readInt8(offset + i);
        }
        offset += byteLen - 8;
        return arr;
      }
      case 3:
      case 16: {
        // Int16 (3) / UInt16 (16)
        offset += 4;
        let byteLen = Number(buffer.readBigUInt64LE(offset));
        offset += 8;
        let length = Number(buffer.readBigUInt64LE(offset));
        offset += 8;
        let arr = new Array(length);
        if (cType === 3) {
          for (let i = 0; i < length; i++) arr[i] = buffer.readInt16LE(offset + i * 2);
        } else {
          for (let i = 0; i < length; i++) arr[i] = buffer.readUInt16LE(offset + i * 2);
        }
        offset += byteLen - 8;
        return arr;
      }
      case 4:
      case 6:
      case 17: {
        // Int32 (4) / Date (6) / UInt32 (17)
        offset += 4;
        let byteLen = Number(buffer.readBigUInt64LE(offset));
        offset += 8;
        let length = Number(buffer.readBigUInt64LE(offset));
        offset += 8;
        let arr = new Array(length);
        if (cType === 6) {
          for (let i = 0; i < length; i++) arr[i] = new Date(buffer.readInt32LE(offset + i * 4) * MS_PER_DAY);
        } else if (cType === 17) {
          for (let i = 0; i < length; i++) arr[i] = buffer.readUInt32LE(offset + i * 4);
        } else {
          for (let i = 0; i < length; i++) arr[i] = buffer.readInt32LE(offset + i * 4);
        }
        offset += byteLen - 8;
        return arr;
      }
      case 5:
      case 7:
      case 8:
      case 9:
      case 10:
      case 18: {
        // Int64 (5) / Time (7) / Datetime (8) / Timestamp (9) / Duration (10) / UInt64 (18)
        offset += 4;
        let byteLen = Number(buffer.readBigUInt64LE(offset));
        offset += 8;
        let length = Number(buffer.readBigUInt64LE(offset));
        offset += 8;
        let arr = new Array(length);
        for (let i = 0; i < length; i++) {
          let val = buffer.readBigInt64LE(offset + i * 8);
          if (cType === 5) {
            arr[i] = useBigInt ? val : Number(val);
          } else if (cType === 7) {
            arr[i] = bigIntToTime(val);
          } else if (cType === 8) {
            arr[i] = new Date(Number(val));
          } else if (cType === 9) {
            let timestamp = new Date(Number(val / 1000000n));
            if (includeNanosecond) {
              arr[i] = timestamp.toISOString().slice(0, -1) + String(val % 1000000n).padStart(6, '0');
            } else {
              arr[i] = timestamp;
            }
          } else if (cType === 10) {
            arr[i] = bigintToDuration(val);
          } else {
            // UInt64 (18)
            arr[i] = useBigInt ? val : Number(val);
          }
        }
        offset += byteLen - 8;
        return arr;
      }
      case 11: {
        // Float32
        offset += 4;
        let byteLen = Number(buffer.readBigUInt64LE(offset));
        offset += 8;
        let length = Number(buffer.readBigUInt64LE(offset));
        offset += 8;
        let arr = new Array(length);
        for (let i = 0; i < length; i++) arr[i] = buffer.readFloatLE(offset + i * 4);
        offset += byteLen - 8;
        return arr;
      }
      case 12: {
        // Float64
        offset += 4;
        let byteLen = Number(buffer.readBigUInt64LE(offset));
        offset += 8;
        let length = Number(buffer.readBigUInt64LE(offset));
        offset += 8;
        let arr = new Array(length);
        for (let i = 0; i < length; i++) arr[i] = buffer.readDoubleLE(offset + i * 8);
        offset += byteLen - 8;
        return arr;
      }
      case 13:
      case 14: {
        // String (13) / Categorical (14): [code, 0,0,0, 0,0,0,0] [byte_len: u64] [length: u64] [offsets: i64*(length+1)] [data]
        offset += 4;
        let byteLen = Number(buffer.readBigUInt64LE(offset));
        offset += 8;
        let length = Number(buffer.readBigUInt64LE(offset));
        offset += 8;
        let strOffsets = new Array(length + 1);
        for (let i = 0; i <= length; i++) {
          strOffsets[i] = Number(buffer.readBigInt64LE(offset + i * 8));
        }
        let dataStart = offset + (length + 1) * 8;
        let arr = new Array(length);
        for (let i = 0; i < length; i++) {
          arr[i] = buffer.subarray(dataStart + strOffsets[i], dataStart + strOffsets[i + 1]).toString('utf8');
        }
        offset += byteLen - 8;
        return arr;
      }
      case 19: {
        // unsupported series type, skip
        offset += 4;
        let byteLen = Number(buffer.readBigUInt64LE(offset));
        offset += 8 + byteLen;
        return null;
      }
      case 90: {
        let listLen = buffer.readUInt32LE(offset);
        offset += 4;
        // skip list full length
        offset += 8;
        const array = new Array(listLen);
        for (let i = 0; i < listLen; i++) {
          array[i] = read();
        }
        return array;
      }
      case 91: {
        let dictLen = buffer.readUInt32LE(offset);
        offset += 4;
        const map = new Map();
        if (dictLen === 0) {
          return map;
        }
        // let _len = Number(buffer.readBigUInt64LE(offset));
        offset += 8;
        let keyLen = Number(buffer.readBigUInt64LE(offset));
        offset += 8;

        let offsets = new Uint32Array(buffer.buffer, buffer.byteOffset + offset, dictLen);
        let keys = buffer.subarray(offset + 4 * dictLen, offset + keyLen);
        offset += keyLen + PADDING[keyLen % 8].length;

        // let valueLen = Number(buffer.readBigUInt64LE(offset));
        offset += 8;
        // let values = buffer.subarray(offset, offset + valueLen);
        // offset += valueLen + PADDING[valueLen % 8].length;

        let prevOffset = 0;
        for (let i = 0; i < dictLen; i++) {
          let currentOffset = offsets[i];
          let key = keys.subarray(prevOffset, currentOffset).toString('utf8');
          prevOffset = currentOffset;
          let value = read();
          map.set(key, value);
        }

        return map;
      }
      case 92: {
        offset += 4;
        let byteLen = Number(buffer.readBigUInt64LE(offset));
        offset += 8;
        const reader = RecordBatchStreamReader.from(buffer.subarray(offset, offset + byteLen));
        const table = new Table(reader.readAll());
        offset += byteLen;
        return table;
      }
      // one column table
      case 93: {
        offset += 4;
        let byteLen = Number(buffer.readBigUInt64LE(offset));
        offset += 8;
        const reader = RecordBatchStreamReader.from(buffer.subarray(offset, offset + byteLen));
        const table = new Table(reader.readAll());
        offset += byteLen;
        return table;
      }
      default: {
        throw new Error('Unsupported ChiliType: ' + cType);
      }
    }
  };
  return read();
}

/**
 *
 * @param {any} obj
 * @returns {Array<Buffer>}
 */
function serialize(obj) {
  let buffers = [];
  if (obj instanceof Table) {
    const tableBuf = tableToIPC(obj, "stream");
    let header = Buffer.alloc(16);
    header.writeUInt8(92, 0);
    header.writeBigUInt64LE(BigInt(tableBuf.length), 8);
    buffers.push(header);
    buffers.push(tableBuf);
  } else if (obj instanceof Date) {
    let buffer = Buffer.alloc(16);
    const int64 = BigInt(obj.getTime());
    buffer.writeUInt8(248, 0);
    buffer.writeBigInt64LE(int64, 8);
    buffers.push(buffer);
  } else if (obj instanceof Array) {
    let arrayBuffers = [];
    for (let item of obj) {
      let itemBuffers = serialize(item);
      arrayBuffers = arrayBuffers.concat(itemBuffers);
    }
    let header = Buffer.alloc(16);
    header.writeUInt8(90, 0);
    header.writeUInt32LE(obj.length, 4);
    let length = arrayBuffers.reduce((acc, curr) => acc + curr.length, 0);
    header.writeBigUInt64LE(BigInt(length), 8);
    buffers.push(header);
    buffers = buffers.concat(arrayBuffers);
  } else if (obj === null) {
    let buffer = Buffer.alloc(8);
    return [buffer]
  } else {
    switch (typeof obj) {
      case 'number':
        if (Number.isInteger(obj)) {
          let buffer = Buffer.alloc(16);
          buffer.writeUInt8(251, 0);
          buffer.writeBigInt64LE(BigInt(obj), 8);
          return [buffer];
        } else {
          let buffer = Buffer.alloc(16);
          buffer.writeUInt8(244, 0);
          buffer.writeDoubleLE(obj, 8);
          return [buffer];
        }
      case 'boolean': {
        let buffer = Buffer.alloc(8);
        buffer.writeUInt8(255, 0);
        buffer.writeUInt8(obj ? 1 : 0, 4);
        return [buffer];
      }
      case 'string': {
        let byteLength = Buffer.byteLength(obj, 'utf8');
        let length = 8 + byteLength + PADDING[byteLength % 8].length;
        let buffer = Buffer.alloc(length);
        buffer.writeUInt8(243, 0);
        buffer.writeUInt32LE(byteLength, 4);
        buffer.write(obj, 8);
        return [buffer];
      }
      case 'bigint': {
        let buffer = Buffer.alloc(16);
        buffer.writeUInt8(251, 0);
        buffer.writeBigInt64LE(obj, 8);
        return [buffer];
      }
      // treat as a dict
      case 'object' || obj instanceof Map: {
        let entries = obj instanceof Map ? Array.from(obj) : Object.entries(obj);
        if (entries.length === 0) {
          return [Buffer.from([91, 0, 0, 0, 0, 0, 0, 0])];
        } else {
          // type(4), dict length(4), bytes length(8), keys length(8)
          let header = Buffer.alloc(24);
          header.writeUInt8(91, 0);
          header.writeUInt32LE(entries.length, 4);
          let keysLength = entries.length * 4 + entries.reduce((acc, curr) => {
            return acc + Buffer.byteLength(curr[0], 'utf8');
          }, 0);
          keysLength = keysLength + PADDING[keysLength % 8].length;
          let keysBuffer = Buffer.alloc(keysLength);
          let valueBuffers = [];
          let bytesOffset = entries.length * 4;
          let prevOffset = 0;
          for (let [index, [key, value]] of entries.entries()) {
            let keyLength = Buffer.byteLength(key, 'utf8');
            prevOffset += keyLength;
            keysBuffer.writeUint32LE(prevOffset, index * 4);
            keysBuffer.write(key, bytesOffset);
            bytesOffset += keyLength;
            valueBuffers = valueBuffers.concat(serialize(value));
          }
          let valuesLength = valueBuffers.reduce((acc, curr) => {
            return acc + curr.length;
          }, 0);
          header.writeBigUInt64LE(BigInt(keysLength + valuesLength), 8);
          header.writeBigUInt64LE(BigInt(keysLength), 16);
          buffers.push(header);
          buffers.push(keysBuffer);
          let valueLengthBuf = Buffer.alloc(8);
          valueLengthBuf.writeBigUInt64LE(BigInt(valuesLength), 0);
          buffers.push(valueLengthBuf);
          buffers = buffers.concat(valueBuffers);
        }
      }
    }
  }
  return buffers;
}

// true
const ACK = Buffer.from([1, 2, 0, 0, 0, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0, 0, 255, 0, 0, 0, 1, 0, 0, 0]);

export default { deserialize, serialize, ACK };
