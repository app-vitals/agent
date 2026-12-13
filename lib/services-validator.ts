import { CORE_SCHEMA, load } from "js-yaml";

/** Compose keys the validator accepts on a service. */
const SUPPORTED_KEYS: ReadonlySet<string> = new Set([
  "image",
  "environment",
  "ports",
  "command",
  "healthcheck",
  "volumes",
  "user",
  "credential_env",
  "connection",
]);

/** Keys rejected with a specific explanation (everything else is "unknown"). */
const REJECTED_KEYS: ReadonlySet<string> = new Set([
  "build",
  "privileged",
  "network_mode",
  "cap_add",
  "devices",
]);

const HEALTHCHECK_KEYS: ReadonlySet<string> = new Set([
  "test",
  "interval",
  "timeout",
  "retries",
  "start_period",
  "disable",
]);

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Placeholders a connection url template may use. */
const URL_PLACEHOLDER = /\{([^{}]*)\}/g;
const URL_PLACEHOLDER_NAME =
  /^(host|port|credential|env\.[A-Za-z_][A-Za-z0-9_]*(:-[^{}]*)?)$/;

const DNS_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export type ServicesErrorCode =
  | "invalid_yaml"
  | "invalid_document"
  | "missing_services"
  | "invalid_services"
  | "invalid_service_name"
  | "invalid_service"
  | "unsupported_key"
  | "invalid_value"
  | "missing_image"
  | "host_path_volume";

export interface ServicesValidationError {
  code: ServicesErrorCode;
  service?: string;
  key?: string;
  message: string;
}

export interface NormalizedVolume {
  /** Named volume, absent for an anonymous container path. */
  name?: string;
  /** Mount path inside the container. */
  target: string;
  readOnly: boolean;
  /** Always "ephemeral": named volumes are normalized to ephemeral storage. */
  storage: "ephemeral";
}

export interface NormalizedHealthcheck {
  test?: string[];
  interval?: string;
  timeout?: string;
  retries?: number;
  startPeriod?: string;
  disable: boolean;
}

/**
 * Which connection URL a service provides to the agent, and how it is built.
 * `url` is a template: `{host}`, `{port}`, `{credential}` (the generated
 * credential) and `{env.NAME}` / `{env.NAME:-default}` (a value from the
 * service's own environment) are substituted and URL-encoded.
 */
export interface NormalizedConnection {
  /** Agent env var carrying the URL, such as DATABASE_URL. */
  env: string;
  url: string;
}

export interface NormalizedService {
  name: string;
  image: string;
  environment: Record<string, string>;
  ports: string[];
  command?: string | string[];
  healthcheck?: NormalizedHealthcheck;
  volumes: NormalizedVolume[];
  /** Non-root "uid" or "uid:gid" the container runs as. */
  user?: string;
  /** Service env vars that receive the generated credential. */
  credentialEnv?: string[];
  connection?: NormalizedConnection;
}

export interface ValidateServicesOptions {
  /** Maximum number of services accepted. Default 32. */
  maxServices?: number;
}

export interface ValidateServicesOk {
  ok: true;
  services: NormalizedService[];
}

export interface ValidateServicesFailure {
  ok: false;
  errors: ServicesValidationError[];
}

export type ValidateServicesResult =
  | ValidateServicesOk
  | ValidateServicesFailure;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isScalar(v: unknown): v is string | number | boolean {
  return (
    typeof v === "string" || typeof v === "number" || typeof v === "boolean"
  );
}

/** Named volumes: an allowlist, so anything else fails closed. */
const NAMED_VOLUME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/** Short-form volume modes accepted (comma-separated). */
const VOLUME_MODES: ReadonlySet<string> = new Set(["ro", "rw"]);

/**
 * True when a volume source looks like a host path: absolute, relative,
 * home-relative, dotted, variable-expanded, UNC or a Windows drive path.
 */
function isHostPath(source: string): boolean {
  return (
    source.includes("/") ||
    source.includes("\\") ||
    /^[~.$]/.test(source) ||
    /^[A-Za-z]:/.test(source)
  );
}

function bad(
  errors: ServicesValidationError[],
  code: ServicesErrorCode,
  service: string,
  key: string | undefined,
  message: string,
): void {
  errors.push({ code, service, ...(key ? { key } : {}), message });
}

function normalizeEnvironment(
  raw: unknown,
  service: string,
  errors: ServicesValidationError[],
): Record<string, string> {
  // Null prototype so a "__proto__" key is stored, not silently dropped.
  const out: Record<string, string> = Object.create(null);
  const fail = (msg: string) =>
    bad(errors, "invalid_value", service, "environment", msg);
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== "string") {
        fail(`service "${service}": environment list entries must be strings`);
        continue;
      }
      const eq = item.indexOf("=");
      if (eq <= 0) {
        fail(`service "${service}": environment entry must be KEY=VALUE`);
        continue;
      }
      out[item.slice(0, eq)] = item.slice(eq + 1);
    }
  } else if (isRecord(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      if (v === null || v === undefined) {
        out[k] = "";
      } else if (isScalar(v)) {
        out[k] = String(v);
      } else {
        fail(`service "${service}": environment "${k}" must be a scalar`);
      }
    }
  } else {
    fail(`service "${service}": environment must be a map or list`);
  }
  return out;
}

function normalizePorts(
  raw: unknown,
  service: string,
  errors: ServicesValidationError[],
): string[] {
  if (!Array.isArray(raw)) {
    bad(
      errors,
      "invalid_value",
      service,
      "ports",
      `service "${service}": ports must be a list`,
    );
    return [];
  }
  const out: string[] = [];
  for (const p of raw) {
    if ((typeof p === "string" && p.length > 0) || typeof p === "number") {
      out.push(String(p));
    } else {
      bad(
        errors,
        "invalid_value",
        service,
        "ports",
        `service "${service}": ports entries must be strings or numbers`,
      );
    }
  }
  return out;
}

function normalizeCommand(
  raw: unknown,
  service: string,
  errors: ServicesValidationError[],
): string | string[] | undefined {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw) && raw.every(isScalar)) return raw.map(String);
  bad(
    errors,
    "invalid_value",
    service,
    "command",
    `service "${service}": command must be a string or list of strings`,
  );
  return undefined;
}

function normalizeHealthcheck(
  raw: unknown,
  service: string,
  errors: ServicesValidationError[],
): NormalizedHealthcheck | undefined {
  const fail = (msg: string) =>
    bad(errors, "invalid_value", service, "healthcheck", msg);
  if (!isRecord(raw)) {
    fail(`service "${service}": healthcheck must be a map`);
    return undefined;
  }
  for (const k of Object.keys(raw)) {
    if (!HEALTHCHECK_KEYS.has(k)) {
      fail(`service "${service}": unsupported healthcheck key "${k}"`);
      return undefined;
    }
  }
  const hc: NormalizedHealthcheck = { disable: raw.disable === true };
  if (raw.test !== undefined) {
    if (typeof raw.test === "string") hc.test = ["CMD-SHELL", raw.test];
    else if (Array.isArray(raw.test) && raw.test.every(isScalar))
      hc.test = raw.test.map(String);
    else fail(`service "${service}": healthcheck.test must be string or list`);
  }
  for (const [src, dst] of [
    ["interval", "interval"],
    ["timeout", "timeout"],
    ["start_period", "startPeriod"],
  ] as const) {
    const v = raw[src];
    if (v === undefined) continue;
    if (typeof v === "string") hc[dst] = v;
    else fail(`service "${service}": healthcheck.${src} must be a string`);
  }
  if (raw.retries !== undefined) {
    if (typeof raw.retries === "number" && Number.isInteger(raw.retries))
      hc.retries = raw.retries;
    else fail(`service "${service}": healthcheck.retries must be an integer`);
  }
  return hc;
}

/** A numeric "uid" or "uid:gid", both 1-65535: root and names are rejected. */
function normalizeUser(
  raw: unknown,
  service: string,
  errors: ServicesValidationError[],
): string | undefined {
  const text = typeof raw === "number" ? String(raw) : raw;
  const ids = typeof text === "string" ? text.split(":") : [];
  const ok =
    ids.length >= 1 &&
    ids.length <= 2 &&
    ids.every(
      (id) => /^[0-9]{1,5}$/.test(id) && Number(id) >= 1 && Number(id) <= 65535,
    );
  if (!ok || typeof text !== "string") {
    bad(
      errors,
      "invalid_value",
      service,
      "user",
      `service "${service}": user must be a non-root numeric "uid" or "uid:gid" (1-65535)`,
    );
    return undefined;
  }
  return text;
}

function normalizeCredentialEnv(
  raw: unknown,
  service: string,
  errors: ServicesValidationError[],
): string[] | undefined {
  const names = typeof raw === "string" ? [raw] : raw;
  if (
    !Array.isArray(names) ||
    !names.every((n) => typeof n === "string" && ENV_NAME.test(n))
  ) {
    bad(
      errors,
      "invalid_value",
      service,
      "credential_env",
      `service "${service}": credential_env must be an environment variable name or a list of them`,
    );
    return undefined;
  }
  return [...new Set(names as string[])];
}

function normalizeConnection(
  raw: unknown,
  service: string,
  errors: ServicesValidationError[],
): NormalizedConnection | undefined {
  const fail = (msg: string) =>
    bad(
      errors,
      "invalid_value",
      service,
      "connection",
      `service "${service}": ${msg}`,
    );
  if (!isRecord(raw)) {
    fail("connection must be a map with env and url");
    return undefined;
  }
  for (const k of Object.keys(raw)) {
    if (k !== "env" && k !== "url") {
      fail(`unsupported connection key "${k}"`);
      return undefined;
    }
  }
  const { env, url } = raw;
  if (typeof env !== "string" || !ENV_NAME.test(env)) {
    fail("connection.env must be an environment variable name");
    return undefined;
  }
  if (/^SHIPWRIGHT_/i.test(env)) {
    fail("connection.env must not use the reserved SHIPWRIGHT_ prefix");
    return undefined;
  }
  if (typeof url !== "string" || !/^[a-z][a-z0-9+.-]*:\/\//.test(url)) {
    fail(
      'connection.url must be a URL template such as "scheme://{host}:{port}"',
    );
    return undefined;
  }
  for (const m of url.matchAll(URL_PLACEHOLDER)) {
    if (!URL_PLACEHOLDER_NAME.test(m[1] ?? "")) {
      fail(`connection.url has unknown placeholder "{${m[1]}}"`);
      return undefined;
    }
  }
  if (/\{|\}/.test(url.replace(URL_PLACEHOLDER, ""))) {
    fail("connection.url has an unbalanced brace");
    return undefined;
  }
  return { env, url };
}

function hostPathError(
  errors: ServicesValidationError[],
  service: string,
  source: string,
): void {
  bad(
    errors,
    "host_path_volume",
    service,
    "volumes",
    `service "${service}": host path volume "${source}" is not supported; use a named volume`,
  );
}

function normalizeVolumes(
  raw: unknown,
  service: string,
  errors: ServicesValidationError[],
): NormalizedVolume[] {
  const fail = (msg: string) =>
    bad(errors, "invalid_value", service, "volumes", msg);
  if (!Array.isArray(raw)) {
    fail(`service "${service}": volumes must be a list`);
    return [];
  }
  const out: NormalizedVolume[] = [];
  for (const entry of raw) {
    if (typeof entry === "string") {
      const parts = entry.split(":");
      if (parts.length === 1) {
        // Anonymous volume: just a container path.
        if (!entry.startsWith("/")) {
          fail(
            `service "${service}": volume "${entry}" needs a container path`,
          );
          continue;
        }
        out.push({ target: entry, readOnly: false, storage: "ephemeral" });
        continue;
      }
      const [source, target, mode] = parts as [string, string, string?];
      if (isHostPath(source)) {
        hostPathError(errors, service, source);
        continue;
      }
      const modes = mode === undefined ? [] : mode.split(",");
      if (
        parts.length > 3 ||
        !NAMED_VOLUME.test(source) ||
        !target.startsWith("/") ||
        (mode !== undefined && !modes.every((m) => VOLUME_MODES.has(m)))
      ) {
        fail(`service "${service}": volume "${entry}" is malformed`);
        continue;
      }
      out.push({
        name: source,
        target,
        readOnly: modes.includes("ro"),
        storage: "ephemeral",
      });
    } else if (isRecord(entry)) {
      if (entry.source !== undefined && typeof entry.source !== "string") {
        fail(`service "${service}": volume source must be a string`);
        continue;
      }
      const source = entry.source ?? "";
      const target = typeof entry.target === "string" ? entry.target : "";
      if (entry.type === "bind" || (source && isHostPath(source))) {
        hostPathError(errors, service, source || "(bind)");
        continue;
      }
      if (
        !target.startsWith("/") ||
        (entry.type && entry.type !== "volume") ||
        (source && !NAMED_VOLUME.test(source))
      ) {
        fail(`service "${service}": volume entry is malformed or unsupported`);
        continue;
      }
      out.push({
        ...(source ? { name: source } : {}),
        target,
        readOnly: entry.read_only === true,
        storage: "ephemeral",
      });
    } else {
      fail(`service "${service}": volume entries must be strings or maps`);
    }
  }
  return out;
}

function normalizeService(
  name: string,
  raw: unknown,
  errors: ServicesValidationError[],
): NormalizedService | undefined {
  if (!DNS_LABEL.test(name)) {
    errors.push({
      code: "invalid_service_name",
      service: name,
      message: `service name "${name}" must be a DNS label (lowercase alphanumerics and "-", 1-63 chars, starting and ending alphanumeric)`,
    });
  }
  if (!isRecord(raw)) {
    bad(
      errors,
      "invalid_service",
      name,
      undefined,
      `service "${name}" must be a map`,
    );
    return undefined;
  }
  const before = errors.length;
  for (const key of Object.keys(raw)) {
    if (SUPPORTED_KEYS.has(key)) continue;
    bad(
      errors,
      "unsupported_key",
      name,
      key,
      REJECTED_KEYS.has(key)
        ? `service "${name}": key "${key}" is not supported`
        : `service "${name}": unknown key "${key}"`,
    );
  }
  const image = typeof raw.image === "string" ? raw.image.trim() : "";
  if (!image) {
    bad(
      errors,
      "missing_image",
      name,
      "image",
      `service "${name}": image is required and must be a non-empty string`,
    );
  }
  const svc: NormalizedService = {
    name,
    image,
    environment:
      raw.environment === undefined
        ? {}
        : normalizeEnvironment(raw.environment, name, errors),
    ports:
      raw.ports === undefined ? [] : normalizePorts(raw.ports, name, errors),
    volumes:
      raw.volumes === undefined
        ? []
        : normalizeVolumes(raw.volumes, name, errors),
  };
  if (raw.command !== undefined) {
    const command = normalizeCommand(raw.command, name, errors);
    if (command !== undefined) svc.command = command;
  }
  if (raw.healthcheck !== undefined) {
    const hc = normalizeHealthcheck(raw.healthcheck, name, errors);
    if (hc) svc.healthcheck = hc;
  }
  if (raw.user !== undefined) {
    const user = normalizeUser(raw.user, name, errors);
    if (user !== undefined) svc.user = user;
  }
  if (raw.credential_env !== undefined) {
    const names = normalizeCredentialEnv(raw.credential_env, name, errors);
    if (names !== undefined) svc.credentialEnv = names;
  }
  if (raw.connection !== undefined) {
    const connection = normalizeConnection(raw.connection, name, errors);
    if (connection !== undefined) svc.connection = connection;
  }
  return errors.length === before ? svc : undefined;
}

/**
 * Parse and validate a compose-style document with a top-level `services:`
 * map. Pure and total: never throws, fails closed on anything unsupported.
 */
export function validateServices(
  yamlText: string,
  options: ValidateServicesOptions = {},
): ValidateServicesResult {
  // A non-integer or negative limit (NaN would disable the check) falls back
  // to the default rather than failing open.
  const maxServices =
    Number.isInteger(options.maxServices) && (options.maxServices ?? 0) >= 0
      ? (options.maxServices as number)
      : 32;
  let doc: unknown;
  try {
    doc = load(String(yamlText), { schema: CORE_SCHEMA });
  } catch (err) {
    const detail = err instanceof Error ? err.message.split("\n")[0] : "error";
    return {
      ok: false,
      errors: [{ code: "invalid_yaml", message: `invalid YAML: ${detail}` }],
    };
  }
  if (!isRecord(doc)) {
    return {
      ok: false,
      errors: [
        {
          code: "invalid_document",
          message: "document must be a map with a top-level services key",
        },
      ],
    };
  }
  if (!("services" in doc)) {
    return {
      ok: false,
      errors: [
        {
          code: "missing_services",
          message: "top-level services key required",
        },
      ],
    };
  }
  const rawServices = doc.services;
  if (!isRecord(rawServices) || Object.keys(rawServices).length === 0) {
    return {
      ok: false,
      errors: [
        {
          code: "invalid_services",
          key: "services",
          message: "services must be a non-empty map",
        },
      ],
    };
  }
  const names = Object.keys(rawServices);
  if (names.length > maxServices) {
    return {
      ok: false,
      errors: [
        {
          code: "invalid_services",
          key: "services",
          message: `at most ${maxServices} services are allowed (got ${names.length})`,
        },
      ],
    };
  }
  const errors: ServicesValidationError[] = [];
  const services: NormalizedService[] = [];
  for (const name of names) {
    const svc = normalizeService(name, rawServices[name], errors);
    if (svc) services.push(svc);
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, services };
}
