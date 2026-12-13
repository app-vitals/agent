import { describe, expect, test } from "bun:test";
import { validateServices } from "./services-validator";

function errorsOf(yaml: string) {
  const r = validateServices(yaml);
  if (r.ok) throw new Error("expected failure");
  return r.errors;
}

function svcOf(yaml: string) {
  const r = validateServices(yaml);
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.services[0];
}

describe("supported keys", () => {
  const cases: Array<[string, string, (s: ReturnType<typeof svcOf>) => void]> =
    [
      [
        "image",
        "services:\n  db:\n    image: postgres:16\n",
        (s) => expect(s?.image).toBe("postgres:16"),
      ],
      [
        "environment map",
        "services:\n  db:\n    image: a\n    environment:\n      A: 1\n      B: x\n",
        (s) => expect(s?.environment).toEqual({ A: "1", B: "x" }),
      ],
      [
        "environment list",
        "services:\n  db:\n    image: a\n    environment:\n      - A=1\n      - B=x=y\n",
        (s) => expect(s?.environment).toEqual({ A: "1", B: "x=y" }),
      ],
      [
        "ports",
        'services:\n  db:\n    image: a\n    ports:\n      - "5432:5432"\n      - 80\n',
        (s) => expect(s?.ports).toEqual(["5432:5432", "80"]),
      ],
      [
        "command string",
        "services:\n  db:\n    image: a\n    command: run --fast\n",
        (s) => expect(s?.command).toBe("run --fast"),
      ],
      [
        "command list",
        "services:\n  db:\n    image: a\n    command: [run, --fast]\n",
        (s) => expect(s?.command).toEqual(["run", "--fast"]),
      ],
      [
        "healthcheck",
        "services:\n  db:\n    image: a\n    healthcheck:\n      test: [CMD, pg_isready]\n      interval: 5s\n      retries: 3\n",
        (s) =>
          expect(s?.healthcheck).toEqual({
            test: ["CMD", "pg_isready"],
            interval: "5s",
            retries: 3,
            disable: false,
          }),
      ],
    ];
  for (const [label, yaml, check] of cases) {
    test(label, () => check(svcOf(yaml)));
  }
});

describe("rejected keys", () => {
  const cases: Array<[string, string, string]> = [
    ["build", "build: .", "build"],
    ["privileged", "privileged: true", "privileged"],
    ["network_mode", "network_mode: host", "network_mode"],
    ["cap_add", "cap_add: [NET_ADMIN]", "cap_add"],
    ["devices", "devices: ['/dev/sda:/dev/sda']", "devices"],
    ["unknown key", "restart: always", "restart"],
  ];
  for (const [label, line, key] of cases) {
    test(label, () => {
      const errors = errorsOf(`services:\n  web:\n    image: a\n    ${line}\n`);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        code: "unsupported_key",
        service: "web",
        key,
      });
      expect(errors[0]?.message).toContain(key);
    });
  }

  for (const src of [
    "/etc",
    "./data",
    "../data",
    "~/data",
    ".",
    "..",
    "~",
    "$" + "{HOME}",
    "$PWD",
    "data/x",
    ".ssh",
    "\\\\server\\share",
  ]) {
    test(`host-path volume ${src}`, () => {
      const errors = errorsOf(
        `services:\n  web:\n    image: a\n    volumes:\n      - '${src}:/data'\n`,
      );
      expect(errors[0]).toMatchObject({
        code: "host_path_volume",
        service: "web",
        key: "volumes",
      });
    });
  }

  for (const src of ["/x", "data/x", "$" + "{HOME}", ".ssh", "C:/x"]) {
    test(`long-form host-path source ${src}`, () => {
      const errors = errorsOf(
        `services:\n  web:\n    image: a\n    volumes:\n      - source: "${src}"\n        target: /y\n`,
      );
      expect(errors[0]?.code).toBe("host_path_volume");
    });
  }

  for (const entry of [
    "a:/b:ro:extra",
    "a:/b:bogus",
    "a:/b:",
    "a:/b:ro,z",
    "'C:/x:/data'",
    "'-a:/data'",
    "'a b:/data'",
  ]) {
    test(`malformed short-form volume ${entry}`, () => {
      const errors = errorsOf(
        `services:\n  web:\n    image: a\n    volumes:\n      - ${entry}\n`,
      );
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        code: "invalid_value",
        key: "volumes",
      });
    });
  }

  test("long-form non-string or invalid named source", () => {
    for (const source of ["42", "[a]", "{a: 1}", '"-a"', '"a b"']) {
      const errors = errorsOf(
        `services:\n  web:\n    image: a\n    volumes:\n      - source: ${source}\n        target: /y\n`,
      );
      expect(errors[0]).toMatchObject({
        code: "invalid_value",
        key: "volumes",
      });
    }
  });

  test("merge keys and anchors do not smuggle keys in", () => {
    const errors = errorsOf(
      "x: &base\n  privileged: true\nservices:\n  web:\n    image: a\n    <<: *base\n",
    );
    expect(errors[0]).toMatchObject({ code: "unsupported_key", key: "<<" });
    const envErrors = errorsOf(
      "x: &env\n  A: 1\nservices:\n  web:\n    image: a\n    environment:\n      <<: *env\n",
    );
    expect(envErrors[0]).toMatchObject({
      code: "invalid_value",
      key: "environment",
    });
  });

  test("long-form bind volume", () => {
    const errors = errorsOf(
      "services:\n  web:\n    image: a\n    volumes:\n      - type: bind\n        source: /x\n        target: /y\n",
    );
    expect(errors[0]?.code).toBe("host_path_volume");
  });
});

describe("validateServices", () => {
  test("typical docker-compose block parses", () => {
    const r = validateServices(`
services:
  postgres:
    image: postgres:16
    environment:
      POSTGRES_PASSWORD: test
    ports:
      - "5432:5432"
    healthcheck:
      test: pg_isready -U postgres
      interval: 2s
  redis:
    image: redis:7
    command: ["redis-server", "--save", ""]
`);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.services.map((s) => s.name)).toEqual(["postgres", "redis"]);
      expect(r.services[0]?.healthcheck?.test).toEqual([
        "CMD-SHELL",
        "pg_isready -U postgres",
      ]);
    }
  });

  test("named volume normalizes to ephemeral", () => {
    const s = svcOf(
      "services:\n  db:\n    image: a\n    volumes:\n      - pgdata:/var/lib/data:ro\n",
    );
    expect(s?.volumes).toEqual([
      {
        name: "pgdata",
        target: "/var/lib/data",
        readOnly: true,
        storage: "ephemeral",
      },
    ]);
  });

  test("short-form volume modes", () => {
    const s = svcOf(
      "services:\n  db:\n    image: a\n    volumes:\n      - v1:/a:rw\n      - v.2_x:/b:ro,rw\n      - /anon\n",
    );
    expect(s?.volumes).toEqual([
      { name: "v1", target: "/a", readOnly: false, storage: "ephemeral" },
      { name: "v.2_x", target: "/b", readOnly: true, storage: "ephemeral" },
      { target: "/anon", readOnly: false, storage: "ephemeral" },
    ]);
  });

  test("__proto__ environment key is kept, not dropped", () => {
    for (const body of [
      "environment:\n      __proto__: x\n",
      "environment:\n      - __proto__=x\n",
    ]) {
      const env = svcOf(`services:\n  db:\n    image: a\n    ${body}`)
        ?.environment as Record<string, string>;
      expect(Object.entries(env)).toEqual([["__proto__", "x"]]);
    }
  });

  test("invalid service names", () => {
    for (const name of [
      "Web",
      "a_b",
      "-a",
      "a-",
      "a".repeat(64),
      "__proto__",
    ]) {
      const errors = errorsOf(`services:\n  ${name}:\n    image: a\n`);
      expect(errors[0]?.code).toBe("invalid_service_name");
    }
    expect(
      svcOf(`services:\n  ${"a".repeat(63)}:\n    image: a\n`)?.name,
    ).toHaveLength(63);
  });

  test("empty or missing image", () => {
    for (const body of ['image: ""', "image:", "environment: {}"]) {
      const errors = errorsOf(`services:\n  web:\n    ${body}\n`);
      expect(errors[0]).toMatchObject({
        code: "missing_image",
        service: "web",
      });
    }
  });

  test("collects all errors across services", () => {
    const errors = errorsOf(
      "services:\n  a:\n    build: .\n    privileged: true\n  B:\n    image: x\n",
    );
    expect(errors.map((e) => e.code).sort()).toEqual([
      "invalid_service_name",
      "missing_image",
      "unsupported_key",
      "unsupported_key",
    ]);
  });

  test("malformed or non-object input never throws", () => {
    const inputs = [
      "services: [",
      "\t:\n- bad",
      "",
      "just a string",
      "- a\n- b",
      "42",
      "services:",
      "services: []",
      "services:\n  web: nope\n",
      "foo: 1",
      "services: !!js/function 'x'\n",
    ];
    for (const input of inputs) {
      expect(() => validateServices(input)).not.toThrow();
      expect(validateServices(input).ok).toBe(false);
    }
    for (const input of [undefined, null, 42, {}, ["services:"]]) {
      const r = validateServices(input as unknown as string);
      expect(r.ok).toBe(false);
    }
    expect(errorsOf("services: [")[0]?.code).toBe("invalid_yaml");
    expect(errorsOf("foo: 1")[0]?.code).toBe("missing_services");
  });

  test("maxServices option", () => {
    const r = validateServices(
      "services:\n  a:\n    image: x\n  b:\n    image: x\n",
      { maxServices: 1 },
    );
    expect(r.ok).toBe(false);
  });

  const many = (n: number) =>
    `services:\n${Array.from({ length: n }, (_, i) => `  s${i}:\n    image: x\n`).join("")}`;

  test("maxServices defaults to 32", () => {
    expect(validateServices(many(32)).ok).toBe(true);
    const r = validateServices(many(33));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]?.code).toBe("invalid_services");
  });

  test("invalid maxServices falls back to the default", () => {
    for (const maxServices of [Number.NaN, -1, 1.5]) {
      expect(validateServices(many(32), { maxServices }).ok).toBe(true);
      expect(validateServices(many(33), { maxServices }).ok).toBe(false);
    }
  });
});

describe("generic database keys", () => {
  const base = "services:\n  db:\n    image: mysql:8\n";
  test("accepts user, credential_env and connection", () => {
    const s = svcOf(
      `${base}    user: "999:998"\n    credential_env: [MYSQL_ROOT_PASSWORD]\n    connection:\n      env: DATABASE_URL\n      url: "mysql://root:{credential}@{host}:{port}/{env.DB:-app}"\n`,
    );
    expect(s?.user).toBe("999:998");
    expect(s?.credentialEnv).toEqual(["MYSQL_ROOT_PASSWORD"]);
    expect(s?.connection?.env).toBe("DATABASE_URL");
  });
  test("a numeric user and a single credential_env name are accepted", () => {
    const s = svcOf(`${base}    user: 1001\n    credential_env: A_B\n`);
    expect(s?.user).toBe("1001");
    expect(s?.credentialEnv).toEqual(["A_B"]);
  });
  test.each(["root", "0", "0:0", "1000:0", "-1", "70000", "a:b", "1:2:3"])(
    "rejects user %p",
    (u) => {
      const e = errorsOf(`${base}    user: "${u}"\n`);
      expect(e[0]?.key).toBe("user");
    },
  );
  test.each([
    "connection: x",
    "connection: { env: lower-case, url: 'a://b' }",
    "connection: { env: SHIPWRIGHT_X, url: 'a://b' }",
    "connection: { env: X, url: 'not a url' }",
    "connection: { env: X, url: 'a://{secret}' }",
    "connection: { env: X, url: 'a://{host' }",
    "connection: { env: X, url: 'a://b', extra: 1 }",
    "credential_env: [bad-name]",
  ])("rejects %s", (line) => {
    expect(errorsOf(`${base}    ${line}\n`)[0]?.code).toBe("invalid_value");
  });
});
