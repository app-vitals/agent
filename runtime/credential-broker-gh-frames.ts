/**
 * runtime/credential-broker-gh-frames.ts
 *
 * Wire framing of the `gh` route's response (credential-broker-gh.ts), shared
 * by the broker and the client (scripts/gh-broker-client.ts). No imports, so
 * the client stays dependency-free.
 *
 * A frame is `[1 byte stream id][4 bytes big-endian payload length][payload]`.
 * Stream 1 is stdout, 2 is stderr (raw bytes) and 3 is the exit code (the
 * payload is its decimal text); the exit frame is the last one. Binary
 * framing lets the client demux without parsing JSON or escaping bytes.
 */

export const GH_FRAME_STDOUT: number = 1;
export const GH_FRAME_STDERR: number = 2;
export const GH_FRAME_EXIT: number = 3;

export const GH_FRAMES_CONTENT_TYPE: string = "application/x-gh-broker-frames";

/** Largest payload of one frame; longer output is split. */
export const GH_FRAME_MAX_PAYLOAD = 64 * 1024;

export interface GhFrame {
  stream: number;
  payload: Uint8Array;
}

export function encodeGhFrame(
  stream: number,
  payload: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(5 + payload.length);
  out[0] = stream;
  new DataView(out.buffer).setUint32(1, payload.length, false);
  out.set(payload, 5);
  return out;
}

export function encodeGhExitFrame(code: number): Uint8Array<ArrayBuffer> {
  return encodeGhFrame(GH_FRAME_EXIT, new TextEncoder().encode(String(code)));
}

/** Incremental decoder: feed it chunks, get whole frames. Throws on garbage. */
export class GhFrameDecoder {
  private buf = new Uint8Array(0);

  push(chunk: Uint8Array): GhFrame[] {
    const joined = new Uint8Array(this.buf.length + chunk.length);
    joined.set(this.buf, 0);
    joined.set(chunk, this.buf.length);
    this.buf = joined;
    const frames: GhFrame[] = [];
    for (;;) {
      if (this.buf.length < 5) break;
      const stream = this.buf[0] as number;
      if (
        stream !== GH_FRAME_STDOUT &&
        stream !== GH_FRAME_STDERR &&
        stream !== GH_FRAME_EXIT
      ) {
        throw new Error(`unknown frame stream ${stream}`);
      }
      const len = new DataView(this.buf.buffer, this.buf.byteOffset).getUint32(
        1,
        false,
      );
      if (len > GH_FRAME_MAX_PAYLOAD) throw new Error("frame too large");
      if (this.buf.length < 5 + len) break;
      frames.push({ stream, payload: this.buf.slice(5, 5 + len) });
      this.buf = this.buf.slice(5 + len);
    }
    return frames;
  }

  /** True when no partial frame is buffered. */
  get idle(): boolean {
    return this.buf.length === 0;
  }
}
