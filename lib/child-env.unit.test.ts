import { describe, expect, test } from "bun:test";
import {
  buildChildEnv,
  CHILD_ALLOWED_SECRET_ENV_VARS,
  RUNTIME_ONLY_ENV_VARS,
} from "./child-env.ts";
import { SECRET_ENV_VARS } from "./secret-env-vars.ts";

describe("buildChildEnv", () => {
  test("removes every runtime-only key and keeps all others", () => {
    const env: Record<string, string> = { PATH: "/bin", MY_OPERATOR_VAR: "x" };
    for (const k of RUNTIME_ONLY_ENV_VARS) env[k] = "secret";
    for (const k of CHILD_ALLOWED_SECRET_ENV_VARS) env[k] = "ok";
    const child = buildChildEnv(env);
    for (const k of RUNTIME_ONLY_ENV_VARS) expect(k in child).toBe(false);
    for (const k of CHILD_ALLOWED_SECRET_ENV_VARS) expect(child[k]).toBe("ok");
    expect(child.PATH).toBe("/bin");
    expect(child.MY_OPERATOR_VAR).toBe("x");
  });

  test("keeps SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN for the task-store skill", () => {
    const child = buildChildEnv({ SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN: "admin" });
    expect(child.SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN).toBe("admin");
  });

  test("extra is applied last and wins, even over a runtime-only key", () => {
    const child = buildChildEnv(
      { A: "1", GH_APP_PRIVATE_KEY: "k" },
      { A: "2", GH_APP_PRIVATE_KEY: "override" },
    );
    expect(child.A).toBe("2");
    expect(child.GH_APP_PRIVATE_KEY).toBe("override");
  });

  test("does not mutate the input env", () => {
    const env = { SLACK_SIGNING_SECRET: "s" };
    buildChildEnv(env);
    expect(env.SLACK_SIGNING_SECRET).toBe("s");
  });
});

describe("secret classification", () => {
  const runtimeOnly: readonly string[] = RUNTIME_ONLY_ENV_VARS;
  const childAllowed: readonly string[] = CHILD_ALLOWED_SECRET_ENV_VARS;

  test.each([...SECRET_ENV_VARS])("%s is in exactly one list", (name) => {
    const count =
      Number(runtimeOnly.includes(name)) + Number(childAllowed.includes(name));
    expect(count).toBe(1);
  });
});
