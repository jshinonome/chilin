import {
  DateDay, DateMillisecond, Decimal, DenseUnion, Dictionary, DurationNanosecond, Field, FixedSizeList, Int8, Int64,
  LargeList, List, Map_, Struct, Table, TimeNanosecond, TimestampMicrosecond, TimestampMillisecond,
  TimestampNanosecond, Uint64, Utf8, makeData, makeVector, tableFromArrays, vectorFromArray,
} from 'apache-arrow';
import { expect, test } from 'vitest';
import { ChiliConnection, tableToRows } from '../src/index';

// Arrow's timestamp builder accepts milliseconds, so supply exact integer ticks directly.
function ticks(type, ...values) {
  return makeVector(makeData({ type, data: BigInt64Array.from(values) }));
}

test('returns plain objects and keeps nulls, false, zero and empty strings distinct', () => {
  const table = tableFromArrays({
    id: vectorFromArray([0n, null], new Int64()),
    label: ['', null],
    active: [false, null],
    score: [1.25, null],
    day: vectorFromArray([new Date(-86400000), null], new DateDay()),
    dt: vectorFromArray([new Date(123), null], new TimestampMillisecond()),
    ts: vectorFromArray([new Date(0), null], new TimestampNanosecond()),
  });
  const rows = tableToRows(table);
  expect(Object.getPrototypeOf(rows[0])).toBe(Object.prototype);
  expect(rows).toStrictEqual([
    { id: 0, label: '', active: false, score: 1.25, day: new Date(-86400000), dt: new Date(123), ts: new Date(0) },
    { id: null, label: null, active: null, score: null, day: null, dt: null, ts: null },
  ]);
  expect(table.getChild('id').get(0)).toBe(0n);
});

test('64-bit integers default to numbers and support lossless bigint conversion', () => {
  const table = tableFromArrays({
    signed: vectorFromArray([-9007199254740993n, null], new Int64()),
    unsigned: vectorFromArray([18446744073709551615n, null], new Uint64()),
  });
  expect(tableToRows(table)[0]).toStrictEqual({
    signed: Number(-9007199254740993n), unsigned: Number(18446744073709551615n),
  });
  expect(tableToRows(table, { useBigInt: true })).toStrictEqual([
    { signed: -9007199254740993n, unsigned: 18446744073709551615n },
    { signed: null, unsigned: null },
  ]);
});

test('dateToMillisecond and includeNanosecond work independently at millisecond boundaries', () => {
  const table = tableFromArrays({
    day: vectorFromArray([new Date(-86400000), new Date(0)], new DateMillisecond()),
    dt: ticks(new TimestampMillisecond(), -1n, 1n),
    ts: ticks(new TimestampNanosecond(), -1n, 1704067200123999999n),
  });
  expect(tableToRows(table, { dateToMillisecond: true })).toStrictEqual([
    { day: -86400000, dt: -1, ts: new Date(-1) },
    { day: 0, dt: 1, ts: new Date(1704067200123) },
  ]);
  expect(tableToRows(table, { includeNanosecond: true })).toStrictEqual([
    { day: new Date(-86400000), dt: new Date(-1), ts: '1969-12-31T23:59:59.999999999' },
    { day: new Date(0), dt: new Date(1), ts: '2024-01-01T00:00:00.123999999' },
  ]);
});

test('connection options apply to nested values across slices and batches', () => {
  const client = new ChiliConnection({
    port: 1800, useBigInt: true, dateToMillisecond: true, includeNanosecond: true,
  });
  const type = new Struct([
    new Field('ids', new List(new Field('id', new Int64(), true)), true),
    new Field('date', new DateDay(), true),
    new Field('timestamp', new TimestampNanosecond(), true),
  ]);
  const details = vectorFromArray([
    { ids: [1n], date: new Date(0), timestamp: new Date(0) },
    null,
    { ids: [9007199254740993n, null], date: new Date(86400000), timestamp: new Date(0) },
    { ids: [], date: null, timestamp: null },
  ], type);
  details.data[0].children[2].values[2] = 1704067200123456789n;
  const table = tableFromArrays({ details, active: [true, false, true, null] });
  const sliced = table.slice(2).concat(table.slice(1, 2));
  expect(client.tableToRows(sliced)).toStrictEqual([
    { details: { ids: [9007199254740993n, null], date: 86400000, timestamp: '2024-01-01T00:00:00.123456789' }, active: true },
    { details: { ids: [], date: null, timestamp: null }, active: null },
    { details: null, active: false },
  ]);
});

test('time, duration and microsecond timestamps use the Chili string formats', () => {
  const table = tableFromArrays({
    time: ticks(new TimeNanosecond(), 3723000000001n),
    duration: ticks(new DurationNanosecond(), -86400123456789n),
    ts: ticks(new TimestampMicrosecond(), 123456n),
  });
  expect(tableToRows(table, { includeNanosecond: true })).toStrictEqual([
    { time: '01:02:03.000000001', duration: '-1D00:00:00.123456789', ts: '1970-01-01T00:00:00.123456000' },
  ]);
});

test('converts map entries, dictionary values and fixed and large lists recursively', () => {
  const entries = new Struct([new Field('key', new Utf8()), new Field('value', new Int64(), true)]);
  const item = new Field('item', new Int64(), true);
  const table = tableFromArrays({
    prices: vectorFromArray([new Map(), new Map([['a', 1n], ['b', null]]), null], new Map_(new Field('entries', entries))),
    code: vectorFromArray([3n, 3n, null], new Dictionary(new Int64(), new Int8())),
    pair: vectorFromArray([[1n, 2n], [4n, null], null], new FixedSizeList(2, item)),
    list: vectorFromArray([[3n], [null, 5n], []], new LargeList(item)),
  });
  expect(tableToRows(table.slice(1))).toStrictEqual([
    { prices: new Map([['a', 1], ['b', null]]), code: 3, pair: [4, null], list: [null, 5] },
    { prices: null, code: null, pair: null, list: [] },
  ]);
});

test('formats decimals exactly, including negative values smaller than one', () => {
  const price = makeVector(makeData({
    type: new Decimal(2, 20),
    data: Uint32Array.of(1, 2097152, 0, 0, -1, -1, -1, -1),
  }));
  const change = makeVector(makeData({
    type: new Decimal(3, 12, 64),
    data: Uint32Array.of(-1, -1, 1000, 0),
  }));
  expect(tableToRows(tableFromArrays({ price, change }))).toStrictEqual([
    { price: '90071992547409.93', change: '-0.001' }, { price: '-0.01', change: '1.000' },
  ]);
});

test('union members use the selected child and its offset', () => {
  const type = new DenseUnion([2, 7], [new Field('id', new Int64()), new Field('ts', new TimestampNanosecond())]);
  const mixed = makeVector(makeData({
    type, length: 2, typeIds: Int8Array.of(7, 2), valueOffsets: Int32Array.of(0, 0),
    children: [ticks(new Int64(), 3n).data[0], ticks(new TimestampNanosecond(), 1n).data[0]],
  }));
  expect(tableToRows(tableFromArrays({ mixed }), { includeNanosecond: true })).toStrictEqual([
    { mixed: '1970-01-01T00:00:00.000000001' }, { mixed: 3 },
  ]);
});

test('handles empty tables and rejects non-tables and ambiguous field names', () => {
  expect(tableToRows(new Table())).toStrictEqual([]);
  expect(() => tableToRows([])).toThrow(TypeError);
  const duplicate = tableFromArrays({ id: [1] }).selectAt([0, 0]);
  expect(() => tableToRows(duplicate)).toThrow('Duplicate Arrow field names');
});
