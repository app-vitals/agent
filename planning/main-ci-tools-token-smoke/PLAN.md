# Plan: main-ci-tools-token-smoke

## Pass 1

### Problem
Main CI has been red since `8e374b6`. #482 made tools tokens get 403 on any `/agents/**` route that matches no policy rule. #478 added `admin/src/admin-auth-profiles.smoke.test.ts`, which probes the undeclared route `GET /agents/agent-1/x` and expects 404 for `tools-token`. The two PRs were branched and tested separately and merged 4 minutes apart, so neither CI saw the other.

### Design
Single test-expectation change. In the `"agents admin API (full)"` entry of `EXPECTED`, set `"tools-token": 403`. The 403 is the intended deny-by-default behavior from #482, so the characterization test is stale, not the policy. No production code changes.

### Tasks
| Task | Depends on | HITL |
|---|---|---|
| main-ci-tools-token-smoke-1.1 | — | |

Safe to deploy standalone: yes.

### Decision Log
- No spec document: the session was planned from a verbal description given in chat.
