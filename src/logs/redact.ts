const PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]"],
  [/gh[pousr]_[A-Za-z0-9]{36,}/g, "[REDACTED_GITHUB_TOKEN]"],
  [/github_pat_[A-Za-z0-9_]{60,}/g, "[REDACTED_GITHUB_PAT]"],
  [/sk-ant-[A-Za-z0-9_-]{20,}/g, "[REDACTED_ANTHROPIC_KEY]"],
  [/(?:AKIA|ASIA)[0-9A-Z]{16}/g, "[REDACTED_AWS_KEY]"],
  [/(authorization:\s*(?:bearer|token|basic)\s+)\S+/gi, "$1[REDACTED]"],
  [/((?:password|passwd|secret|token|api[_-]?key)[ \t]*[=:][ \t]*)(?!\*\*\*)[^\s]+/gi, "$1[REDACTED]"],
];

/** Replace secret-looking values. Run on everything sent to the model. */
export function redact(text: string): string {
  return PATTERNS.reduce((acc, [re, sub]) => acc.replace(re, sub), text);
}
