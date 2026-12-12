import { Buffer } from 'buffer';

const HEADER_SIZE = 16;

export function encodeMessage(payload, type) {
  const header = Buffer.alloc(HEADER_SIZE);
  header[0] = 1;
  header[1] = type;
  header.writeBigUInt64LE(BigInt(payload.reduce((size, part) => size + part.length, 0)), 8);
  return [header, ...payload];
}

// Each socket owns a reader. Keep slices of incomplete payloads and copy them
// only once, when the whole frame has arrived.
export class FrameReader {
  constructor() {
    this.header = Buffer.alloc(HEADER_SIZE);
    this.headerBytes = 0;
    this.remaining = 0;
    this.parts = [];
  }

  push(chunk, onFrame) {
    while (chunk.length) {
      if (this.headerBytes < HEADER_SIZE) {
        const copied = chunk.copy(this.header, this.headerBytes);
        this.headerBytes += copied;
        if (this.headerBytes < HEADER_SIZE) return;
        chunk = chunk.subarray(copied);
        this.remaining = Number(this.header.readBigUInt64LE(8));
      }

      const size = Math.min(this.remaining, chunk.length);
      if (size) this.parts.push(chunk.subarray(0, size));
      chunk = chunk.subarray(size);
      this.remaining -= size;
      if (this.remaining) return;

      const frame = Buffer.concat([this.header, ...this.parts]);
      this.headerBytes = 0;
      this.parts = [];
      onFrame(frame);
    }
  }
}

// A false write result means the socket accepted that part. Resume with
// the next part on drain, keeping queries, async messages and ACKs in order.
export class WriteQueue {
  constructor(socket) {
    this.socket = socket;
    this.queue = [];
    this.blocked = false;
    this.ending = false;
    this.failure = null;
  }

  send(parts, callback) {
    this.queue.push({ parts, index: 0, callback });
    if (!this.blocked) this.flush();
  }

  flush() {
    while (this.queue.length && !this.socket.destroyed) {
      const item = this.queue[0];
      const part = item.parts[item.index++];
      const last = item.index === item.parts.length;
      let writable;
      try {
        writable = this.socket.write(part, last ? item.callback : undefined);
      } catch (error) {
        // A partial frame cannot be resumed safely. Close will fail its
        // callbacks and any requests waiting behind it.
        this.failure = error;
        this.socket.destroy();
        return;
      }
      if (last) this.queue.shift();
      if (writable === false) {
        this.blocked = true;
        this.socket.once('drain', () => {
          this.blocked = false;
          this.flush();
        });
        return;
      }
    }
    if (this.ending && !this.socket.destroyed && !this.socket.writableEnded) this.socket.end();
  }

  end() {
    if (this.ending) return;
    this.ending = true;
    if (!this.queue.length) this.socket.end();
  }

  cancel(error) {
    for (const item of this.queue.splice(0)) {
      if (item.callback) item.callback(error);
    }
  }
}
