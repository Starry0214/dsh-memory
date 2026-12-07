import { importCoreModule } from "./core-loader.mjs";

const core = await importCoreModule("p25-topics.mjs");

export const {
  P25_VERSION,
  UNKNOWN_WS,
  LINE_PREFIX,
  LEGACY_LINE_NAME,
  D8_DOMAIN_NAME,
  DAY_MS,
  DEFAULT_LIFECYCLE_POLICY,
  WSKEY_SOURCE,
  SKIP_REASON,
  normalizeWorkspace,
  lineName,
  sessionTopicName,
  isSessionTopicName,
  parseSessionTopicName,
  sid8Of,
  buildCheckpointHeader,
  isCheckpointText,
  extractCheckpointMeta,
  inferWorkspaceFromText,
  decideLifecycle,
  coverageOf,
  planMigration,
} = core;
