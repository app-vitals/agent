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

  for (const src of ["/etc", "./data", "../data", "~/data"]) {
    test(`host-path volume ${src}`, () => {
      const errors = errorsOf(
        `services:\n  web:\n    image: a\n    volumes:\n      - ${src}:/data\n`,
      );
      expect(errors[0]).toMatchObject({
        code: "host_path_volume",
        service: "web",
        key: "volumes",
      });
    });
  }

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

  test("invalid service names", () => {
    for (const name of ["Web", "a_b", "-a", "a-", "a".repeat(64)]) {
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
});
