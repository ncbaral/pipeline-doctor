import { z } from "zod";

const ModelSchema = z.object({
  ANTHROPIC_API_KEY: z.string().min(1),
  PD_MODEL: z.string().min(1).default("anthropic/claude-opus-5-5"),
  PD_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("medium"),
  PD_MAX_COST_USD: z.coerce.number().positive().default(1),
  PD_PROMPT_VERSION: z.string().min(1).default("v1"),
  PD_PHASE: z.enum(["diagnose-only", "repair"]).default("diagnose-only"),
});

const GitHubSchema = z.object({
  GITHUB_APP_ID: z.coerce.number().int().positive(),
  GITHUB_APP_PRIVATE_KEY_PATH: z.string().min(1),
  GITHUB_INSTALLATION_ID: z.coerce.number().int().positive(),
  PD_TARGET_REPO: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "must be owner/repo"),
});

const DatabaseSchema = z.object({
  DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, "must be a postgres:// connection string"),
});

export type ModelConfig = z.infer<typeof ModelSchema>;
export type GitHubConfig = z.infer<typeof GitHubSchema>;
export type DatabaseConfig = z.infer<typeof DatabaseSchema>;

export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Invalid environment configuration:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

function parseEnv<S extends z.ZodType>(schema: S, env: NodeJS.ProcessEnv): z.infer<S> {
  const result = schema.safeParse(env);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((issue) => {
        const name = issue.path.join(".");
        return env[name] === undefined ? `${name} is missing (set it in .env)` : `${name}: ${issue.message}`;
      }),
    );
  }
  return result.data;
}

export function loadModelConfig(env: NodeJS.ProcessEnv = process.env): ModelConfig {
  return parseEnv(ModelSchema, env);
}

export function loadGitHubConfig(env: NodeJS.ProcessEnv = process.env): GitHubConfig {
  return parseEnv(GitHubSchema, env);
}

export function loadDatabaseConfig(env: NodeJS.ProcessEnv = process.env): DatabaseConfig {
  return parseEnv(DatabaseSchema, env);
}
