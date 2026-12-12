/// <reference types="node" preserve="true" />
import { Buffer } from 'buffer';
import { EventEmitter } from 'events';
import net from 'net';
import tls from 'tls';
import IPC from './ipc';
import { convertTable } from './rows';
import { encodeMessage, FrameReader, WriteQueue } from './transport';

/**
 * @callback errorHandler
 * @param {Error|null} err
 */

/**
 * @callback queryHandler
 * @param {Error|null} err
 * @param {any} res
 */

/**
 * @typedef {Object} TableToRowsOptions
 * @property {boolean} [useBigInt] Keep signed and unsigned 64-bit integers as bigint.
 * @property {boolean} [includeNanosecond] Format timestamps with nine fractional digits.
 * @property {boolean} [dateToMillisecond] Return dates and datetimes as Unix milliseconds.
 */

/**
 * Convert an Arrow table to plain JavaScript row objects.
 * @param {import('apache-arrow').Table} table
 * @param {TableToRowsOptions} [options]
 * @returns {Array<Record<string, unknown>>}
 */
export function tableToRows(table, options = {}) {
  return convertTable(table, options);
}

export class ChiliConnection extends EventEmitter {
  /** @private */
  connectingSocket = null;
  /** @private */
  reader = new FrameReader();
  /** @private */
  writer = null;

  /**
   * @param {Object} socketArgs
   * @param {string} [socketArgs.host]
   * @param {number} socketArgs.port
   * @param {string} [socketArgs.user]
   * @param {string} [socketArgs.password]
   * @param {boolean} [socketArgs.useBigInt]
   * @param {boolean} [socketArgs.useTLS]
   * @param {number} [socketArgs.socketTimeout] Idle timeout during setup and after login, in milliseconds. Zero disables it.
   * @param {boolean} [socketArgs.socketNoDelay]
   * @param {boolean} [socketArgs.includeNanosecond]
   * @param {boolean} [socketArgs.dateToMillisecond] Decode dates and datetimes as Unix milliseconds.
   */
  constructor(socketArgs) {
    super();
    // Reject misspelled or obsolete TLS flags before opening a plaintext socket.
    for (const key of Object.keys(socketArgs)) {
      if (key !== 'useTLS' && /tls$/i.test(key)) {
        throw new TypeError(`Unknown TLS option "${key}". Use useTLS instead.`);
      }
    }
    if (socketArgs.useTLS !== undefined && typeof socketArgs.useTLS !== 'boolean') {
      throw new TypeError('useTLS must be a boolean');
    }
    this.socketArgs = socketArgs;
    this.host = socketArgs.host ?? 'localhost';
    this.port = socketArgs.port;
    this.user = socketArgs.user ?? '';
    this.password = socketArgs.password ?? '';
    this.useBigInt = socketArgs.useBigInt ?? false;
    /** @type {net.Socket|tls.TLSSocket|null} */
    this.socket = null;
    /** @type {queryHandler[]} */
    this.callbacks = [];
    this.socketTimeout = socketArgs.socketTimeout ?? 0;
    if (!Number.isFinite(this.socketTimeout) || this.socketTimeout < 0) {
      throw new TypeError('socketTimeout must be a non-negative number of milliseconds');
    }
    this.socketNoDelay = socketArgs.socketNoDelay ?? true;
    this.useTLS = socketArgs.useTLS ?? false;
    this.includeNanosecond = socketArgs.includeNanosecond ?? false;
    this.dateToMillisecond = socketArgs.dateToMillisecond ?? false;
  }

  /**
   * Convert an Arrow table using this connection's decoding options.
   * @param {import('apache-arrow').Table} table
   * @returns {Array<Record<string, unknown>>}
   */
  tableToRows(table) {
    return tableToRows(table, this);
  }

  setSocket(socket) {
    const callbacks = [];
    const writer = new WriteQueue(socket);
    this.socket = socket;
    this.callbacks = callbacks;
    this.reader = new FrameReader();
    this.writer = writer;
    socket.setNoDelay(this.socketNoDelay);
    socket.setTimeout(this.socketTimeout);
    socket.on('end', () => {
      if (socket === this.socket) this.emit('end');
    });
    socket.on('timeout', () => {
      if (socket === this.socket) this.emit('timeout');
    });
    socket.on('error', err => {
      if (socket === this.socket) this.emit('error', err);
    });
    socket.on('data', buffer => {
      if (socket === this.socket) this.incomingMsgHandler(buffer);
    });
    socket.once('close', hadError => {
      // The next connection may already be active when this event arrives.
      if (socket === this.socket) {
        this.socket = null;
        this.writer = null;
        this.reader = new FrameReader();
        this.emit('close', hadError);
      }
      const error = writer.failure ?? new Error('LOST_CONNECTION');
      writer.cancel(error);
      for (const cb of callbacks.splice(0)) cb(error, null);
    });
  }

  auth(socket, callback) {
    const credentials = Buffer.from(`${this.user}:${this.password}\x09\x00`, 'ascii');
    socket.once('data', buffer => {
      if (buffer.length !== 1) {
        callback(new Error('INVALID_AUTH_RESPONSE'));
      } else if (buffer[0] < 9) {
        callback(new Error('UNSUPPORTED_IPC_VERSION<=' + buffer[0]));
      } else {
        callback(null);
      }
    });
    socket.write(credentials);
  }

  /** @param {errorHandler} callback */
  connect(callback) {
    if (typeof callback !== 'function') throw new TypeError('connect requires a callback');
    if (this.user === '') this.user = process.env.USER ?? '';
    const previous = this.socket ?? this.connectingSocket;
    const { host, port } = this;
    const onConnect = () => {
      if (socket === this.connectingSocket) this.auth(socket, finish);
    };
    const socket = this.useTLS
      ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: true }, onConnect)
      : net.connect(port, host, onConnect);

    let settled = false;
    const onClose = () => finish(new Error('ERR_CONNECTION_CLOSED - Wrong Credentials?'));
    const onTimeout = () => {
      const error = new Error('Connection timed out during setup');
      error.code = 'ETIMEDOUT';
      finish(error);
    };
    const finish = err => {
      if (settled) return;
      settled = true;
      socket.removeListener('close', onClose);
      socket.removeListener('error', finish);
      socket.removeListener('timeout', onTimeout);
      if (socket !== this.connectingSocket) {
        err = new Error('LOST_CONNECTION');
      } else {
        this.connectingSocket = null;
      }
      if (err) socket.destroy();
      else this.setSocket(socket);
      callback(err);
    };
    socket.once('error', finish);
    socket.once('close', onClose);
    if (this.socketTimeout) socket.setTimeout(this.socketTimeout, onTimeout);
    this.connectingSocket = socket;
    this.socket = null;
    this.writer = null;
    if (previous) {
      this.reader = new FrameReader();
      this.callbacks = [];
      previous.destroy();
    }
  }

  /** @param {() => void} [callback] */
  close(callback) {
    const socket = this.socket ?? this.connectingSocket;
    if (!socket) {
      if (callback) process.nextTick(callback);
      return;
    }
    if (callback) socket.once('close', () => callback());
    if (this.writer) {
      this.writer.end();
    } else {
      this.connectingSocket = null;
      socket.destroy();
    }
  }

  /** @private */
  getWriter() {
    if (!this.socket || this.socket.destroyed || this.socket.writableEnded) return null;
    this.writer ??= new WriteQueue(this.socket);
    return this.writer.ending ? null : this.writer;
  }

  /** @param {Buffer} buffer */
  incomingMsgHandler(buffer) {
    const reader = this.reader;
    reader.push(buffer, frame => {
      // A callback can reconnect while there are still frames in this chunk.
      if (reader !== this.reader) return;
      const type = frame[1];
      if (type === 1) {
        this.getWriter()?.send([IPC.ACK]);
        return;
      }
      let result;
      let error = null;
      try {
        result = IPC.deserialize(frame, this.useBigInt, this.includeNanosecond, this.dateToMillisecond);
        if (result instanceof Error) error = result;
      } catch (err) {
        error = err;
      }
      if (type === 2) {
        const callback = this.callbacks.shift();
        if (callback) callback(error, error ? null : result);
      } else if (type === 0 && Array.isArray(result) && result[0] === 'upd') {
        this.emit('upd', result[1], result[2]);
      }
    });
  }

  /** @private */
  sendQuery(param, type, callback) {
    const expectsReply = type === 1;
    if ((expectsReply || callback !== undefined) && typeof callback !== 'function') {
      throw new TypeError('Expected a callback function');
    }

    let writer, parts;
    try {
      if ((!Array.isArray(param) && typeof param !== 'string') || !param.length) {
        throw new TypeError('Expected a non-empty query or function call');
      }
      writer = this.getWriter();
      if (!writer) throw new Error('LOST_CONNECTION');
      parts = encodeMessage(IPC.serialize(param), type);
    } catch (error) {
      if (!callback) throw error;
      if (expectsReply) callback(error, null);
      else callback(error);
      return;
    }

    if (expectsReply) this.callbacks.push(callback);
    writer.send(parts, expectsReply ? undefined : callback);
  }

  /**
   * @param {string|Array} param
   * @param {queryHandler} callback
   */
  sync(param, callback) {
    this.sendQuery(param, 1, callback);
  }

  /**
   * @param {string|Array} param
   * @param {errorHandler} [callback]
   */
  asyn(param, callback) {
    this.sendQuery(param, 0, callback);
  }
}
