import { importCoreModule } from "./core-loader.mjs";

const core = await importCoreModule("search.mjs");

export const {
  TOPICDB_SEARCH_BUDGET,
  TOPICDB_SEARCH_BUDGET_BRIEF,
  TOPICDB_REGISTRY_MAX_CHARS,
  topicDbRawTokens,
  topicDbTokens,
  mergeSemanticRrf,
  topicDbTriggers,
  topicDbAllTriggers,
  topicDbGenericTriggers,
  topicDbGenericTag,
  topicDbLevelMap,
  topicDbHierarchy,
  noteUnrefinedCount,
  noteUnrefinedStats,
  markTopicHits,
  topicDbSearchTopics,
  topicDbRenderSearch,
  topicDbRegistrySlice,
  latestCheckpointSlice,
} = core;
