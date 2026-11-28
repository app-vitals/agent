import { describe, expect, it } from "bun:test";
import { sign } from "hono/jwt";
import {
  SETUP_RESUME_COOKIE,
  signSetupResume,
  verifySetupResume,
} from "./setup-resume.ts";

const SECRET = "s3cret";

describe("setup_resume cookie", () => {
  it("uses the setup_resume cookie name", () => {
    expect(SETUP_RESUME_COOKIE).toBe("setup_resume");
  });

  it("round-trips carried data", async () => {
    const token = await signSetupResume(
      {
        agentId: "a1",
        githubOrg: "org",
        ghAppPublic: true,
        resumeGithub: true,
      },
      SECRET,
    );
    expect(await verifySetupResume(token, SECRET)).toEqual({
      agentId: "a1",
      githubOrg: "org",
      ghAppPublic: true,
      resumeGithub: true,
      warning: undefined,
    });
  });

  it("returns null for missing, tampered, wrong-secret and expired tokens", async () => {
    const token = await signSetupResume({ agentId: "a1" }, SECRET);
    expect(await verifySetupResume(undefined, SECRET)).toBeNull();
    expect(await verifySetupResume("garbage", SECRET)).toBeNull();
    expect(await verifySetupResume(token, "other")).toBeNull();
    expect(await verifySetupResume(`${token}x`, SECRET)).toBeNull();
    const now = Math.floor(Date.now() / 1000);
    const expired = await sign(
      { agentId: "a1", iat: now - 100, exp: now - 10 },
      SECRET,
      "HS256",
    );
    expect(await verifySetupResume(expired, SECRET)).toBeNull();
  });

  it("returns null when the payload has no agentId", async () => {
    const now = Math.floor(Date.now() / 1000);
    const t = await sign({ exp: now + 60 }, SECRET, "HS256");
    expect(await verifySetupResume(t, SECRET)).toBeNull();
  });
});
