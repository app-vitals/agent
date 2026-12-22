/**
 * runtime/mcp-proxy-status-report.ts
 *
 * Reports each backend's state and advertised tool names from the proxy child
 * to admin (`PUT /agents/{id}/mcp-servers/status`, runtime key only), so the
 * MCP Servers card can show "connected, 12 tools" or "failed to connect".
 *
 * The report carries backend names, states and well-formed tool names only:
 * never a setting, URL, header or credential. Reports are serialized and
 * coalesced; an unchanged snapshot is not resent (except by `resend()`, used
 * after each config sync). A failed report is retried
 * on the next call; a 404 (an admin without the endpoint) counts as done.
 * Never throws; the only log line is fixed text.
 */

import type { BackendState, BackendStatus } from "./mcp-proxy.ts";

/** Most tool names reported per backend. */
export const MAX_REPORTED_TOOLS: number = 500;

/** MCP tool names: the spec's charset, bounded (as in mcp-proxy-log-forward.ts). */
const TOOL = /^[A-Za-z0-9_.-]{1,128}$/;

/** Abort a report that takes longer than this. */
const REPORT_TIMEOUT_MS = 10_000;

export interface McpServerStatusReportEntry {
  name: string;
  state: BackendState;
  tools: string[];
}

/** The request body of the status endpoint. */
export interface McpServerStatusReport {
  servers: McpServerStatusReportEntry[];
}

/**
 * The report for a snapshot: tool names that are not well formed (including
 * redacted ones) are dropped, duplicates removed, the list capped. A backend
 * that is not connected reports no tools.
 */
export function toStatusReport(
  statuses: readonly BackendStatus[],
): McpServerStatusReport {
  return {
    servers: statuses.map((s) => {
      const connected = s.state === "connected" || s.state === "zero_tools";
      const tools = connected
        ? [...new Set(s.tools.filter((t) => TOOL.test(t)))].slice(
            0,
            MAX_REPORTED_TOOLS,
          )
        : [];
      return { name: s.name, state: s.state, tools };
    }),
  };
}

export interface McpStatusReporterOptions {
  apiUrl: string;
  agentId: string;
  /** The runtime-kind key. Held in memory only. */
  apiKey: string;
  /** The current status of every backend. */
  snapshot: () => readonly BackendStatus[];
  fetch?: typeof fetch;
  log?: (message: string) => void;
}

export class McpStatusReporter {
  private readonly url: string;
  private readonly apiKey: string;
  private readonly snapshot: () => readonly BackendStatus[];
  private readonly fetchFn: typeof fetch;
  private readonly log: (message: string) => void;
  private chain: Promise<void> = Promise.resolve();
  /** True while a queued run has not started; it will read a fresh snapshot. */
  private queued = false;
  private lastSent: string | null = null;
  /** Set by resend(): the next run sends even an unchanged snapshot. */
  private forceNext = false;

  constructor(options: McpStatusReporterOptions) {
    this.url = `${options.apiUrl.replace(/\/+$/, "")}/agents/${encodeURIComponent(options.agentId)}/mcp-servers/status`;
    this.apiKey = options.apiKey;
    this.snapshot = options.snapshot;
    this.fetchFn = options.fetch ?? fetch;
    this.log = options.log ?? ((m) => console.warn(m));
  }

  /**
   * Reports the current snapshot. Settles once a report that read the
   * snapshot after this call has finished. Never rejects.
   */
  report(): Promise<void> {
    if (this.queued) return this.chain;
    this.queued = true;
    this.chain = this.chain.then(async () => {
      this.queued = false;
      await this.sendOnce();
    });
    return this.chain;
  }

  /**
   * Like report(), but sends even an unchanged snapshot, so admin catches up
   * after a config sync (or an admin that lost the last report).
   */
  resend(): Promise<void> {
    this.forceNext = true;
    return this.report();
  }

  private async sendOnce(): Promise<void> {
    const force = this.forceNext;
    this.forceNext = false;
    const body = JSON.stringify(toStatusReport(this.snapshot()));
    if (!force && body === this.lastSent) return;
    try {
      const response = await this.fetchFn(this.url, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body,
        signal: AbortSignal.timeout(REPORT_TIMEOUT_MS),
      });
      await response.body?.cancel().catch(() => {});
      if (response.ok || response.status === 404) {
        this.lastSent = body;
        return;
      }
    } catch {
      // The error text may echo request details; log nothing more.
    }
    this.log("mcp-proxy: status report failed");
  }
}
