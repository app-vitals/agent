import { describe, expect, it } from "bun:test";
import { GitHubPatHolder } from "./github-pat.ts";

/** A holder over a fake env, with the apply step a plain Object.assign. */
function setup(initial: Record<string, string | undefined> = {}) {
  const env: Record<string, string | undefined> = { ...initial };
  const holder = new GitHubPatHolder({ processEnv: env });
  const sync = (
    applied: Record<string, string>,
    record: Record<string, string> = {},
  ) => holder.applyEnv(record, () => Object.assign(env, applied));
  return { env, holder, sync };
}

describe("GitHubPatHolder source precedence", () => {
  it("keeps the env's own value when an apply step throws", () => {
    const { env, holder, sync } = setup({ GH_TOKEN: "deploy-pat" });
    sync({}, { GH_TOKEN: "record-pat" });
    expect(() =>
      holder.applyEnv({ GH_TOKEN: "record-pat" }, () => {
        throw new Error("apply failed");
      }),
    ).toThrow("apply failed");
    expect("GH_TOKEN" in env).toBe(false);
    sync({}, {});
    expect(env.GH_TOKEN).toBe("deploy-pat");
  });

  it("uses the env's GH_TOKEN (bundle or deployment) without a record value", () => {
    const { env, holder, sync } = setup();
    sync({ GH_TOKEN: "bundle-pat" });
    expect(holder.pat()).toBe("bundle-pat");
    expect(env.GH_TOKEN).toBe("bundle-pat");
  });

  it("prefers the record value and keeps it out of the env", () => {
    const { env, holder, sync } = setup({ GH_TOKEN: "bundle-pat" });
    sync({}, { GH_TOKEN: "record-pat" });
    expect(holder.pat()).toBe("record-pat");
    expect("GH_TOKEN" in env).toBe(false);
  });

  it("removes a bundle copy applied before the record had a value", () => {
    const { env, holder, sync } = setup();
    sync({ GH_TOKEN: "bundle-pat" });
    sync({}, { GH_TOKEN: "record-pat" });
    expect("GH_TOKEN" in env).toBe(false);
    expect(holder.pat()).toBe("record-pat");
  });

  it("falls back to the env's value once the record value is removed", () => {
    const { env, holder, sync } = setup({ GH_TOKEN: "deploy-pat" });
    sync({}, { GH_TOKEN: "record-pat" });
    expect("GH_TOKEN" in env).toBe(false);
    sync({}, {});
    expect(env.GH_TOKEN).toBe("deploy-pat");
    expect(holder.pat()).toBe("deploy-pat");
  });

  it("a fresh bundle value wins over the kept-aside one once the record is gone", () => {
    const { env, holder, sync } = setup({ GH_TOKEN: "deploy-pat" });
    sync({}, { GH_TOKEN: "record-pat" });
    sync({ GH_TOKEN: "bundle-pat-2" }, {});
    expect(env.GH_TOKEN).toBe("bundle-pat-2");
    expect(holder.pat()).toBe("bundle-pat-2");
  });

  it("the apply step sees the env as the bundle and deployment left it", () => {
    const { env, holder } = setup({ GH_TOKEN: "deploy-pat" });
    holder.applyEnv({ GH_TOKEN: "record-pat" }, () => {});
    let seen: string | undefined;
    holder.applyEnv({ GH_TOKEN: "record-pat" }, () => {
      seen = env.GH_TOKEN;
    });
    expect(seen).toBe("deploy-pat");
    expect("GH_TOKEN" in env).toBe(false);
  });

  it("follows a rotated record value", () => {
    const { holder, sync } = setup();
    sync({}, { GH_TOKEN: "record-pat" });
    sync({}, { GH_TOKEN: "record-pat-2" });
    expect(holder.pat()).toBe("record-pat-2");
  });

  it("has no PAT when neither source has one", () => {
    const { holder, sync } = setup();
    sync({}, {});
    expect(holder.pat()).toBeUndefined();
  });
});

describe("GitHubPatHolder route state", () => {
  it("starts unknown and keeps a record PAT out of the env", () => {
    const { env, holder, sync } = setup();
    expect(holder.routeState()).toBe("unknown");
    sync({}, { GH_TOKEN: "record-pat" });
    expect("GH_TOKEN" in env).toBe(false);
  });

  it("puts a record PAT into the env only while the agent is known unrouted", () => {
    const { env, holder, sync } = setup();
    sync({}, { GH_TOKEN: "record-pat" });
    holder.setRouteState("unrouted");
    expect(env.GH_TOKEN).toBe("record-pat");
    // The next apply keeps it in place for an unrouted agent.
    sync({}, { GH_TOKEN: "record-pat" });
    expect(env.GH_TOKEN).toBe("record-pat");
    holder.setRouteState("routed");
    expect("GH_TOKEN" in env).toBe(false);
  });

  it("never moves an env PAT (bundle or deployment)", () => {
    const { env, holder, sync } = setup({ GH_TOKEN: "deploy-pat" });
    sync({});
    holder.setRouteState("routed");
    expect(env.GH_TOKEN).toBe("deploy-pat");
  });

  it("restores the env's own value, not the record's, when an unrouted record PAT goes", () => {
    const { env, holder, sync } = setup({ GH_TOKEN: "deploy-pat" });
    sync({}, { GH_TOKEN: "record-pat" });
    holder.setRouteState("unrouted");
    sync({}, {});
    expect(env.GH_TOKEN).toBe("deploy-pat");
  });
});
