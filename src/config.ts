import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface AutoApproveConfig {
  readonly enabled: boolean;
  readonly role: string;
  readonly fallbackRole: string;
  readonly model: string;
  readonly timeoutMs: number;
  readonly autoDeny: boolean;
  readonly blockedProviders: readonly string[];
  readonly alwaysEscalateTools: readonly string[];
  readonly maxContextMessages: number;
  readonly maxContextChars: number;
  readonly maxPromptChars: number;
  readonly maxHistoryTurns: number;
  readonly maxHistoryChars: number;
  readonly maxRulesChars: number;
  readonly learnRules: boolean;
  readonly notifyOnApprove: boolean;
  readonly configPath: string;
  readonly loadedFromFile: boolean;
  readonly warning?: string;
}

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  role: "approval",
  fallbackRole: "default",
  model: "",
  timeoutMs: 25_000,
  autoDeny: true,
  blockedProviders: ["agy"] as readonly string[],
  alwaysEscalateTools: [] as readonly string[],
  maxContextMessages: 8,
  maxContextChars: 6_000,
  maxPromptChars: 4_000,
  maxHistoryTurns: 24,
  maxHistoryChars: 32_000,
  maxRulesChars: 8_000,
  learnRules: true,
  notifyOnApprove: true,
});

export function getAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent");
}

export function getConfigPath(): string {
  return process.env.OMP_AUTO_APPROVE_CONFIG || join(getAgentDir(), "auto-approve.json");
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const n = Math.trunc(value);
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

function normalizeStringList(value: unknown, fallback: readonly string[]): string[] {
  if (!Array.isArray(value)) return [...fallback];
  return value
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim().toLowerCase());
}

/**
 * Load non-secret extension configuration from `~/.omp/agent/auto-approve.json` if present.
 */
export function loadConfig(configPath = getConfigPath()): AutoApproveConfig {
  let parsed: Record<string, unknown> = {};
  let loadedFromFile = false;
  let warning: string | undefined;

  if (existsSync(configPath)) {
    try {
      const raw = readFileSync(configPath, "utf8");
      const data: unknown = JSON.parse(raw);
      if (data && typeof data === "object" && !Array.isArray(data)) {
        parsed = data as Record<string, unknown>;
        loadedFromFile = true;
      } else {
        warning = `Ignoring ${configPath}: top-level value must be a JSON object.`;
      }
    } catch (err) {
      warning = `Failed to parse ${configPath}: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  return {
    enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : DEFAULT_CONFIG.enabled,
    role: typeof parsed.role === "string" ? parsed.role.trim() : DEFAULT_CONFIG.role,
    fallbackRole: typeof parsed.fallbackRole === "string" ? parsed.fallbackRole.trim() : DEFAULT_CONFIG.fallbackRole,
    model: typeof parsed.model === "string" ? parsed.model.trim() : DEFAULT_CONFIG.model,
    timeoutMs: clampInt(parsed.timeoutMs, 3_000, 120_000, DEFAULT_CONFIG.timeoutMs),
    autoDeny: typeof parsed.autoDeny === "boolean" ? parsed.autoDeny : DEFAULT_CONFIG.autoDeny,
    blockedProviders: normalizeStringList(parsed.blockedProviders, DEFAULT_CONFIG.blockedProviders),
    alwaysEscalateTools: normalizeStringList(parsed.alwaysEscalateTools, DEFAULT_CONFIG.alwaysEscalateTools),
    maxContextMessages: clampInt(parsed.maxContextMessages, 0, 40, DEFAULT_CONFIG.maxContextMessages),
    maxContextChars: clampInt(parsed.maxContextChars, 500, 32_000, DEFAULT_CONFIG.maxContextChars),
    maxPromptChars: clampInt(parsed.maxPromptChars, 500, 24_000, DEFAULT_CONFIG.maxPromptChars),
    maxHistoryTurns: clampInt(parsed.maxHistoryTurns, 4, 200, DEFAULT_CONFIG.maxHistoryTurns),
    maxHistoryChars: clampInt(parsed.maxHistoryChars, 4_000, 200_000, DEFAULT_CONFIG.maxHistoryChars),
    maxRulesChars: clampInt(parsed.maxRulesChars, 500, 32_000, DEFAULT_CONFIG.maxRulesChars),
    learnRules: typeof parsed.learnRules === "boolean" ? parsed.learnRules : DEFAULT_CONFIG.learnRules,
    notifyOnApprove:
      typeof parsed.notifyOnApprove === "boolean" ? parsed.notifyOnApprove : DEFAULT_CONFIG.notifyOnApprove,
    configPath,
    loadedFromFile,
    ...(warning ? { warning } : {}),
  };
}
