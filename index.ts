import { completeSimple } from "@oh-my-pi/pi-ai";
import { lookup as lookupSetting } from "@oh-my-pi/pi-coding-agent/config/registry";
import { createAutoApproveExtension } from "./src/extension.ts";

export { createAutoApproveExtension } from "./src/extension.ts";
export { DEFAULT_CONFIG, loadConfig, type AutoApproveConfig } from "./src/config.ts";
export {
  APPROVAL_SYSTEM_PROMPT,
  buildToolApprovalPrompt,
  parseApprovalDecision,
  resolveApprovalTarget,
  reviewToolApproval,
  splitModelEffortSpec,
  summarizeRecentBranch,
} from "./src/reviewer.ts";

const ompAutoApprove = createAutoApproveExtension({
  completeSimple,
  lookupSetting,
});

export default ompAutoApprove;
