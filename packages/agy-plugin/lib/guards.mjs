import { importCoreModule } from "./core-loader.mjs";

const core = await importCoreModule("guards.mjs");

export const {
  NOTE_TOPIC_PREFIX_RE,
  NOTE_POINTER_RE,
  INDEX_TOPIC_NAME_RE,
  PROJECT_CHAR_HARD,
  DETAIL_TOPIC_CHAR_LIMIT,
  INDEX_TOPIC_CHAR_LIMIT,
  DAILY_MEMORY_DOMAIN_NAME,
  DAILY_MEMORY_CP_LINE,
  DAILY_MEMORY_CP_LINE_PREFIX,
  DAILY_MEMORY_DATE_RE,
  TOPIC_STATE_LABEL,
  isNoteTopicName,
  isNotePointerText,
  isDailyMemoryTopicName,
  isRenameProtectedTopicName,
  isDailyMemoryTopic,
  p25SessionTopicWriteGuard,
  stripSrcTag,
  tierLimitForTopic,
  normalizeMemoryRel,
  exportViewReadBlock,
  memoryWriteFileBlock,
} = core;
