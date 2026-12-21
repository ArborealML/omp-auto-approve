import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getAgentDir } from "./config.ts";
import { sanitizeText } from "./sanitize.ts";

export const OWNER_RULES_FILENAME = "owner-rules.md";

const DEFAULT_RULES_HEADER = [
  "# Owner Rules",
  "",
  "Shared workspace rules for OMP tool-approval and operator-proxy extensions.",
  "",
].join("\n");

export interface LoadedOwnerRules {
  readonly globalPath: string;
  readonly workspacePath: string;
  readonly globalContent: string;
  readonly workspaceContent: string;
  readonly globalRules: readonly string[];
  readonly workspaceRules: readonly string[];
  readonly promptBlock: string;
}

export interface AppendRuleResult {
  readonly added: boolean;
  readonly duplicate: boolean;
  readonly path: string;
  readonly rule: string;
}

export function getGlobalRulesPath(): string {
  return join(getAgentDir(), OWNER_RULES_FILENAME);
}

export function getWorkspaceRulesPath(cwd: string): string {
  return join(resolve(cwd), ".omp", OWNER_RULES_FILENAME);
}

/**
 * Normalize a single rule into a sanitized, single-line bullet body.
 */
export function normalizeRuleText(raw: string): string {
  const collapsed = sanitizeText(raw)
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:[-*+]\s+|\d+[.)]\s+)/, "")
    .trim();
  if (!collapsed) return "";
  return collapsed.length > 240 ? `${collapsed.slice(0, 239).trimEnd()}…` : collapsed;
}

function ruleDedupeKey(rule: string): string {
  return normalizeRuleText(rule)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Extract non-heading rule lines from a Markdown owner-rules ledger.
 */
export function extractRuleLines(markdown: string): string[] {
  if (!markdown.trim()) return [];
  const rules: string[] = [];
  for (const rawLine of markdown.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("#")) continue;
    if (trimmed === "[...earlier rules truncated]") continue;
    if (/^shared workspace rules for omp/i.test(trimmed)) continue;
    if (/^<!--.*-->$/.test(trimmed)) continue;
    const normalized = normalizeRuleText(trimmed);
    if (normalized) rules.push(normalized);
  }
  return rules;
}

function readBoundedRulesFile(filePath: string, maxChars: number): string {
  if (!filePath || !existsSync(filePath)) return "";
  try {
    const raw = readFileSync(filePath, "utf8");
    const sanitized = sanitizeText(raw).trim();
    if (!sanitized) return "";
    if (sanitized.length <= maxChars) return sanitized;
    // Keep the tail (most recently appended rules) cleanly at a line boundary.
    const tail = sanitized.slice(sanitized.length - maxChars);
    const firstNewline = tail.indexOf("\n");
    const clipped = firstNewline >= 0 && firstNewline < 160 ? tail.slice(firstNewline + 1).trim() : tail.trim();
    return `[...earlier rules truncated]\n${clipped}`;
  } catch {
    return "";
  }
}

/**
 * Load bounded, secret-sanitized global (`~/.omp/agent/owner-rules.md`) and
 * workspace (`<workspace>/.omp/owner-rules.md`) rules ledgers.
 */
export function loadOwnerRules(params: {
  readonly cwd: string;
  readonly globalRulesPath?: string;
  readonly maxChars?: number;
}): LoadedOwnerRules {
  const maxChars = params.maxChars ?? 8_000;
  const globalPath = params.globalRulesPath ?? getGlobalRulesPath();
  const workspacePath = getWorkspaceRulesPath(params.cwd);

  const perFileBudget = Math.max(250, Math.floor(maxChars / 2));
  const globalContent = readBoundedRulesFile(globalPath, perFileBudget);
  const workspaceContent = readBoundedRulesFile(workspacePath, maxChars - Math.min(globalContent.length, perFileBudget));

  const globalRules = extractRuleLines(globalContent);
  const workspaceRules = extractRuleLines(workspaceContent);

  const sections: string[] = [];
  if (globalContent && globalRules.length > 0) {
    sections.push(`Global owner rules:\n${globalContent}`);
  }
  if (workspaceContent && workspaceRules.length > 0) {
    sections.push(`Workspace owner rules:\n${workspaceContent}`);
  }

  const promptBlock =
    sections.length > 0
      ? [
          "Persistent Owner Rules (shared across sessions; honor these preferences unless safety checks or explicit user instructions forbid them):",
          "",
          ...sections,
        ].join("\n")
      : "";

  return {
    globalPath,
    workspacePath,
    globalContent,
    workspaceContent,
    globalRules,
    workspaceRules,
    promptBlock,
  };
}

/**
 * Append a sanitized, deduplicated rule to `<workspace>/.omp/owner-rules.md`.
 */
export function appendWorkspaceRule(
  cwd: string,
  rawRule: string,
  opts: { readonly globalRulesPath?: string } = {},
): AppendRuleResult {
  const workspacePath = getWorkspaceRulesPath(cwd);
  const rule = normalizeRuleText(rawRule);
  if (!rule) {
    return { added: false, duplicate: false, path: workspacePath, rule: "" };
  }

  const loaded = loadOwnerRules({
    cwd,
    globalRulesPath: opts.globalRulesPath,
    maxChars: 64_000,
  });
  const targetKey = ruleDedupeKey(rule);
  const existingKeys = new Set(
    [...loaded.globalRules, ...loaded.workspaceRules].map((r) => ruleDedupeKey(r)).filter(Boolean),
  );
  if (targetKey && existingKeys.has(targetKey)) {
    return { added: false, duplicate: true, path: workspacePath, rule };
  }

  mkdirSync(dirname(workspacePath), { recursive: true });
  if (!existsSync(workspacePath)) {
    writeFileSync(workspacePath, `${DEFAULT_RULES_HEADER}- ${rule}\n`, "utf8");
  } else {
    const current = readFileSync(workspacePath, "utf8");
    const prefix = current.length === 0 || current.endsWith("\n") ? "" : "\n";
    appendFileSync(workspacePath, `${prefix}- ${rule}\n`, "utf8");
  }

  return { added: true, duplicate: false, path: workspacePath, rule };
}
