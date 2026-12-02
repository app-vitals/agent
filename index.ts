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

// First thing, before any config or secret is loaded.
makeProcessNonDumpable();

await startAgent([]);
