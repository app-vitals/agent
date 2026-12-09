/**
 * SWI-17.3: short-lived signed `setup_resume` cookie. The Slack callback
 * consumes the Slack provision-state cookie and the xapp-token form sits in
 * between, so the deferred (non-secret) GitHub step is re-signed here and read
 * and cleared by the setup page. Verification never throws: a missing, expired
 * or tampered cookie yields `null` so the setup page degrades to the checklist.
 */
import { sign, verify } from "hono/jwt";

export const SETUP_RESUME_COOKIE: string = "setup_resume";
export const SETUP_RESUME_TTL_SECONDS: number = 900; // 15 min: covers the xapp-token form

export interface SetupResume {
  agentId: string;
  githubOrg?: string;
  ghAppPublic?: boolean;
  resumeGithub?: boolean;
  /** Non-blocking GitHub warning carried from the combined create flow. */
  warning?: string;
}

export async function signSetupResume(
  data: SetupResume,
  secret: string,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return sign(
    { ...data, iat: now, exp: now + SETUP_RESUME_TTL_SECONDS },
    secret,
    "HS256",
  );
}

export async function verifySetupResume(
  token: string | undefined,
  secret: string,
): Promise<SetupResume | null> {
  if (!token) return null;
  try {
    const p = (await verify(token, secret, "HS256")) as Record<string, unknown>;
    if (typeof p.agentId !== "string") return null;
    return {
      agentId: p.agentId,
      githubOrg: typeof p.githubOrg === "string" ? p.githubOrg : undefined,
      ghAppPublic:
        typeof p.ghAppPublic === "boolean" ? p.ghAppPublic : undefined,
      resumeGithub: p.resumeGithub === true ? true : undefined,
      warning: typeof p.warning === "string" ? p.warning : undefined,
    };
  } catch {
    return null;
  }
}
