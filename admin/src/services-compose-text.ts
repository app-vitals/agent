/**
 * admin/src/services-compose-text.ts
 * Renders a stored (normalized) services map back to the compose-style text
 * the agent settings field edits (AENV-2.4). Output re-validates through
 * validateServices: scalars and lists are JSON (valid YAML), volumes use the
 * short form, and a healthcheck uses compose key names.
 */

import type { ServicesMap } from "./account-service-allowlist.ts";

const j = (v: unknown): string => JSON.stringify(v);

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function volumeText(v: unknown): string | undefined {
  if (!isObj(v) || typeof v.target !== "string") return undefined;
  if (typeof v.name !== "string") return v.target;
  return `${v.name}:${v.target}${v.readOnly === true ? ":ro" : ""}`;
}

function healthcheckLines(hc: Record<string, unknown>): string[] {
  const lines: string[] = [];
  if (hc.test !== undefined) lines.push(`      test: ${j(hc.test)}`);
  for (const [src, dst] of [
    ["interval", "interval"],
    ["timeout", "timeout"],
    ["startPeriod", "start_period"],
    ["retries", "retries"],
  ] as const) {
    if (hc[src] !== undefined) lines.push(`      ${dst}: ${j(hc[src])}`);
  }
  if (hc.disable === true) lines.push("      disable: true");
  return lines;
}

/** Compose-style text for a stored services map; "" when there is none. */
export function servicesToComposeText(services: ServicesMap | null): string {
  if (!services || Object.keys(services).length === 0) return "";
  const out = ["services:"];
  for (const [name, def] of Object.entries(services)) {
    const s = def as Record<string, unknown>;
    out.push(`  ${j(name)}:`, `    image: ${j(s.image)}`);
    if (isObj(s.environment) && Object.keys(s.environment).length > 0) {
      out.push("    environment:");
      for (const [k, v] of Object.entries(s.environment)) {
        out.push(`      ${j(k)}: ${j(String(v))}`);
      }
    }
    if (Array.isArray(s.ports) && s.ports.length > 0) {
      out.push(`    ports: ${j(s.ports.map(String))}`);
    }
    if (s.command !== undefined) out.push(`    command: ${j(s.command)}`);
    if (s.user !== undefined) out.push(`    user: ${j(String(s.user))}`);
    if (Array.isArray(s.credentialEnv) && s.credentialEnv.length > 0) {
      out.push(`    credential_env: ${j(s.credentialEnv)}`);
    }
    if (isObj(s.connection)) {
      out.push(
        "    connection:",
        `      env: ${j(s.connection.env)}`,
        `      url: ${j(s.connection.url)}`,
      );
    }
    if (isObj(s.healthcheck)) {
      out.push("    healthcheck:", ...healthcheckLines(s.healthcheck));
    }
    if (Array.isArray(s.volumes)) {
      const vols = s.volumes
        .map(volumeText)
        .filter((v): v is string => v !== undefined);
      if (vols.length > 0) out.push(`    volumes: ${j(vols)}`);
    }
  }
  return `${out.join("\n")}\n`;
}
