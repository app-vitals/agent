/**
 * admin/src/services-compose-text.unit.test.ts
 * Stored services map to editable compose text (AENV-2.4).
 */

import { describe, expect, it } from "bun:test";
import { validateServices } from "@app-vitals/agent-lib/services-validator";
import { servicesToComposeText } from "./services-compose-text.ts";

describe("servicesToComposeText", () => {
  it("is empty for no services", () => {
    expect(servicesToComposeText(null)).toBe("");
    expect(servicesToComposeText({})).toBe("");
  });

  it("round-trips a full service through the validator", () => {
    const source = `services:
  db:
    image: postgres:16
    environment: { POSTGRES_PASSWORD: "x: y" }
    ports: ["5432"]
    command: ["postgres", "-c", "fsync=off"]
    healthcheck:
      test: pg_isready
      interval: 5s
      start_period: 10s
      retries: 3
    volumes: ["data:/var/lib/postgresql/data:ro", "/scratch"]
`;
    const first = validateServices(source);
    if (!first.ok) throw new Error("fixture invalid");
    const stored = Object.fromEntries(
      first.services.map(({ name, ...rest }) => [name, rest]),
    );
    const text = servicesToComposeText(stored as never);
    const again = validateServices(text);
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.services).toEqual(first.services);
  });
});
