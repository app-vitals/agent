import {
  escapeHtml,
  renderShipwrightToolbar,
  baseStyles as toolbarBaseStyles,
} from "@app-vitals/agent-lib/web/toolbar.ts";
import {
  currentHeaderLogoUrl,
  currentToolbarViewer,
} from "./admin-ui-account-nav.ts";

export { escapeHtml };

/**
 * Shared responsive breakpoint constants (px), interpolated into `@media`
 * template strings across admin-ui-styles.ts and admin-ui-pages.ts so tests
 * can assert against the actual numeric constant instead of grepping for a
 * hardcoded literal like "640px" in the rendered HTML string.
 */
export const BREAKPOINT_MOBILE_MAX: number = 640;
export const BREAKPOINT_TABLET_MAX: number = 960;

export function baseStyles(): string {
  return `${toolbarBaseStyles()}
    /* ─── Page header ───────────────────────────────────── */
    .page-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 24px;
    }
    .page-title {
      font-size: 22px;
      font-weight: 700;
      color: var(--vos-text);
    }

    /* ─── Buttons ───────────────────────────────────────── */
    .btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 13px;
      font-weight: 500;
      padding: 7px 14px;
      border-radius: 6px;
      border: 1px solid transparent;
      cursor: pointer;
      font-family: inherit;
      text-decoration: none;
    }
    .btn-primary {
      background: var(--vos-primary);
      color: var(--vos-primary-text);
      border-color: var(--vos-primary);
    }
    .btn-primary:hover { background: var(--vos-primary-hover); }
    .btn-secondary {
      background: var(--vos-surface);
      color: var(--vos-text);
      border-color: var(--vos-border);
    }
    .btn-secondary:hover { background: var(--vos-surface-subtle); }
    .btn-danger {
      background: var(--vos-surface);
      color: var(--vos-danger);
      border-color: var(--vos-danger-bg);
    }
    .btn-danger:hover { background: var(--vos-danger-bg); }

    /* ─── Cards / panels ────────────────────────────────── */
    .card {
      background: var(--vos-surface);
      border: 1px solid var(--vos-border);
      border-radius: 10px;
      padding: 20px 24px;
      margin-bottom: 16px;
    }
    .card-title {
      font-size: 14px;
      font-weight: 600;
      color: var(--vos-text);
      margin-bottom: 16px;
      padding-bottom: 12px;
      border-bottom: 1px solid var(--vos-surface-subtle);
    }

    /* ─── Agent detail page — stat strip (AGA-1.2) ──────────── */
    .stat-strip {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 16px;
      margin-bottom: 24px;
    }
    .stat-tile {
      background: var(--vos-surface);
      border: 1px solid var(--vos-border);
      border-radius: 10px;
      padding: 16px;
      text-align: center;
    }
    .stat-tile-label {
      font-size: 12px;
      font-weight: 600;
      color: var(--vos-text-muted);
      text-transform: uppercase;
      letter-spacing: 0.5px;
      margin-bottom: 8px;
    }
    .stat-tile-value {
      font-size: 28px;
      font-weight: 700;
      color: var(--vos-text);
    }
    .stat-tile-value span {
      display: block;
    }
    .stat-tile-warning {
      background: var(--vos-warning-bg);
      border-color: var(--vos-warning-border);
    }
    .stat-tile-warning .stat-tile-label {
      color: var(--vos-warning-text);
    }
    .stat-tile-warning .stat-tile-value {
      color: var(--vos-warning-text);
    }

    /* ─── Tables ────────────────────────────────────────── */
    .data-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
    }
    .data-table th {
      text-align: left;
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      color: var(--vos-text-faint);
      padding: 8px 12px;
      border-bottom: 1px solid var(--vos-surface-subtle);
    }
    .data-table td {
      padding: 10px 12px;
      border-bottom: 1px solid var(--vos-surface-subtle);
      color: var(--vos-text-body);
      vertical-align: middle;
    }
    .data-table tr:last-child td {
      border-bottom: none;
    }
    .data-table tr:hover td {
      background: var(--vos-surface-muted);
    }

    /* ─── Agent list ────────────────────────────────────── */
    .agent-link {
      font-weight: 500;
      color: var(--vos-text);
      text-decoration: none;
    }
    .agent-link:hover { text-decoration: underline; }

    /* ─── Forms ─────────────────────────────────────────── */
    .form-group {
      margin-bottom: 16px;
    }
    .form-label {
      display: block;
      font-size: 13px;
      font-weight: 500;
      color: var(--vos-text-body);
      margin-bottom: 6px;
    }
    .form-input {
      width: 100%;
      padding: 8px 12px;
      font-size: 14px;
      font-family: inherit;
      border: 1px solid var(--vos-border);
      border-radius: 6px;
      background: var(--vos-surface);
      color: var(--vos-text);
    }
    .form-input:focus {
      outline: none;
      border-color: var(--vos-primary);
    }
    .form-row {
      display: flex;
      gap: 8px;
      align-items: flex-end;
    }
    .form-row .form-group {
      flex: 1;
      margin-bottom: 0;
    }

    /* ─── Login page ────────────────────────────────────── */
    .login-wrapper {
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .login-card {
      background: var(--vos-surface);
      border: 1px solid var(--vos-border);
      border-radius: 12px;
      padding: 40px;
      width: 100%;
      max-width: 400px;
    }
    .login-title {
      font-size: 20px;
      font-weight: 700;
      margin-bottom: 8px;
    }
    .login-subtitle {
      font-size: 13px;
      color: var(--vos-text-muted);
      margin-bottom: 28px;
    }

    /* ─── Alerts ────────────────────────────────────────── */
    .alert {
      padding: 10px 14px;
      border-radius: 6px;
      font-size: 13px;
      margin-bottom: 16px;
    }
    .alert-error {
      background: var(--vos-danger-bg);
      color: var(--vos-danger);
      border: 1px solid var(--vos-danger-border);
    }
    .alert-success {
      background: var(--vos-success-bg);
      color: var(--vos-success-text);
      border: 1px solid var(--vos-success-border);
    }
    .alert-warning {
      background: var(--vos-warning-bg);
      color: var(--vos-warning-text);
      border: 1px solid var(--vos-warning-border);
    }

    /* ─── Badges ────────────────────────────────────────── */
    .badge {
      display: inline-flex;
      align-items: center;
      font-size: 11px;
      font-weight: 600;
      padding: 2px 8px;
      border-radius: 9999px;
    }
    .badge-green {
      background: var(--vos-success-bg);
      color: var(--vos-success-text);
    }
    .badge-gray {
      background: var(--vos-surface-subtle);
      color: var(--vos-text-muted);
    }
    .badge-warning {
      background: var(--vos-warning-border);
      color: var(--vos-warning-text);
    }
    .badge-template {
      background: var(--vos-info-bg);
      color: var(--vos-info-text);
    }
    .badge-custom {
      background: var(--vos-violet-bg);
      color: var(--vos-violet-text);
    }

    /* ─── Scope pills (filter chips) ────────────────────── */
    .scope-pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-size: 11px;
      font-weight: 500;
      padding: 3px 10px;
      border-radius: 9999px;
      background: var(--vos-surface-subtle);
      color: var(--vos-text-body);
      border: 1px solid var(--vos-border);
    }
    .scope-pill.active {
      background: var(--vos-brand-bg);
      color: var(--vos-brand-strong);
      border-color: var(--vos-brand-border);
    }
    .scope-pill-remove {
      cursor: pointer;
      color: var(--vos-text-faint);
      font-weight: 700;
      line-height: 1;
    }
    .scope-pill-remove:hover { color: var(--vos-text-body); }

    /* Org/Repo multiselect filters (renderRepoOrgFilterFields) restyled as
       pill/tag-style fields (AXR-1.1). These stay two independent
       <select multiple> controls -- not merged into one combined pill. */
    .scope-select-group {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .scope-select {
      border-radius: 10px;
      background: var(--vos-surface-muted);
    }
    .scope-select option:checked {
      background: var(--vos-brand-bg);
      color: var(--vos-brand-strong);
    }

    /* ─── Board / column / card layout ──────────────────── */
    .board {
      display: flex;
      gap: 16px;
      align-items: flex-start;
      overflow-x: auto;
      padding-bottom: 8px;
    }
    .column {
      flex: 0 0 280px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      background: var(--vos-surface-muted);
      border: 1px solid var(--vos-border);
      border-radius: 10px;
      padding: 12px;
    }
    .column-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 12px;
      font-weight: 600;
      color: var(--vos-text-muted);
      text-transform: uppercase;
      letter-spacing: 0.5px;
      margin-bottom: 4px;
    }
    .column-count {
      font-size: 11px;
      font-weight: 600;
      color: var(--vos-text-faint);
      background: var(--vos-surface);
      border: 1px solid var(--vos-border);
      border-radius: 9999px;
      padding: 1px 8px;
    }
    /* Individual board items reuse .card for the panel look; this modifier
       tightens padding/margins for the denser board context. */
    .column .card {
      margin-bottom: 0;
      padding: 12px 14px;
    }

    /* ─── Additional badge variants (beyond badge-hitl/badge-dep) ───────── */
    .badge-purple {
      background: var(--vos-violet-bg);
      color: var(--vos-violet-text);
    }
    .badge-teal {
      background: var(--vos-teal-bg);
      color: var(--vos-teal-text);
    }

    /* ─── Header tooltip (hover, data-tip attribute) ────── */
    .header-tooltip {
      position: relative;
      cursor: help;
      border-bottom: 1px dotted var(--vos-text-faint);
    }
    .header-tooltip[data-tip]:hover::after {
      content: attr(data-tip);
      position: absolute;
      bottom: 125%;
      left: 50%;
      transform: translateX(-50%);
      white-space: nowrap;
      background: var(--vos-primary);
      color: var(--vos-primary-text);
      font-size: 11px;
      font-weight: 500;
      padding: 4px 8px;
      border-radius: 6px;
      z-index: 10;
      pointer-events: none;
    }

    /* ─── Info tip (ⓘ button + CSS popover; hover and focus-within) ─── */
    .info-tip { position: relative; display: inline-block; vertical-align: middle; }
    .info-tip-btn {
      border: 0;
      background: none;
      padding: 0 4px;
      cursor: pointer;
      font-size: 14px;
      line-height: 1;
      color: var(--vos-text-muted);
    }
    .info-tip-pop {
      display: none;
      position: absolute;
      left: 0;
      top: 100%;
      z-index: 10;
      width: 260px;
      padding: 10px 12px;
      border: 1px solid var(--vos-border);
      border-radius: 6px;
      background: var(--vos-surface);
      color: var(--vos-text);
      font-size: 12px;
      font-weight: normal;
      line-height: 1.4;
      text-align: left;
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
    }
    .info-tip-end .info-tip-pop { left: auto; right: 0; }
    .info-tip:hover .info-tip-pop,
    .info-tip:focus-within .info-tip-pop { display: block; }
    .info-tip-pop a { display: block; margin-top: 6px; }
    /* A scrolling table wrapper (overflow-x: auto) also clips vertically, which
       cuts off a popover opened from a row near its bottom edge. While a tip in
       the wrapper is open, let it overflow so the whole popover and its link
       show. */
    .data-table-wrapper:has(.info-tip:hover),
    .data-table-wrapper:has(.info-tip:focus-within) { overflow: visible; }

    /* ─── Heartbeat status dots (fresh/aging/stale) ─────── */
    .heartbeat-dot {
      display: inline-block;
      width: 8px;
      height: 8px;
      border-radius: 9999px;
      background: var(--vos-border-strong);
    }
    .heartbeat-dot.fresh { background: #22c55e; }
    .heartbeat-dot.aging { background: #f59e0b; }
    .heartbeat-dot.stale { background: #ef4444; }

    /* ─── More filters disclosure ───────────────────────── */
    .more-filters {
      margin-top: 8px;
    }
    .more-filters summary {
      cursor: pointer;
      font-size: 12px;
      font-weight: 500;
      color: var(--vos-text-muted);
      list-style: none;
    }
    .more-filters summary::-webkit-details-marker { display: none; }
    .more-filters summary::before {
      content: "▸";
      display: inline-block;
      margin-right: 4px;
      transition: transform 0.15s ease;
    }
    .more-filters[open] summary::before {
      transform: rotate(90deg);
    }
    .more-filters[open] summary {
      color: var(--vos-text);
    }
    /* Active-filter count badge — visible whether collapsed or open. */
    .more-filters summary .badge {
      margin-left: 6px;
      vertical-align: middle;
    }
    .more-filters-panel {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
      margin-top: 8px;
    }

    /* ─── Provision page ────────────────────────────────── */
    .provision-steps {
      display: flex;
      gap: 8px;
      margin-bottom: 24px;
    }
    .provision-step {
      font-size: 12px;
      font-weight: 500;
      color: var(--vos-text-faint);
      padding: 4px 10px;
      border-radius: 4px;
      background: var(--vos-surface-subtle);
    }
    .provision-step.active {
      background: var(--vos-primary);
      color: var(--vos-primary-text);
    }
    .oauth-url-box {
      word-break: break-all;
      background: var(--vos-surface-muted);
      border: 1px solid var(--vos-border);
      border-radius: 6px;
      padding: 12px 14px;
      font-size: 13px;
      font-family: monospace;
      margin-bottom: 16px;
    }

    /* ─── Empty states ──────────────────────────────────── */
    .empty-state {
      text-align: center;
      padding: 32px;
      color: var(--vos-text-faint);
      font-size: 13px;
    }

    /* ─── Code / monospace ──────────────────────────────── */
    .mono {
      font-family: "SF Mono", "Fira Code", Menlo, monospace;
      font-size: 12px;
    }

    /* ─── Responsive ────────────────────────────────────── */
    html, body {
      overflow-x: hidden;
      max-width: 100%;
    }
    .data-table-wrapper {
      overflow-x: auto;
      -webkit-overflow-scrolling: touch;
      /* Scroll-shadow: fades appear at edges when content overflows */
      background-color: var(--vos-surface);
      background-image:
        linear-gradient(to right, var(--vos-surface), var(--vos-surface)),
        linear-gradient(to right, rgba(0,0,0,0.05), transparent),
        linear-gradient(to left, var(--vos-surface), var(--vos-surface)),
        linear-gradient(to left, rgba(0,0,0,0.05), transparent);
      background-position: left, left, right, right;
      background-size: 20px 100%, 20px 100%, 24px 100%, 24px 100%;
      background-repeat: no-repeat;
      background-attachment: local, scroll, local, scroll;
    }
    .state-tab { padding: 5px 14px; }

    @media (max-width: ${BREAKPOINT_MOBILE_MAX}px) {
      .col-session, .col-repo, .col-source, .col-created { display: none; }
      .col-review-cycles, .col-patch-cycles, .col-claimed-by { display: none; }
      .col-tokens, .col-model { display: none; }
      .state-tab { padding: 13px 14px; }
      .vos-page {
        padding: 16px 12px 48px;
      }
      .card {
        padding: 14px 12px;
      }
      .form-row {
        flex-wrap: wrap;
      }
      .vos-toolbar {
        padding: 0 12px;
        gap: 12px;
      }
      .data-table-wrapper .data-table th,
      .data-table-wrapper .data-table td {
        white-space: nowrap;
      }
      /* Let the table bleed to card edges on mobile so scroll shadow aligns */
      .card .data-table-wrapper {
        margin: 0 -12px;
        padding: 0 12px;
      }
      .detail-table td:first-child {
        display: block;
        width: auto;
        white-space: normal;
      }
      .detail-table td:last-child {
        display: block;
        width: auto;
        padding-top: 0;
      }

      /* iOS Safari zooms in on focus for any input under 16px font-size. */
      .form-input,
      input[type="text"],
      input[type="search"],
      input[type="email"],
      input[type="password"],
      input[type="number"],
      textarea,
      select {
        font-size: 16px;
      }

      /* Touch targets: 44px minimum. .data-table .btn is excluded — a full
         44px target there would make the tasks/PRs tables absurdly tall —
         via an explicit override pinning it back to its current ~36px.
         Both selectors are specificity 0,2,0 vs 0,1,0, so .data-table .btn
         always wins regardless of declaration order within this block. */
      .btn {
        min-height: 44px;
        align-items: center;
      }
      .data-table .btn {
        min-height: 36px;
      }
      .thread-pane-link {
        min-height: 44px;
        display: flex;
        align-items: center;
      }
    }

    /* ─── Settings layout ─── */
    .settings-layout {
      display: flex;
      align-items: flex-start;
      gap: 32px;
    }
    .settings-sidebar {
      flex: 0 0 260px;
      width: 260px;
      padding-right: 16px;
      border-right: 1px solid var(--vos-border);
    }
    .settings-nav-mobile { display: none; }
    .settings-nav-section { margin-bottom: 16px; }
    .settings-nav-help {
      font-size: 13px;
      color: var(--vos-text-muted);
      padding: 0 12px 12px;
    }
    .settings-nav-label {
      font-size: 12px;
      font-weight: 600;
      color: var(--vos-text-muted);
      text-transform: uppercase;
      letter-spacing: 0.04em;
      padding: 0 12px 6px;
      margin-bottom: 6px;
      border-bottom: 1px solid var(--vos-border);
    }
    .settings-nav-link {
      display: block;
      padding: 6px 12px;
      border-radius: 6px;
      font-size: 14px;
      color: var(--vos-text);
      text-decoration: none;
    }
    .settings-nav-link:hover { background: var(--vos-bg); }
    .settings-nav-link[aria-current="page"] {
      background: var(--vos-brand-bg);
      color: var(--vos-brand);
      font-weight: 600;
    }
    .settings-content { flex: 1 1 auto; min-width: 0; }
    .settings-content .form-input,
    .settings-content input[type="text"],
    .settings-content input[type="email"],
    .settings-content input[type="password"],
    .settings-content input[type="number"],
    .settings-content input[type="search"] { max-width: 640px; }
    .settings-content h1 {
      font-size: 24px;
      font-weight: 600;
      color: var(--vos-text);
      margin: 0 0 24px;
      padding-bottom: 12px;
      border-bottom: 1px solid var(--vos-border);
    }
    .settings-section-title {
      font-size: 18px;
      font-weight: 600;
      color: var(--vos-text);
      margin: 32px 0 16px;
      padding-bottom: 8px;
      border-bottom: 1px solid var(--vos-border);
    }
    .settings-danger-zone {
      border: 1px solid var(--vos-danger);
      background: var(--vos-surface);
      border-radius: 8px;
      padding: 16px 20px;
      margin-top: 16px;
    }
    .settings-danger-zone > .settings-section-title {
      color: var(--vos-danger);
      margin-top: 0;
      border-bottom-color: var(--vos-danger-bg);
    }
    @media (max-width: ${BREAKPOINT_MOBILE_MAX}px) {
      .settings-layout { flex-direction: column; gap: 16px; }
      .settings-sidebar { display: none; }
      .settings-nav-mobile {
        display: block;
        width: 100%;
        border: 1px solid var(--vos-border);
        border-radius: 8px;
        background: var(--vos-surface);
      }
      .settings-nav-mobile summary {
        padding: 12px;
        min-height: 44px;
        box-sizing: border-box;
        cursor: pointer;
        font-weight: 600;
        color: var(--vos-brand);
      }
      .settings-nav-mobile .settings-nav-link { padding: 12px; }
    }
    /* ─── /Settings layout ─── */

    /* ─── Tablet band (641–${BREAKPOINT_TABLET_MAX}px) ──────────────── */
    @media (min-width: ${BREAKPOINT_MOBILE_MAX + 1}px) and (max-width: ${BREAKPOINT_TABLET_MAX}px) {
      .vos-page {
        padding: 24px 20px 56px;
      }
      .card {
        padding: 16px 18px;
      }
    }
  `;
}

export function renderAdminToolbar(userName: string, activePath = ""): string {
  const viewer = currentToolbarViewer();
  return renderShipwrightToolbar({
    userName,
    activePath,
    logoutAction: "/admin/logout",
    metricsUrl: process.env.METRICS_DASHBOARD_URL ?? "/dashboard",
    audience: viewer?.audience ?? "member",
    logoUrl: currentHeaderLogoUrl(),
    ...(viewer?.slotHtml ? { slotHtml: viewer.slotHtml } : {}),
  });
}
