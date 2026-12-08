/**
 * runtime/credential-broker-redact.ts
 *
 * Removes credential values from whatever the broker hands back to the
 * caller: response bodies (streamed, so a value split across chunks is still
 * caught), response headers, and audited paths. Works on bytes, so binary
 * bodies pass through untouched unless they contain a credential.
 */

export const CREDENTIAL_REDACTED: string = "[REDACTED]";

export interface CredentialRedactor {
  /** `s` with every credential value replaced. */
  text(s: string): string;
  /** A byte stream transform that replaces every credential value. */
  stream(): TransformStream<Uint8Array, Uint8Array>;
}

const encoder = new TextEncoder();
const REDACTED_BYTES = encoder.encode(CREDENTIAL_REDACTED);

/** Earliest match in `buf` from `from`; the longest wins at a tie. */
function findEarliest(
  buf: Buffer,
  needles: readonly Buffer[],
  from: number,
): { at: number; len: number } | null {
  let best: { at: number; len: number } | null = null;
  for (const n of needles) {
    const at = buf.indexOf(n, from);
    if (at < 0) continue;
    if (!best || at < best.at || (at === best.at && n.length > best.len)) {
      best = { at, len: n.length };
    }
  }
  return best;
}

export function createRedactor(
  secrets: readonly (string | null | undefined)[],
): CredentialRedactor {
  const values = [
    ...new Set(
      secrets.filter((s): s is string => typeof s === "string" && s !== ""),
    ),
  ].sort((a, b) => b.length - a.length);
  const needles = values.map((v) => Buffer.from(v, "utf8"));
  const maxLen = needles.reduce((m, n) => Math.max(m, n.length), 0);

  return {
    text(s) {
      let out = s;
      // Longest first, so a secret containing another is replaced whole.
      for (const v of values) out = out.split(v).join(CREDENTIAL_REDACTED);
      return out;
    },
    stream() {
      if (needles.length === 0) return new TransformStream();
      let carry: Buffer = Buffer.alloc(0);
      const emit = (
        controller: TransformStreamDefaultController<Uint8Array>,
        final: boolean,
      ) => {
        const buf = carry;
        let pos = 0;
        for (;;) {
          const m = findEarliest(buf, needles, pos);
          if (!m) break;
          if (m.at > pos) controller.enqueue(buf.subarray(pos, m.at));
          controller.enqueue(REDACTED_BYTES);
          pos = m.at + m.len;
        }
        // Keep a tail that could still be the start of a credential.
        const keep = final ? 0 : Math.min(maxLen - 1, buf.length - pos);
        const end = buf.length - keep;
        if (end > pos) controller.enqueue(buf.subarray(pos, end));
        carry = Buffer.from(buf.subarray(end));
      };
      return new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          carry = Buffer.concat([carry, chunk]);
          emit(controller, false);
        },
        flush(controller) {
          emit(controller, true);
        },
      });
    },
  };
}
