import { describe, expect, it } from "bun:test";
import {
  CREDENTIAL_REDACTED,
  createRedactor,
} from "./credential-broker-redact.ts";

const SECRET = "unit-fake-secret-abc123";
const OTHER = "unit-fake-other-xyz";

async function pipe(chunks: string[], secrets: string[]): Promise<string> {
  const enc = new TextEncoder();
  const source = new ReadableStream<Uint8Array>({
    start(c) {
      for (const chunk of chunks) c.enqueue(enc.encode(chunk));
      c.close();
    },
  });
  const out = source.pipeThrough(createRedactor(secrets).stream());
  return new Response(out).text();
}

describe("createRedactor.text", () => {
  it("replaces every credential value", () => {
    const r = createRedactor([SECRET, OTHER]);
    expect(r.text(`a ${SECRET} b ${OTHER} c ${SECRET}`)).toBe(
      `a ${CREDENTIAL_REDACTED} b ${CREDENTIAL_REDACTED} c ${CREDENTIAL_REDACTED}`,
    );
  });

  it("is a no-op without secrets", () => {
    expect(createRedactor([]).text("plain")).toBe("plain");
    expect(createRedactor(["", null as unknown as string]).text("plain")).toBe(
      "plain",
    );
  });

  it("prefers the longest secret at the same position", () => {
    const r = createRedactor(["abc", "abcdef"]);
    expect(r.text("xabcdefx")).toBe(`x${CREDENTIAL_REDACTED}x`);
  });
});

describe("createRedactor.stream", () => {
  it("redacts a secret that is split across chunks", async () => {
    const parts = [
      `head ${SECRET.slice(0, 5)}`,
      SECRET.slice(5, 9),
      `${SECRET.slice(9)} tail`,
    ];
    const out = await pipe(parts, [SECRET]);
    expect(out).toBe(`head ${CREDENTIAL_REDACTED} tail`);
    expect(out).not.toContain(SECRET);
  });

  it("passes bodies without secrets through unchanged", async () => {
    const body = "x".repeat(10_000);
    expect(await pipe([body.slice(0, 3), body.slice(3)], [SECRET])).toBe(body);
  });

  it("emits a trailing partial prefix that never completed", async () => {
    expect(await pipe(["end ", SECRET.slice(0, 6)], [SECRET])).toBe(
      `end ${SECRET.slice(0, 6)}`,
    );
  });

  it("redacts several secrets and repeats in one chunk", async () => {
    const out = await pipe([`${SECRET}${OTHER}${SECRET}`], [SECRET, OTHER]);
    expect(out).toBe(CREDENTIAL_REDACTED.repeat(3));
  });
});
