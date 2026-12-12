import { spawn } from 'child_process';
import { once } from 'events';
import net from 'net';
import { setTimeout as delay } from 'timers/promises';
import { promisify } from 'util';
import { Table } from 'apache-arrow';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { ChiliConnection } from '../src/index';

const host = '127.0.0.1';
let server;
let port;
let client;

beforeAll(async () => {
  // Choose a free local port so parallel test runs can use separate processes.
  const probe = net.createServer().listen(0, host);
  await once(probe, 'listening');
  port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));

  server = spawn(process.env.CHILI_BIN || 'chili', ['--headless', '-p', String(port)], {
    stdio: 'ignore',
  });
  await once(server, 'spawn');
});

beforeEach(async () => {
  client = new ChiliConnection({ host, port });
  const connect = promisify(client.connect.bind(client));
  const deadline = Date.now() + 3000;
  while (true) {
    if (server.exitCode !== null) throw new Error('Chili exited before connecting');
    try {
      await connect();
      return;
    } catch (error) {
      if (error.code !== 'ECONNREFUSED' || Date.now() >= deadline) throw error;
      await delay(25);
    }
  }
});

afterEach(async () => {
  if (client) await new Promise(resolve => client.close(resolve));
});

afterAll(async () => {
  if (server?.pid && server.exitCode === null && server.signalCode === null) {
    const exit = once(server, 'exit');
    server.kill();
    await exit;
  }
});

test('connect without credentials and run the README examples', async () => {
  const sync = promisify(client.sync.bind(client));
  await expect(sync('sum(range(10))')).resolves.toBe(45);
  await expect(sync(['+', 3, 8])).resolves.toBe(11);
});

test('all pipelined queries receive their own replies', async () => {
  const sync = promisify(client.sync.bind(client));
  const numbers = Array.from({ length: 32 }, (_, i) => i + 1);
  const replies = await Promise.all(numbers.map(n => sync(String(n))));
  expect(replies).toEqual(numbers);
});

test('dateToMillisecond returns Unix milliseconds for dates and datetimes', async () => {
  const sync = promisify(client.sync.bind(client));
  const datetime = '2022.10.03T14:24:00.123';
  const ms = Date.UTC(2022, 9, 3, 14, 24, 0, 123);
  await expect(sync(datetime)).resolves.toStrictEqual(new Date(ms));
  client.dateToMillisecond = true;
  await expect(sync('1969.12.31')).resolves.toBe(-86400000);
  await expect(sync('1970.01.01')).resolves.toBe(0);
  await expect(sync(datetime)).resolves.toBe(ms);
});

test('dataframes stay Arrow tables until converted with the connection options', async () => {
  const sync = promisify(client.sync.bind(client));
  client.useBigInt = true;
  client.includeNanosecond = true;
  client.dateToMillisecond = true;
  const table = await sync('([]id:9007199254740993 2, sym:`a`b, day:1970.01.02 1969.12.31, ' +
    'dt:1970.01.01T00:00:00.123 1970.01.01T00:00:00.000, ' +
    'ts:2024.01.01D00:00:00.123456789 1970.01.01D00:00:00.000000000)');
  expect(table).toBeInstanceOf(Table);
  expect(client.tableToRows(table)).toStrictEqual([
    { id: 9007199254740993n, sym: 'a', day: 86400000, dt: 123, ts: '2024-01-01T00:00:00.123456789' },
    { id: 2n, sym: 'b', day: -86400000, dt: 0, ts: '1970-01-01T00:00:00.000000000' },
  ]);
});

test('a failed query is followed by a successful query', async () => {
  const sync = promisify(client.sync.bind(client));
  await expect(sync('unboundVariableForChilinTest')).rejects.toThrow('unboundVariableForChilinTest');
  await expect(sync('18')).resolves.toBe(18);
});

test('async write completes', async () => {
  await promisify(client.asyn.bind(client))('18');
});

test('lost connection while querying', async () => {
  const reply = promisify(client.sync.bind(client))('18');
  client.socket.destroy();
  await expect(reply).rejects.toThrow('LOST_CONNECTION');
});
