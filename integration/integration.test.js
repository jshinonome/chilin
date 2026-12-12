import { spawn } from 'child_process';
import { once } from 'events';
import net from 'net';
import { setTimeout as delay } from 'timers/promises';
import { promisify } from 'util';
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
