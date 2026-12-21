import { completeSimple } from "@oh-my-pi/pi-ai";
import { lookup as lookupSetting } from "@oh-my-pi/pi-coding-agent/config/registry";
import { createAutoApproveExtension } from "./src/extension.ts";

export { createAutoApproveExtension } from "./src/extension.ts";
export { DEFAULT_CONFIG, loadConfig, type AutoApproveConfig } from "./src/config.ts";
export {
  APPROVAL_SYSTEM_PROMPT,
  buildApprovalSystemPrompt,
  buildOperatorOutcomePrompt,
  buildToolApprovalPrompt,
  compactReviewerHistory,
  learnFromOperatorOutcome,
  makeAssistantMessage,
  parseApprovalDecision,
  parseApprovalDecisionDetailed,
  parseOutcomeLearningResponse,
  resolveApprovalTarget,
  reviewToolApproval,
  splitModelEffortSpec,
  summarizeRecentBranch,
} from "./src/reviewer.ts";
export {
  OWNER_RULES_FILENAME,
  appendWorkspaceRule,
  extractRuleLines,
  getGlobalRulesPath,
  getWorkspaceRulesPath,
  loadOwnerRules,
  normalizeRuleText,
  type AppendRuleResult,
  type LoadedOwnerRules,
} from "./src/rules.ts";

const ompAutoApprove = createAutoApproveExtension({
  completeSimple,
  lookupSetting,
});

export default ompAutoApprove;
