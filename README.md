# chilin

[![](https://img.shields.io/npm/dm/chilin?labelColor=4a148c&color=9c27b0&style=flat)](https://www.npmjs.com/package/chilin)

A Node.js client for Chili.

## Quick Start

### Connect to a chili Process

```javascript
const { ChiliConnection } = require("chilin");
const chili = new ChiliConnection({ port: 1800 });
chili.connect((err) => {
  if (err) throw err;
  console.log("connected");
  // send query from here
});
```

### Connect to a TLS-protected chili Process

Set `useTLS: true` and use a hostname that matches the server certificate.
The client verifies the certificate and hostname. Plain TCP is the default.
The constructor rejects unrecognized TLS flags and non-boolean `useTLS` values.

```javascript
const { ChiliConnection } = require("chilin");
const chili = new ChiliConnection({ port: 1800, useTLS: true });
chili.connect((err) => {
  if (err) throw err;
  console.log("connected");
  // send query from here
});
```

### Connect to a chili Process with Credentials

```javascript
const { ChiliConnection } = require("chilin");
const chili = new ChiliConnection({
  port: 1800,
  user: "user",
  password: "password",
});
chili.connect((err) => {
  if (err) throw err;
  console.log("connected");
  // send query from here
});
```

### Send a Sync Query

Run queries after `connect` succeeds. Each `sync` callback receives
`(err, result)`. A server error or an empty query calls it with `(err, null)`.
Both query methods reject empty input and unsupported arguments before sending
any bytes. Use `null` for missing values. Dictionary keys must be strings.

```javascript
chili.sync("sum(range(10))", (err, res) => {
  if (err) throw err;
  console.log("result: ", res);
  // result: 45
});
```

### Send a Sync Function Call

```javascript
chili.sync(["+", 3, 8], (err, res) => {
  if (err) throw err;
  console.log("result: ", res);
  // result: 11
});
```

### Send an Async Query

The optional `asyn` callback reports local validation and write errors.
Without a callback, invalid input throws. A successful write does not confirm
that the server executed the query.

```javascript
chili.asyn("show(99)", (err) => {
  if (err) throw err;
});
```

### Send an Async Function Call

```javascript
chili.asyn(["show", 99], (err) => {
  if (err) throw err;
});
```

### Subscribe

The server can publish `["upd", table, data]` to trigger the `upd` event.
The subscription function and its parameters depend on your server.

```javascript
chili.on("upd", (table, data) => {
  console.log(table, data);
});

chili.sync(["sub", ["trade", "quote"]], (err, _res) => {
  if (err) throw err;
});
```

### Close chili Connection

```javascript
chili.close(() => {
  console.log("closed");
});
```

The optional `socketTimeout` sets the idle timeout in milliseconds. The default
of `0` disables it. During connection setup, a timeout closes the socket and
passes an error with code `ETIMEDOUT` to the `connect` callback. After login,
the client emits `timeout` and stays connected until you call `close()`.

## Development

The development tools were tested with Node.js 26. Run `npm install` to install them.

- `npm run lint` checks the source, tests, and configuration with ESLint.
- `npm test` runs the codec, connection, and table conversion tests with Vitest.
- `npm run integration` starts a temporary local `chili` process and tests
  live queries. Install the latest runtime in a Python virtual environment with
  `python -m pip install --upgrade chili-pie`. The suite passed with `chili-pie`
  0.11.13. Set `CHILI_BIN` to select another path to the executable.
- `npm run build` runs the unit tests, generates declarations with TypeScript 7,
  builds the CommonJS bundle and creates an npm tarball.

## Data Types

### Deserialization

By default, `ChiliConnection` decodes `date` and `datetime` as JavaScript `Date`
objects. Set `dateToMillisecond: true` to receive numbers in milliseconds since
1970-01-01 00:00:00 UTC. For example, 1970-01-02 at midnight UTC becomes
`86400000`. This applies to individual values and series.

`includeNanosecond` controls timestamps separately. `useBigInt` controls i64 and u64 values.

#### Atom

| chili type | javascript type                                    |
| ---------- | -------------------------------------------------- |
| boolean    | Boolean                                            |
| u8         | Number                                             |
| i16        | Number                                             |
| i32        | Number                                             |
| i64        | if useBigInt is true then BigInt else Number       |
| f32        | Number                                             |
| f64        | Number                                             |
| string     | String                                             |
| symbol     | String                                             |
| date       | Number if dateToMillisecond is true, otherwise Date |
| time       | String                                             |
| datetime   | Number if dateToMillisecond is true, otherwise Date |
| timestamp  | if includeNanosecond is true then String else Date |
| duration   | String                                             |
| function   | String                                             |

#### Series (Vector)

| chili type  | javascript type                                        |
| ----------- | ------------------------------------------------------ |
| boolean     | boolean[]                                              |
| u8          | number[]                                               |
| i8          | number[]                                               |
| i16         | number[]                                               |
| u16         | number[]                                               |
| i32         | number[]                                               |
| u32         | number[]                                               |
| i64         | if useBigInt is true then bigint[] else number[]       |
| u64         | if useBigInt is true then bigint[] else number[]       |
| f32         | number[]                                               |
| f64         | number[]                                               |
| date        | number[] if dateToMillisecond is true, otherwise Date[] |
| time        | string[]                                               |
| datetime    | number[] if dateToMillisecond is true, otherwise Date[] |
| timestamp   | if includeNanosecond is true then string[] else Date[] |
| duration    | string[]                                               |
| string      | string[]                                               |
| categorical | string[]                                               |

#### Collection

| chili type | javascript type |
| ---------- | --------------- |
| list       | Array           |
| dict       | Map             |
| dataframe  | Table           |

#### Convert an Arrow table to rows

Dataframe queries and subscription updates return an Apache Arrow `Table`.
Call `chili.tableToRows(table)` to get an array of plain objects using the
connection's `useBigInt`, `dateToMillisecond`, and `includeNanosecond` settings.
The original table stays unchanged.

```javascript
chili.sync("([]id:1 2, day:1970.01.01 1970.01.02)", (err, table) => {
  if (err) throw err;
  const rows = chili.tableToRows(table);
  console.log(rows[0]); // { id: 1, day: 1970-01-01T00:00:00.000Z }
});
```

To choose settings for a single conversion, use the standalone helper.
All three options default to `false`.

```javascript
const { tableToRows } = require("chilin");
const rows = tableToRows(table, {
  useBigInt: true,
  dateToMillisecond: true,
  includeNanosecond: true,
});
```

- Enable `useBigInt` to preserve 64-bit integers outside JavaScript's safe
  integer range. Converting them to `number` can round them.
- `dateToMillisecond` applies to dates and second or millisecond datetimes.
  Microsecond and nanosecond timestamps become `Date` objects by default.
  Enable `includeNanosecond` to keep all nine fractional digits in a UTC
  string such as `2024-01-01T00:00:00.123456789`.
- Lists become arrays, structs become plain objects, and maps become `Map`
  instances. Conversion applies recursively and preserves `null` values.
  Decimals become exact strings. Duplicate field names raise a `TypeError`.

### Serialization

#### Atom

| javascript type | chili type                       |
| --------------- | -------------------------------- |
| Boolean         | boolean                          |
| BigInt          | i64                              |
| Number          | i64 if isInteger(value) else f64 |
| String          | string                           |
| Date            | datetime                         |
| null            | null                             |

#### Collection

| javascript type     | chili type |
| ------------------- | ---------- |
| Array               | list       |
| Table(apache-arrow) | dataframe  |
| Map or Object       | dict       |
