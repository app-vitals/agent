/**
 * Unit tests for the secret store inventory and its drift check.
 * The drift check is a pure function over schema text; the current-tree test
 * reads the real Prisma schema files.
 */

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { encrypt } from "./crypto.ts";
import {
  EXEMPT_SECRET_COLUMNS,
  findSecretStoreDrift,
  readStoredCiphertext,
  SECRET_STORE_INVENTORY,
  secretStoreRowLabel,
  writeStoredCiphertext,
} from "./secret-store-inventory.ts";

const KEY = "0000000000000000000000000000000000000000000000000000000000000001";

function entry(model: string, column: string) {
  const e = SECRET_STORE_INVENTORY.find(
    (x) => x.model === model && x.column === column,
  );
  if (!e) throw new Error(`no inventory entry ${model}.${column}`);
  return e;
}

describe("SECRET_STORE_INVENTORY", () => {
  it("covers the shared-crypto stores", () => {
    const keys = SECRET_STORE_INVENTORY.map((e) => `${e.model}.${e.column}`);
    expect(keys.sort()).toEqual(
      [
        "AgentEnv.value",
        "AgentTemplateItem.payload",
        "AgentGitHubApp.privateKeyEncrypted",
        "AgentGitHubApp.clientSecretEncrypted",
        "AgentMcpServer.credentialsEncrypted",
        "AgentCredentialRoute.literalEncrypted",
        "AgentRuntimeCredential.valueEncrypted",
        "McpOAuthConnection.clientSecretEncrypted",
        "McpOAuthConnection.accessTokenEncrypted",
        "McpOAuthConnection.refreshTokenEncrypted",
        "AccountRegistry.credentialEncrypted",
        "AccountSecret.valueEncrypted",
        "AgentSecret.valueEncrypted",
        "AgentSlackApp.clientSecretEncrypted",
        "AgentSlackApp.signingSecretEncrypted",
      ].sort(),
    );
  });

  it("states how to read and write every entry", () => {
    for (const e of SECRET_STORE_INVENTORY) {
      expect(e.reader.length).toBeGreaterThan(0);
      expect(e.writer.length).toBeGreaterThan(0);
    }
  });

  it("reads and writes a plain string column", () => {
    const e = entry("AgentEnv", "value");
    expect(readStoredCiphertext(e, "abc")).toBe("abc");
    expect(readStoredCiphertext(e, null)).toBeNull();
    expect(writeStoredCiphertext(e, "old", "new")).toBe("new");
  });

  it("reads and writes the template item payload value, keeping other keys", () => {
    const e = entry("AgentTemplateItem", "payload");
    const stored = encrypt("made-up", KEY);
    const payload = { value: stored, secret: true };
    expect(readStoredCiphertext(e, payload)).toBe(stored);
    expect(writeStoredCiphertext(e, payload, "next")).toEqual({
      value: "next",
      secret: true,
    });
    expect(payload.value).toBe(stored);
  });

  it("reads null from a payload without a string value", () => {
    const e = entry("AgentTemplateItem", "payload");
    expect(readStoredCiphertext(e, {})).toBeNull();
    expect(readStoredCiphertext(e, { value: 3 })).toBeNull();
    expect(readStoredCiphertext(e, null)).toBeNull();
    expect(readStoredCiphertext(e, [1])).toBeNull();
  });

  it("labels a row by model, column and row id, never the value", () => {
    expect(secretStoreRowLabel(entry("AgentEnv", "value"), "row1")).toBe(
      "AgentEnv.value#row1",
    );
  });
});

describe("findSecretStoreDrift", () => {
  const schema = `
model Widget {
  id String @id
  tokenEncrypted String? // a comment
  name String
  @@index([name])
}
`;

  it("flags an Encrypted column that is neither inventoried nor exempt", () => {
    const r = findSecretStoreDrift(schema, {
      inventory: [],
      exempt: [],
      watched: [],
    });
    expect(r.unaccounted).toEqual(["Widget.tokenEncrypted"]);
    expect(r.stale).toEqual([]);
  });

  it("passes when the column is inventoried", () => {
    const r = findSecretStoreDrift(schema, {
      inventory: [{ model: "Widget", column: "tokenEncrypted" }],
      exempt: [],
      watched: [],
    });
    expect(r.unaccounted).toEqual([]);
  });

  it("passes when the column is exempt with a reason", () => {
    const r = findSecretStoreDrift(schema, {
      inventory: [],
      exempt: [{ model: "Widget", column: "tokenEncrypted", reason: "strict" }],
      watched: [],
    });
    expect(r.unaccounted).toEqual([]);
  });

  it("flags a watched column that does not end in Encrypted", () => {
    const r = findSecretStoreDrift(
      "model Env {\n  id String\n  value String\n}",
      {
        inventory: [],
        exempt: [],
        watched: [{ model: "Env", column: "value" }],
      },
    );
    expect(r.unaccounted).toEqual(["Env.value"]);
  });

  it("ignores commented-out columns and non-column lines", () => {
    const r = findSecretStoreDrift(
      "model A {\n  id String\n  // oldEncrypted String\n  @@unique([id])\n}\nenum E {\n  fooEncrypted\n}",
      { inventory: [], exempt: [], watched: [] },
    );
    expect(r.unaccounted).toEqual([]);
  });

  it("reports inventory and exempt entries whose column left the schema", () => {
    const r = findSecretStoreDrift("model A {\n  id String\n}", {
      inventory: [{ model: "A", column: "goneEncrypted" }],
      exempt: [{ model: "B", column: "x", reason: "r" }],
      watched: [],
    });
    expect(r.stale).toEqual(["A.goneEncrypted", "B.x"]);
  });

  it("never includes anything but model and column names in its result", () => {
    const r = findSecretStoreDrift(
      'model A {\n  id String @default("made-up-secret")\n  bEncrypted String @default("made-up-secret")\n}',
      { inventory: [], exempt: [], watched: [] },
    );
    expect(JSON.stringify(r)).not.toContain("made-up-secret");
  });
});

describe("current Prisma schema", () => {
  it("has no unlisted encrypted column and no stale entries", () => {
    const dir = join(import.meta.dir, "..", "prisma", "schema");
    const text = readdirSync(dir)
      .filter((f) => f.endsWith(".prisma"))
      .map((f) => readFileSync(join(dir, f), "utf8"))
      .join("\n");
    const r = findSecretStoreDrift(text);
    expect(r).toEqual({ unaccounted: [], stale: [] });
  });

  it("gives every exempt column a reason", () => {
    for (const e of EXEMPT_SECRET_COLUMNS)
      expect(e.reason.length).toBeGreaterThan(10);
    const keys = EXEMPT_SECRET_COLUMNS.map((e) => `${e.model}.${e.column}`);
    expect(keys).toContain("GitHubEnterpriseApp.privateKeyEncrypted");
    expect(keys).toContain("SlackConfigToken.refreshTokenEncrypted");
  });
});
