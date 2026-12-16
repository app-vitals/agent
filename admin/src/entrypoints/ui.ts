// Curated public surface: ui. Add exports here only on purpose; see entrypoints.surface.unit.test.ts.
export type {
  AdminUIDeps,
  AdminUIEnv,
  AdminUIGithubAppClient,
  AdminUISlackClient,
} from "../admin-ui.ts";
export {
  createAdminUIApp,
  createAgentAccessChecks,
  createHtmlResponder,
  createUIAuthMiddleware,
  resolveBackHref,
} from "../admin-ui.ts";
export { renderInfoTip } from "../admin-ui-info-tip.ts";
export { renderAdminPage } from "../admin-ui-layout.ts";
export type {
  SourceLabel,
  SourceLabelInput,
  TemplateLayerLookup,
} from "../agent-source-label.ts";
export {
  SOURCE_LABEL_BUILT_IN,
  SOURCE_LABEL_CUSTOM,
  SOURCE_LABEL_TEMPLATE,
  sourceLabel,
} from "../agent-source-label.ts";
export type { AgentDetail, AgentOption } from "../admin-ui-pages.ts";
export {
  cronOutcomeStyle,
  cronRunOutcomeLabel,
  relativeTime,
  renderAgentDetailPage,
  renderMarkdown,
} from "../admin-ui-pages.ts";
export type { SettingsNav } from "../admin-ui-settings-layout.ts";
export {
  getSettingsNav,
  renderSettingsLayout,
} from "../admin-ui-settings-layout.ts";
export { escapeHtml, renderAdminToolbar } from "../admin-ui-styles.ts";
