import { z } from "zod";

const EnvSchema = z.object({
  ANTHROPIC_API_KEY: z.string().min(1),
  PD_MODEL: z.string().min(1).default("anthropic/claude-opus-5-5"),
  PD_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("medium"),
  PD_MAX_COST_USD: z.coerce.number().positive().default(1),
  PD_PROMPT_VERSION: z.string().min(1).default("v1"),
  PD_TARGET_REPO: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "must be owner/repo"),
});

export type Config = z.infer<typeof EnvSchema>;

export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Invalid environment configuration:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = EnvSchema.safeParse(env);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((issue) => {
        const name = issue.path.join(".");
        return issue.code === "invalid_type" && env[name] === undefined
          ? `${name} is missing (set it in .env)`
          : `${name}: ${issue.message}`;
      }),
    );
  }
  return result.data;
}
