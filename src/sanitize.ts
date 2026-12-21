/**
 * Redact bearer tokens, API keys, and common credential patterns before
 * including text in reviewer prompts, logs, or UI notifications.
 */
export function sanitizeText(input: string): string {
  if (!input) return "";
  return input
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1[REDACTED]")
    .replace(/\b(ya29\.[A-Za-z0-9._-]{10,})\b/g, "[REDACTED_OAUTH_TOKEN]")
    .replace(/\b(AIza[0-9A-Za-z_-]{20,})\b/g, "[REDACTED_API_KEY]")
    .replace(/\b(sk-[A-Za-z0-9_-]{16,})\b/g, "[REDACTED_API_KEY]")
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{20,})\b/g, "[REDACTED_GITHUB_TOKEN]")
    .replace(/([?&](?:key|token|access_token|api_key|secret)=)[^&\s]+/gi, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|token|secret|password)\s*[:=]\s*["']?)[^\s"',;]{8,}/gi, "$1[REDACTED]");
}

export function formatError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return sanitizeText(raw);
}
