import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const raw = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
// biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
const wf = (Bun.YAML.parse(raw) as any) ?? {};
// biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
type Step = Record<string, any>;
const stepsOf = (job: string): Step[] => wf.jobs[job].steps;
const runText = (job: string) =>
  stepsOf(job)
    .map((s) => s.run ?? "")
    .join("\n");

describe("release workflow", () => {
  test("triggers on release tags and manual dispatch with dry_run and tag inputs", () => {
    expect(wf.on.push.tags[0]).toBe("v[0-9]+.[0-9]+.[0-9]+");
    expect(wf.on.workflow_dispatch.inputs.dry_run.type).toBe("boolean");
    expect(wf.on.workflow_dispatch.inputs.tag.type).toBe("string");
  });

  test("a tagless version dispatch is a dry run only, and the reserved v0.0.0 tag never publishes", () => {
    expect(wf.on.push.tags).toContain("!v0.0.0");
    expect(wf.on.workflow_dispatch.inputs.version.type).toBe("string");
    // semantic-release must not also fire for a version-only dispatch.
    expect(wf.jobs.release.if).toContain("inputs.version == ''");
    expect(wf.jobs.resolve.if).toContain("inputs.version != ''");
    const run = runText("resolve");
    expect(run).toContain("requires dry_run=true");
    expect(run).toMatch(/\^\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+\$/);
    const checkout = stepsOf("resolve").find((s) =>
      String(s.uses).includes("checkout"),
    );
    expect(checkout?.with.ref).toBe("${{ steps.resolve.outputs.ref }}");
    const verify = stepsOf("resolve").find(
      (s) => s.name === "Verify tag commit is on main",
    );
    expect(verify?.if).toContain("steps.resolve.outputs.tag != ''");
    for (const job of ["publish-npm", "publish-image"]) {
      const co = stepsOf(job).find((s) => String(s.uses).includes("checkout"));
      expect(co?.with.ref).toBe("${{ needs.resolve.outputs.ref }}");
    }
    expect(wf.jobs["consumer-smoke"].if).toContain("dry_run != 'true'");
  });

  test("publish path is gated: resolve depends on guard and requires the tag be on main", () => {
    expect(wf.jobs.resolve.needs).toBe("guard");
    expect(wf.jobs.resolve.if).toContain("needs.guard.result != 'failure'");
    expect(wf.jobs["publish-npm"].needs).toBe("resolve");
    expect(wf.jobs["publish-image"].needs).toBe("resolve");
    expect(runText("resolve")).toContain("merge-base --is-ancestor");
    expect(runText("resolve")).toContain("origin/main");
  });

  test("every action is pinned to a full commit SHA", () => {
    // Local reusable-workflow calls (./...) are in-repo, not third-party.
    const uses = [...raw.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)]
      .map((m) => m[1])
      .filter((u) => !u.startsWith("./"));
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) expect(u).toMatch(/@[0-9a-f]{40}$/);
  });

  test("uses RELEASE_PAT, not the nonexistent GitHub App or an npm token", () => {
    expect(raw).toContain("secrets.RELEASE_PAT");
    expect(raw).not.toMatch(/RELEASE_APP_/);
    expect(raw).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN/);
  });

  test("semantic-release dry run is selected by the dry_run input", () => {
    const steps = stepsOf("release");
    const dry = steps.find((s) => s.run === "bunx semantic-release --dry-run");
    const real = steps.find((s) => s.run === "bunx semantic-release");
    expect(dry?.if).toContain("inputs.dry_run");
    expect(real?.if).toContain("!inputs.dry_run");
  });

  test("npm publish uses OIDC trusted publishing with provenance, only in the publish job", () => {
    expect(wf.jobs["publish-npm"].permissions["id-token"]).toBe("write");
    for (const [name, job] of Object.entries<Step>(wf.jobs)) {
      if (name !== "publish-npm") {
        expect(job.permissions?.["id-token"]).toBeUndefined();
      }
    }
    const run = runText("publish-npm");
    expect(run).toContain("--provenance");
    expect(run).toContain("npm@^11.5.1");
    expect(wf.jobs["publish-npm"].strategy.matrix.package).toEqual([
      "lib",
      "runtime",
      "admin",
    ]);
  });

  test("pack pins @app-vitals/* ranges to VERSION and asserts them before publish", () => {
    const steps: { name?: string; run?: string }[] =
      wf.jobs["publish-npm"].steps;
    const names = steps.map((s) => s.name);
    const pack = names.indexOf("Pack");
    const assertStep = names.indexOf("Assert packed dependency ranges");
    expect(assertStep).toBe(pack + 1);
    expect(names.indexOf("Publish")).toBeGreaterThan(assertStep);
    expect(steps[pack]?.run).toContain("pack-ranges.ts rewrite");
    expect(steps[assertStep]?.run).toContain("pack-ranges.ts assert");
  });

  test("npm publish is idempotent and honours dry run", () => {
    const run = runText("publish-npm");
    expect(run).toMatch(/npm view "\$NAME@\$VERSION"/);
    expect(run).toContain("exit 0");
    expect(run).toContain("FLAGS+=(--dry-run)");
  });

  test("images are built for all three repos and pushed only outside dry run when absent", () => {
    const job = wf.jobs["publish-image"];
    expect(job.strategy.matrix.include).toEqual([
      { image: "agent", dockerfile: "runtime/Dockerfile" },
      { image: "agent-admin", dockerfile: "admin/Dockerfile" },
      { image: "agent-chat", dockerfile: "chat/Dockerfile" },
    ]);
    const push = stepsOf("publish-image").find((s) => s.name === "Push image");
    expect(push?.if).toContain("dry_run != 'true'");
    expect(push?.if).toContain("exists != 'true'");
    expect(runText("publish-image")).toContain("docker manifest inspect");
  });

  test("the agent image is built with the plugin version stamped to the release version", () => {
    const steps = stepsOf("publish-image");
    const names = steps.map((s) => s.name ?? s.uses);
    const stamp = steps.find(
      (s) => s.name === "Stamp the agent-platform plugin version",
    );
    expect(stamp?.run).toBe('bun scripts/stamp-plugin-version.ts "$VERSION"');
    expect(stamp?.if).toContain("matrix.image == 'agent'");
    expect(stamp?.if).toContain("exists != 'true'");
    expect(wf.jobs["publish-image"].env.VERSION).toBe(
      "${{ needs.resolve.outputs.version }}",
    );
    const i = names.indexOf("Stamp the agent-platform plugin version");
    expect(i).toBeGreaterThan(
      names.indexOf("Check whether the image tag already exists"),
    );
    expect(i).toBeLessThan(names.indexOf("Build image"));
    // bun must be installed before the stamp step runs.
    const bun = names.findIndex((n) => String(n).includes("setup-bun"));
    expect(bun).toBeGreaterThan(-1);
    expect(bun).toBeLessThan(i);
  });

  test("image guards run before the push step", () => {
    const names = stepsOf("publish-image").map((s) => s.name ?? s.uses);
    const idx = (n: string) => names.indexOf(n);
    expect(idx("Build image")).toBeGreaterThan(-1);
    expect(idx("Build image")).toBeLessThan(idx("Push image"));
    expect(
      idx("Verify browser launch under sandbox restrictions"),
    ).toBeLessThan(idx("Push image"));
    expect(idx("Base-image contract smoke test")).toBeLessThan(
      idx("Push image"),
    );
    expect(runText("publish-image")).toContain(
      "runtime/base-image-contract.smoke.test.ts",
    );
  });

  test("semantic-release no longer pushes commits to protected main", () => {
    const rc = JSON.parse(readFileSync(join(root, ".releaserc.json"), "utf8"));
    const names = rc.plugins.map((p: string | string[]) =>
      Array.isArray(p) ? p[0] : p,
    );
    expect(names).not.toContain("@semantic-release/git");
    expect(names).toContain("@semantic-release/github");
  });

  test("published packages are public and carry a repository for provenance", () => {
    for (const dir of ["lib", "runtime", "admin"]) {
      const pkg = JSON.parse(
        readFileSync(join(root, dir, "package.json"), "utf8"),
      );
      expect(pkg.private).toBeUndefined();
      expect(pkg.publishConfig.access).toBe("public");
      expect(pkg.repository.url).toContain("github.com/app-vitals/agent");
    }
  });

  test("no job dispatches to another repository", () => {
    expect(wf.jobs["notify-shipwright"]).toBeUndefined();
    expect(raw).not.toContain("DISPATCH_TOKEN");
    expect(raw).not.toContain("repos/app-vitals/shipwright/dispatches");
  });
});

describe("agent-chat image", () => {
  test("is built from chat/Dockerfile, tagged with the plain platform semver and pushed with the others", () => {
    const job = wf.jobs["publish-image"];
    expect(job.env.IMAGE).toBe("ghcr.io/app-vitals/${{ matrix.image }}");
    expect(job.env.VERSION).toBe("${{ needs.resolve.outputs.version }}");
    expect(job.strategy.matrix.include).toContainEqual({
      image: "agent-chat",
      dockerfile: "chat/Dockerfile",
    });
    expect(job.permissions.packages).toBe("write");
  });

  test("the chat Dockerfile is standalone and keeps its module-resolution guard", () => {
    const df = readFileSync(join(root, "chat/Dockerfile"), "utf8");
    expect(df).toContain("bun build");
    expect(df).toContain("USER 1000");
    expect(df).toContain('ENTRYPOINT ["bun", "run", "chat/src/main.ts"]');
    expect(df).not.toMatch(/COPY\s+(\.|runtime|admin)\s/);
  });

  test("the CI gate job needs every ci.yml job except the main-only coverage job and fails on anything but success", () => {
    // biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
    const ci = Bun.YAML.parse(
      readFileSync(join(root, ".github/workflows/ci.yml"), "utf8"),
    ) as any;
    const gate = ci.jobs["ci-gate"];
    expect(gate.name).toBe("CI");
    expect(gate.if).toBe("always()");
    const others = Object.keys(ci.jobs).filter(
      (j) => j !== "ci-gate" && j !== "coverage",
    );
    expect([...gate.needs].sort()).toEqual(others.sort());
    expect(gate.needs).toHaveLength(15);
    // The old aggregate check is gone; CI is the only required aggregate.
    expect(ci.jobs.ci).toBeUndefined();
    const run = gate.steps.map((s: Step) => s.run ?? "").join("\n");
    expect(run).toContain('[ "$r" != "success" ]');
  });

  test("the chat image is built by CI before a release can proceed", () => {
    const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
    expect(ci).toContain("docker build -f chat/Dockerfile");
  });
});

describe("image build and digest hand-off", () => {
  const steps = () => stepsOf("publish-image");
  const idxByName = (n: string) => steps().findIndex((s) => s.name === n);

  test("the release workflow runs no image scan; scanning is the scheduled image-scan workflow", () => {
    const raw = readFileSync(
      join(root, ".github/workflows/release.yml"),
      "utf8",
    );
    expect(raw.toLowerCase()).not.toContain("trivy");
    expect(
      steps().some((s) => String(s.run ?? "").includes("GITHUB_STEP_SUMMARY")),
    ).toBe(false);
  });

  test("the image is built and smoke-tested before it is pushed", () => {
    const build = idxByName("Build image");
    const push = idxByName("Push image");
    expect(build).toBeGreaterThanOrEqual(0);
    expect(push).toBeGreaterThan(build);
    expect(idxByName("Base-image contract smoke test")).toBeGreaterThan(build);
    expect(idxByName("Base-image contract smoke test")).toBeLessThan(push);
  });

  test("the push step captures the pushed digest and uploads it per matrix entry", () => {
    const push = steps()[idxByName("Push image")];
    expect(push.id).toBe("push");
    expect(push.run).toContain("docker push");
    expect(push.run).toMatch(/sha256:/);
    const upload = steps().find((s) =>
      String(s.uses).startsWith("actions/upload-artifact@"),
    );
    expect(upload?.with.name).toBe("image-digest-${{ matrix.image }}");
    expect(upload?.if).toContain("steps.push.outcome == 'success'");
    expect(steps().indexOf(upload as Step)).toBeGreaterThan(
      idxByName("Push image"),
    );
  });
});

describe("automatic release on merge to main", () => {
  test("a push to main starts the workflow, but only the AUTO_RELEASE variable lets it release", () => {
    expect(wf.on.push.branches).toEqual(["main"]);
    for (const job of ["wait", "release"]) {
      expect(wf.jobs[job].if).toContain("vars.AUTO_RELEASE == 'true'");
      expect(wf.jobs[job].if).toContain("github.ref_type == 'branch'");
    }
    // Nothing else may start on a branch push.
    expect(wf.jobs.guard.if).toContain("workflow_dispatch");
    expect(wf.jobs.resolve.if).not.toContain("AUTO_RELEASE");
  });

  test("tag-path conditions key off ref_type so a branch push is never validated as a tag", () => {
    expect(wf.jobs.resolve.if).toContain("github.ref_type == 'tag'");
    expect(wf.jobs.resolve.if).not.toMatch(/event_name == 'push' \|\|/);
    expect(wf.on.push.tags[0]).toBe("v[0-9]+.[0-9]+.[0-9]+");
  });

  test("version cuts are serialized and never cancelled, without queueing tag publishes behind them", () => {
    // A workflow-level group keeps one pending run, so a later main push would
    // cancel a queued tag-push publish and the wait job would block manual runs.
    expect(wf.concurrency).toBeUndefined();
    expect(wf.jobs.release.concurrency).toEqual({
      group: "release",
      "cancel-in-progress": false,
    });
    for (const job of ["wait", "resolve", "publish-npm", "publish-image"]) {
      expect(wf.jobs[job].concurrency).toBeUndefined();
    }
  });

  test("the release job waits for CI and a red wait blocks it", () => {
    expect(wf.jobs.release.needs).toEqual(["guard", "wait"]);
    expect(wf.jobs.release.if).toContain("needs.wait.result != 'failure'");
    expect(wf.jobs.release.if).toContain("needs.guard.result != 'failure'");
    expect(wf.jobs.release.if).toContain("!cancelled()");
  });

  test("the wait job requires the single CI check-run and fails on red, missing or timeout", () => {
    const job = wf.jobs.wait;
    expect(job.permissions.checks).toBe("read");
    expect(job["timeout-minutes"]).toBeGreaterThan(25);
    const run = runText("wait");
    expect(run).toContain('REQUIRED=("CI")');
    // Must match the job name CI actually reports.
    const ciRaw = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
    expect(ciRaw).toContain("name: CI\n    needs:");
    expect(run).toContain("commits/$SHA/check-runs");
    // red: any completed conclusion other than success exits 1
    expect(run).toMatch(/success\) ;;/);
    expect(run).toMatch(/not releasing \$SHA" >&2\s+exit 1/);
    // missing and still-running checks keep waiting, then time out red
    expect(run).toContain("missing | pending) PENDING=1");
    expect(run).toContain("DEADLINE=$((SECONDS + 25 * 60))");
    expect(run).toMatch(/after 25 minutes[^\n]*>&2\n\s+exit 1/);
  });

  test("no job or step uses continue-on-error and no alert job was added", () => {
    expect(raw).not.toContain("continue-on-error");
    expect(Object.keys(wf.jobs).sort()).toEqual(
      [
        "consumer-smoke",
        "guard",
        "publish-image",
        "publish-npm",
        "release",
        "resolve",
        "wait",
      ].sort(),
    );
    expect(raw).not.toMatch(/slack/i);
  });
});

describe("tag-push publish gating", () => {
  // `guard` is skipped on a tag push, and the default success() condition
  // fails when any ancestor was skipped, so every downstream job must opt out
  // with !cancelled() and gate on the results it actually depends on.
  const downstream = ["publish-npm", "publish-image", "consumer-smoke"];

  test.each(downstream)(
    "%s runs when guard is skipped but not when resolve fails or the run is cancelled",
    (name) => {
      const cond: string = wf.jobs[name].if ?? "";
      expect(cond).toContain("!cancelled()");
      expect(cond).toContain("needs.resolve.result == 'success'");
    },
  );

  test.each(["consumer-smoke"])(
    "%s also requires both publish jobs to succeed",
    (name) => {
      const cond: string = wf.jobs[name].if;
      expect(cond).toContain("needs.publish-npm.result == 'success'");
      expect(cond).toContain("needs.publish-image.result == 'success'");
      expect(cond).toContain("needs.resolve.outputs.dry_run != 'true'");
    },
  );

  test("a failed guard still blocks publishing through resolve", () => {
    expect(wf.jobs.resolve.needs).toBe("guard");
    expect(wf.jobs.resolve.if).toContain("needs.guard.result != 'failure'");
    for (const name of ["publish-npm", "publish-image"]) {
      expect(wf.jobs[name].needs).toBe("resolve");
    }
  });
});

describe("consumer-smoke workflow", () => {
  const cRaw = readFileSync(
    join(root, ".github/workflows/consumer-smoke.yml"),
    "utf8",
  );
  // biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
  const cwf = (Bun.YAML.parse(cRaw) as any) ?? {};
  const cSteps: Step[] = Object.values<Step>(cwf.jobs).flatMap((j) => j.steps);
  const cRun = cSteps.map((s) => s.run ?? "").join("\n");

  test("is reusable and manually dispatchable with a version, no workflow_run", () => {
    expect(cwf.on.workflow_run).toBeUndefined();
    expect(cwf.on.workflow_call.inputs.version.type).toBe("string");
    expect(cwf.on.workflow_call.inputs.version.required).toBe(true);
    expect(cwf.on.workflow_dispatch.inputs.version.type).toBe("string");
  });

  test("release.yml calls it after publishing, never on dry runs", () => {
    const job = wf.jobs["consumer-smoke"];
    expect(job.uses).toBe("./.github/workflows/consumer-smoke.yml");
    expect(job.needs).toEqual(["resolve", "publish-npm", "publish-image"]);
    expect(job.if).toContain("needs.resolve.outputs.dry_run != 'true'");
    expect(job.with.version).toContain("needs.resolve.outputs.version");
    expect(job.permissions).toEqual({ contents: "read", packages: "read" });
  });

  test("least privilege, pinned actions, bun 1.5.0 with no cache", () => {
    expect(cwf.permissions).toEqual({ contents: "read" });
    const uses = [...cRaw.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)].map(
      (m) => m[1],
    );
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) expect(u).toMatch(/@[0-9a-f]{40}$/);
    // Same SHAs as release.yml.
    for (const u of uses) expect(raw).toContain(u);
    const bun = cSteps.find((s) => String(s.uses).includes("setup-bun"));
    expect(bun?.with["bun-version"]).toBe("1.5.0");
    expect(bun?.with["no-cache"]).toBe(true);
  });

  test("checks out the release tag and runs the script plus the base-image contract", () => {
    const checkout = cSteps.find((s) => String(s.uses).includes("checkout"));
    expect(checkout?.with.ref).toContain("refs/tags/");
    expect(checkout?.with["persist-credentials"]).toBe(false);
    expect(cRun).toContain("scripts/consumer-smoke.ts");
    expect(cRun).toContain(
      'SHIPWRIGHT_CONTRACT_BASE_IMAGE="ghcr.io/app-vitals/agent:$VERSION" bun test --config=bunfig.smoke.toml runtime/base-image-contract.smoke.test.ts',
    );
  });
});

describe("Push image retry", () => {
  const pushStep = (): Step =>
    stepsOf("publish-image").find((s) => s.name === "Push image") as Step;
  const PUSH_ERR = "error from registry: blob unknown to registry";
  const READ_ERR = "error from registry: manifest unknown";
  const digestOf = (n: number) => `sha256:${String(n).padStart(64, "0")}`;

  // Stub docker: push N fails while N <= PUSH_FAILS (optionally printing a
  // digest anyway), a push that succeeds prints digest N, and read-back
  // (`docker buildx imagetools inspect`) fails while its count <= INSPECT_FAILS.
  const DOCKER_STUB = `#!/usr/bin/env bash
echo "$*" >> "$STUB_DIR/calls.log"
case "$1" in
  push)
    n=$(grep -c '^push' "$STUB_DIR/calls.log")
    if [ "$n" -le "\${PUSH_FAILS:-0}" ]; then
      if [ -n "\${PUSH_FAIL_PRINTS_DIGEST:-}" ]; then
        echo "pushed: digest: sha256:$(printf '%064d' "$n") size: 1234"
      fi
      echo "${PUSH_ERR}" >&2
      exit 1
    fi
    if [ -n "\${PUSH_NO_DIGEST:-}" ]; then echo "pushed"; exit 0; fi
    echo "1.2.3: digest: sha256:$(printf '%064d' "$n") size: 1234"
    exit 0 ;;
  buildx)
    n=$(grep -c '^buildx imagetools' "$STUB_DIR/calls.log")
    if [ "$n" -le "\${INSPECT_FAILS:-0}" ]; then echo "${READ_ERR}" >&2; exit 1; fi
    echo "Name: ghcr.io/app-vitals/agent:1.2.3"
    exit 0 ;;
esac
exit 0
`;
  const SLEEP_STUB = `#!/usr/bin/env bash
echo "$*" >> "$STUB_DIR/sleep.log"
`;

  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function runPush(env: Record<string, string> = {}) {
    const base = mkdtempSync(join(tmpdir(), "release-push-"));
    dirs.push(base);
    const bin = join(base, "bin");
    const runner = join(base, "runner");
    const stub = join(base, "stub");
    for (const d of [bin, runner, stub]) mkdirSync(d);
    writeFileSync(join(bin, "docker"), DOCKER_STUB, { mode: 0o755 });
    writeFileSync(join(bin, "sleep"), SLEEP_STUB, { mode: 0o755 });
    const r = Bun.spawnSync({
      cmd: ["bash", "-e", "-c", String(pushStep().run)],
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        RUNNER_TEMP: runner,
        IMAGE: "ghcr.io/app-vitals/agent",
        VERSION: "1.2.3",
        STUB_DIR: stub,
        ...env,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const lines = (f: string) =>
      existsSync(join(stub, f))
        ? readFileSync(join(stub, f), "utf8").trim().split("\n")
        : [];
    const calls = lines("calls.log");
    return {
      code: r.exitCode,
      out: `${r.stdout.toString()}${r.stderr.toString()}`,
      pushes: calls.filter((c) => c.startsWith("push")).length,
      inspects: calls.filter((c) => c.startsWith("buildx imagetools")).length,
      sleeps: lines("sleep.log"),
      digestFile: join(runner, "digest", "digest.txt"),
    };
  }
  const digestText = (path: string) =>
    existsSync(path) ? readFileSync(path, "utf8").trim() : undefined;

  test("succeeds first time with one push, one read-back and no pause", () => {
    const r = runPush();
    expect(r.code).toBe(0);
    expect(r.pushes).toBe(1);
    expect(r.inspects).toBe(1);
    expect(r.sleeps).toEqual([]);
    expect(digestText(r.digestFile)).toBe(digestOf(1));
  });

  test("a push that fails once is retried after one pause and the digest comes from the successful attempt", () => {
    const r = runPush({ PUSH_FAILS: "1" });
    expect(r.code).toBe(0);
    expect(r.pushes).toBe(2);
    expect(r.sleeps).toEqual(["30"]);
    expect(digestText(r.digestFile)).toBe(digestOf(2));
  });

  test("a push that always fails makes 3 attempts with 2 pauses, prints the registry error and writes no digest", () => {
    const r = runPush({ PUSH_FAILS: "99" });
    expect(r.code).not.toBe(0);
    expect(r.pushes).toBe(3);
    expect(r.inspects).toBe(0);
    expect(r.sleeps).toEqual(["30", "30"]);
    expect(r.out).toContain(PUSH_ERR);
    expect(existsSync(r.digestFile)).toBe(false);
  });

  test("a push that succeeds but whose read-back always fails is retried, prints the read-back error and writes no digest", () => {
    const r = runPush({ INSPECT_FAILS: "99" });
    expect(r.code).not.toBe(0);
    expect(r.pushes).toBe(3);
    expect(r.inspects).toBe(3);
    expect(r.sleeps).toEqual(["30", "30"]);
    expect(r.out).toContain(READ_ERR);
    expect(existsSync(r.digestFile)).toBe(false);
  });

  test("a read-back that fails once is retried, and the digest comes from the attempt that passed read-back", () => {
    const r = runPush({ INSPECT_FAILS: "1" });
    expect(r.code).toBe(0);
    expect(r.pushes).toBe(2);
    expect(r.inspects).toBe(2);
    expect(r.sleeps).toEqual(["30"]);
    expect(digestText(r.digestFile)).toBe(digestOf(2));
  });

  test("a push that exits non-zero counts as a failure even when its output contains a digest", () => {
    const r = runPush({ PUSH_FAILS: "1", PUSH_FAIL_PRINTS_DIGEST: "1" });
    expect(r.code).toBe(0);
    expect(r.pushes).toBe(2);
    expect(digestText(r.digestFile)).toBe(digestOf(2));
  });

  test("a push that exits zero without a digest is a failed attempt", () => {
    const r = runPush({ PUSH_NO_DIGEST: "1" });
    expect(r.code).not.toBe(0);
    expect(r.pushes).toBe(3);
    expect(r.out).toContain("no digest in docker push output");
    expect(existsSync(r.digestFile)).toBe(false);
  });

  test("static: pipefail, bounded docker calls, and the step's worst case fits its own timeout", () => {
    const step = pushStep();
    const run = String(step.run);
    expect(run).toContain("set -o pipefail");
    expect(run).toContain("2>&1 | tee");
    expect(run).toContain('docker buildx imagetools inspect "$IMAGE:$VERSION"');
    expect(step.id).toBe("push");
    expect(step.if).toBe(
      "${{ needs.resolve.outputs.dry_run != 'true' && steps.exists.outputs.exists != 'true' }}",
    );
    const timeouts = [...run.matchAll(/timeout (\d+)m /g)].map((m) =>
      Number(m[1]),
    );
    expect(timeouts.length).toBe(2);
    const pauses = [...run.matchAll(/sleep (\d+)/g)].map((m) => Number(m[1]));
    expect(pauses).toEqual([30]);
    const worstSeconds =
      3 * timeouts.reduce((a, b) => a + b, 0) * 60 + 2 * pauses[0];
    expect(step["timeout-minutes"]).toBeGreaterThan(0);
    expect(worstSeconds).toBeLessThanOrEqual(step["timeout-minutes"] * 60);
    // Leave room in the 30 minute job for the image build before this step.
    expect(step["timeout-minutes"]).toBeLessThanOrEqual(20);
  });
});
