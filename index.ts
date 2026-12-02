/**
 * index.ts
 * Agent server entrypoint, spawned by runtime/entrypoint.ts (../index.ts).
 *
 * The composition root of the plain platform: no extensions. Downstream
 * images that add behavior replace this file with one that passes their
 * extension factories to startAgent().
 */

import { makeProcessNonDumpable } from "@app-vitals/agent-runtime/process-hardening";
import { startAgent } from "@app-vitals/agent-runtime/boot";

// Before any config or secret is read. Static imports above evaluate first,
// but none of them load config or secrets at module scope.
makeProcessNonDumpable();

await startAgent([]);
