import { EventEmitter } from 'events';
import net from 'net';
import tls from 'tls';
import { afterEach, expect, test, vi } from 'vitest';
import { ChiliConnection } from '../src/index';
import IPC from '../src/ipc';

function fakeSocket() {
  const socket = new EventEmitter();
  socket.setNoDelay = vi.fn();
  socket.setTimeout = vi.fn((ms, callback) => {
    if (ms && callback) socket.once('timeout', callback);
  });
  socket.write = vi.fn((part, callback) => {
    if (callback) callback(null);
    return true;
  });
  socket.end = vi.fn();
  socket.destroy = vi.fn(() => { socket.destroyed = true; });
  return socket;
}

function connected(options = {}) {
  const client = new ChiliConnection({ port: 1800, ...options });
  const socket = fakeSocket();
  client.setSocket(socket);
  return { client, socket };
}

function frame(value, type = 2) {
  const payload = Buffer.concat(IPC.serialize(value));
  const header = Buffer.alloc(16);
  header[0] = 1;
  header[1] = type;
  header.writeBigUInt64LE(BigInt(payload.length), 8);
  return Buffer.concat([header, payload]);
}

afterEach(() => vi.restoreAllMocks());

test('a reply can split at any header or body byte', () => {
  const { client, socket } = connected();
  const data = frame(42);
  for (let i = 1; i < data.length; i++) {
    const reply = vi.fn();
    client.sync('42', reply);
    socket.emit('data', data.subarray(0, i));
    expect(reply).not.toHaveBeenCalled();
    socket.emit('data', data.subarray(i));
    expect(reply.mock.calls).toEqual([[null, 42]]);
  }
});

test('drains all complete replies and keeps a partial trailing header', () => {
  const { client, socket } = connected();
  const reply = vi.fn();
  for (let n = 1; n <= 4; n++) client.sync(String(n), reply);
  const data = Buffer.concat([1, 2, 3, 4].map(n => frame(n)));
  socket.emit('data', data.subarray(0, 21));
  socket.emit('data', data.subarray(21, 101));
  expect(reply.mock.calls).toEqual([[null, 1], [null, 2], [null, 3]]);
  for (const byte of data.subarray(101)) socket.emit('data', Buffer.from([byte]));
  expect(reply).toHaveBeenNthCalledWith(4, null, 4);
});

test('interleaved updates, requests and replies keep their own handlers', () => {
  const { client, socket } = connected();
  const upd = vi.fn();
  const reply = vi.fn();
  client.on('upd', upd);
  client.sync('42', reply);
  const row = new Map([['price', 123]]);
  socket.emit('data', Buffer.concat([
    frame(['upd', 'trade', row], 0), frame('ping', 1), frame(42),
  ]));
  expect(upd.mock.calls).toEqual([['trade', row]]);
  expect(reply.mock.calls).toEqual([[null, 42]]);
  expect(socket.write.mock.calls.at(-1)[0]).toEqual(IPC.ACK);
  expect(() => socket.emit('data', frame(99))).not.toThrow();
});

test('query errors use the first callback argument without consuming the next reply', () => {
  const { client, socket } = connected();
  const reply = vi.fn();
  client.sync('bad', reply);
  client.sync('42', reply);
  const error = frame('unknown column');
  error[16] = 128;
  socket.emit('data', Buffer.concat([error, frame(42)]));
  expect(reply.mock.calls).toEqual([[new Error('unknown column'), null], [null, 42]]);
});

test('dateToMillisecond applies to query replies and subscription updates', () => {
  const { client, socket } = connected({ dateToMillisecond: true });
  const reply = vi.fn();
  const update = vi.fn();
  client.on('upd', update);
  client.sync('query', reply);
  socket.emit('data', frame(new Date(123)));
  socket.emit('data', frame(['upd', 'trade', { time: new Date(-1) }], 0));
  expect(reply.mock.calls).toEqual([[null, 123]]);
  expect(update.mock.calls).toEqual([['trade', new Map([['time', -1]])]]);
});

test.each([[''], [[]], [null]])('rejects empty input %p before enqueueing', invalid => {
  const { client, socket } = connected();
  const bad = vi.fn();
  const good = vi.fn();
  client.sync(invalid, bad);
  expect(bad.mock.calls).toEqual([[expect.any(TypeError), null]]);
  expect(socket.write).not.toHaveBeenCalled();
  client.sync('42', good);
  socket.emit('data', frame(42));
  expect(good.mock.calls).toEqual([[null, 42]]);
});

test('pauses writes on backpressure and resumes in order without resending bytes', () => {
  const { client, socket } = connected();
  const reply = vi.fn();
  const sent = vi.fn();
  socket.write.mockReturnValueOnce(true).mockReturnValueOnce(false);
  client.sync(['+', 1, 2], reply);
  client.asyn('18', sent);
  client.sync('42', reply);
  expect(socket.write).toHaveBeenCalledTimes(2);
  expect(reply).not.toHaveBeenCalled();
  expect(sent).not.toHaveBeenCalled();
  socket.emit('drain');
  expect(Buffer.concat(socket.write.mock.calls.map(([part]) => part))).toEqual(
    Buffer.concat([frame(['+', 1, 2], 1), frame('18', 0), frame('42', 1)])
  );
  expect(sent).toHaveBeenCalledTimes(1);
  socket.emit('data', Buffer.concat([frame(3), frame(42)]));
  expect(reply.mock.calls).toEqual([[null, 3], [null, 42]]);
});

test('disconnect during a blocked write fails all pending callbacks once', () => {
  const { client, socket } = connected();
  const reply = vi.fn();
  const sent = vi.fn();
  socket.write.mockReturnValueOnce(false);
  client.sync('42', reply);
  client.asyn('18', sent);
  socket.emit('close', true);
  expect(reply.mock.calls).toEqual([[new Error('LOST_CONNECTION'), null]]);
  expect(sent.mock.calls).toEqual([[new Error('LOST_CONNECTION')]]);
});

test('a write exception after drain fails the incomplete frame and its queue', () => {
  const { client, socket } = connected();
  const reply = vi.fn();
  const sent = vi.fn();
  const error = new Error('write failed');
  socket.write.mockReturnValueOnce(false).mockImplementationOnce(() => { throw error; });
  client.sync('42', reply);
  client.asyn('18', sent);
  socket.emit('drain');
  expect(socket.destroy).toHaveBeenCalledTimes(1);
  socket.emit('close', true);
  expect(reply.mock.calls).toEqual([[error, null]]);
  expect(sent.mock.calls).toEqual([[error]]);
});

test('reconnect isolates partial replies, callbacks and old socket events', () => {
  const { client, socket: old } = connected();
  const next = fakeSocket();
  const connect = vi.spyOn(net, 'connect').mockReturnValue(next);
  const oldReply = vi.fn();
  const newReply = vi.fn();
  const onConnect = vi.fn();
  client.sync('42', oldReply);
  old.emit('data', frame(42).subarray(0, 24));
  client.connect(onConnect);
  expect(old.destroy).toHaveBeenCalledTimes(1);
  connect.mock.calls[0].at(-1)();
  next.emit('data', Buffer.from([9]));
  expect(onConnect.mock.calls).toEqual([[null]]);
  client.sync('41', newReply);
  old.emit('data', frame(42).subarray(24));
  old.emit('close', false);
  expect(oldReply.mock.calls).toEqual([[new Error('LOST_CONNECTION'), null]]);
  expect(newReply).not.toHaveBeenCalled();
  next.emit('data', frame(41));
  expect(newReply.mock.calls).toEqual([[null, 41]]);
});

test('an authentication error followed by close settles connect once', () => {
  const socket = fakeSocket();
  const connect = vi.spyOn(net, 'connect').mockReturnValue(socket);
  const client = new ChiliConnection({ port: 1800 });
  const done = vi.fn();
  client.connect(done);
  connect.mock.calls[0].at(-1)();
  const error = new Error('connection reset');
  socket.emit('error', error);
  socket.emit('close', true);
  expect(done.mock.calls).toEqual([[error]]);
  expect(client.socket).toBeNull();
});

test('useTLS selects verified TLS and waits for a verified connection before authentication', () => {
  const socket = fakeSocket();
  const connect = vi.spyOn(tls, 'connect').mockReturnValue(socket);
  const client = new ChiliConnection({ port: 1800, host: 'db.example', useTLS: true });
  expect(client.useTLS).toBe(true);
  const done = vi.fn();
  client.connect(done);
  expect(connect).toHaveBeenCalledWith({
    host: 'db.example', port: 1800, servername: 'db.example', rejectUnauthorized: true,
  }, expect.any(Function));
  expect(socket.write).not.toHaveBeenCalled();
  const error = new Error('certificate check failed');
  socket.emit('error', error);
  expect(done.mock.calls).toEqual([[error]]);
});

test.each([{}, { useTLS: false }])('plain TCP is available with %o', options => {
  const socket = fakeSocket();
  const connect = vi.spyOn(net, 'connect').mockReturnValue(socket);
  const client = new ChiliConnection({ port: 1800, ...options });
  client.connect(vi.fn());
  expect(client.useTLS).toBe(false);
  expect(connect).toHaveBeenCalledWith(1800, 'localhost', expect.any(Function));
});

test.each([{ useTls: true }, { tls: true }, { useTLS: 'false' }, { useTLS: null }])(
  'rejects invalid TLS options before connecting with %o', options => {
    expect(() => new ChiliConnection({ port: 1800, ...options })).toThrow(/useTLS/);
  }
);

test.each([
  [undefined], [''], [[]], [['+', 1, undefined]], [['show', { missing: undefined }]],
  [['show', new Date(NaN)]], [['show', 0x8000000000000000n]],
])('invalid queries fail locally without disturbing an outstanding reply (%p)', invalid => {
  const { client, socket } = connected();
  const reply = vi.fn();
  const badSync = vi.fn();
  const badAsync = vi.fn();
  client.sync('42', reply);
  socket.write.mockClear();
  client.sync(invalid, badSync);
  client.asyn(invalid, badAsync);
  expect(badSync.mock.calls).toEqual([[expect.any(Error), null]]);
  expect(badAsync.mock.calls).toEqual([[expect.any(Error)]]);
  expect(() => client.asyn(invalid)).toThrow();
  expect(socket.write).not.toHaveBeenCalled();
  socket.emit('data', frame(42));
  expect(reply.mock.calls).toEqual([[null, 42]]);
});

test('invalid callbacks fail before changing the connection or sending bytes', () => {
  const { client, socket } = connected();
  expect(() => client.connect()).toThrow(TypeError);
  expect(() => client.sync('42')).toThrow(TypeError);
  expect(() => client.asyn('42', true)).toThrow(TypeError);
  expect(socket.destroy).not.toHaveBeenCalled();
  expect(socket.write).not.toHaveBeenCalled();
});

test('socket timeout is specified in milliseconds', () => {
  const { socket } = connected({ socketTimeout: 1500 });
  expect(socket.setTimeout).toHaveBeenCalledWith(1500);
  expect(() => connected({ socketTimeout: true })).toThrow(TypeError);
});

test('a silent authentication handshake times out exactly once', () => {
  const socket = fakeSocket();
  const connect = vi.spyOn(net, 'connect').mockReturnValue(socket);
  const client = new ChiliConnection({ port: 1800, socketTimeout: 500 });
  const done = vi.fn();
  client.connect(done);
  connect.mock.calls[0].at(-1)();
  socket.emit('timeout');
  socket.emit('close', false);
  expect(done.mock.calls).toEqual([[expect.objectContaining({ code: 'ETIMEDOUT' })]]);
  expect(socket.destroy).toHaveBeenCalledTimes(1);
  expect(client.socket).toBeNull();
});

test('after login the timeout only emits an idle event', () => {
  const socket = fakeSocket();
  const connect = vi.spyOn(net, 'connect').mockReturnValue(socket);
  const client = new ChiliConnection({ port: 1800, socketTimeout: 500 });
  const done = vi.fn();
  const idle = vi.fn();
  client.on('timeout', idle);
  client.connect(done);
  connect.mock.calls[0].at(-1)();
  socket.emit('data', Buffer.from([9]));
  socket.emit('timeout');
  expect(idle).toHaveBeenCalledTimes(1);
  expect(done.mock.calls).toEqual([[null]]);
  expect(socket.destroy).not.toHaveBeenCalled();
});

test('closing during login cancels the pending connection even if auth data arrives late', () => {
  const socket = fakeSocket();
  const connect = vi.spyOn(net, 'connect').mockReturnValue(socket);
  const client = new ChiliConnection({ port: 1800 });
  const done = vi.fn();
  const closed = vi.fn();
  client.connect(done);
  connect.mock.calls[0].at(-1)();
  client.close(closed);
  socket.emit('data', Buffer.from([9]));
  socket.emit('close', false);
  expect(done.mock.calls).toEqual([[new Error('LOST_CONNECTION')]]);
  expect(closed).toHaveBeenCalledTimes(1);
  expect(client.socket).toBeNull();
});

test('close waits for blocked writes and rejects further requests', () => {
  const { client, socket } = connected();
  const sent = vi.fn();
  const closed = vi.fn();
  const rejected = vi.fn();
  socket.write.mockReturnValueOnce(false);
  client.asyn('18', sent);
  client.close(closed);
  client.sync('42', rejected);
  expect(rejected.mock.calls).toEqual([[new Error('LOST_CONNECTION'), null]]);
  expect(socket.end).not.toHaveBeenCalled();
  socket.emit('drain');
  expect(sent).toHaveBeenCalledTimes(1);
  expect(socket.end).toHaveBeenCalledTimes(1);
  socket.emit('close', false);
  expect(closed).toHaveBeenCalledTimes(1);
});

test('reconnecting from a reply drops remaining frames from the old socket', () => {
  const { client, socket } = connected();
  const next = fakeSocket();
  vi.spyOn(net, 'connect').mockReturnValue(next);
  const update = vi.fn();
  const pending = vi.fn();
  client.on('upd', update);
  client.sync('1', () => client.connect(vi.fn()));
  client.sync('2', pending);
  socket.emit('data', Buffer.concat([frame(1), frame(2), frame(['upd', 'old', 42], 0)]));
  socket.emit('close', false);
  expect(update).not.toHaveBeenCalled();
  expect(pending.mock.calls).toEqual([[new Error('LOST_CONNECTION'), null]]);
});

test('a decoding exception fails only the corresponding request', () => {
  const { client, socket } = connected();
  const bad = vi.fn();
  const good = vi.fn();
  client.sync('1', bad);
  client.sync('2', good);
  const malformed = frame(null);
  malformed[16] = 251; // i64 with no payload
  socket.emit('data', Buffer.concat([malformed, frame(2)]));
  expect(bad.mock.calls[0][0].name).toBe('RangeError');
  expect(bad.mock.calls[0][1]).toBeNull();
  expect(good.mock.calls).toEqual([[null, 2]]);
});
