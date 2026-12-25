import pg from "pg";
import type { RepairContract } from "../agent/contract.js";

/** The small part of a Postgres client the repo needs. pg's Pool and PGlite both fit it. */
export interface Sql {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
  /** Runs one or more statements with no parameters (used for migrations). */
  exec(text: string): Promise<unknown>;
}

export const MAX_FIX_ATTEMPTS = 2;
/** A run that stays `running` longer than this was interrupted (the run limit is 5 minutes). */
export const STALE_RUNNING_MINUTES = 10;

export type Source = "webhook" | "reconcile" | "manual" | "eval";
export type FinalStatus = "dont_fix" | "diagnosed" | "pr_opened" | "fix_not_validated" | "failed" | "cost_capped";

export interface Investigation {
  id: string;
  repo: string;
  run_id: string;
  run_attempt: number;
  head_sha: string;
  source: Source;
  status: string;
  classification: string | null;
  decision: string | null;
  confidence: string | null;
  repair_branch: string | null;
  pr_url: string | null;
  fix_attempts: number;
  cost_usd: string;
  model: string | null;
  prompt_version: string | null;
}

export interface NewInvestigation {
  repo: string;
  runId: number;
  attempt: number;
  headSha: string;
  source: Source;
}

export interface AttemptResult {
  contract: RepairContract;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  model: string;
  promptVersion: string;
}

export interface AwaitingCi {
  id: string;
  repo: string;
  run_id: string;
  run_attempt: number;
  head_sha: string;
  repair_branch: string | null;
  fix_attempts: number;
  updated_at: Date;
  model: string | null;
  prompt_version: string | null;
  cost_usd: string;
  repair_sha: string | null;
  ci_run_id: string | number | null;
  ci_conclusion: string | null;
  contract: RepairContract | null;
}

export interface AttemptRow {
  n: number;
  repair_sha: string | null;
  ci_conclusion: string | null;
}

export class AttemptLimitError extends Error {
  constructor(investigationId: string) {
    super(`Investigation ${investigationId} has used all ${MAX_FIX_ATTEMPTS} fix attempts`);
    this.name = "AttemptLimitError";
  }
}

export function createRepo(sql: Sql) {
  async function getInvestigation(id: string): Promise<Investigation | null> {
    const { rows } = await sql.query<Investigation>("SELECT * FROM investigations WHERE id = $1", [id]);
    return rows[0] ?? null;
  }

  return {
    getInvestigation,

    /** Inserts the investigation, or returns the existing one for the same run attempt. */
    async createInvestigation(inv: NewInvestigation): Promise<{ id: string; status: string; created: boolean }> {
      const inserted = await sql.query<{ id: string; status: string }>(
        `INSERT INTO investigations (repo, run_id, run_attempt, head_sha, source)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (repo, run_id, run_attempt) DO NOTHING
         RETURNING id, status`,
        [inv.repo, inv.runId, inv.attempt, inv.headSha, inv.source],
      );
      const row = inserted.rows[0];
      if (row) return { ...row, created: true };

      const existing = await sql.query<{ id: string; status: string }>(
        "SELECT id, status FROM investigations WHERE repo = $1 AND run_id = $2 AND run_attempt = $3",
        [inv.repo, inv.runId, inv.attempt],
      );
      const found = existing.rows[0];
      if (!found) throw new Error(`Investigation for ${inv.repo} run ${inv.runId} vanished during dedupe`);
      return { ...found, created: false };
    },

    /** Takes the next fix attempt in one statement, so the limit holds across restarts. */
    async startFixAttempt(id: string): Promise<number> {
      const { rows } = await sql.query<{ fix_attempts: number }>(
        `UPDATE investigations SET fix_attempts = fix_attempts + 1, status = 'running', updated_at = now()
         WHERE id = $1 AND fix_attempts < $2
         RETURNING fix_attempts`,
        [id, MAX_FIX_ATTEMPTS],
      );
      const row = rows[0];
      if (!row) throw new AttemptLimitError(id);
      return row.fix_attempts;
    },

    /** Records the agent's contract and cost for attempt n. */
    async saveContract(id: string, n: number, result: AttemptResult): Promise<void> {
      const { contract } = result;
      await sql.query(
        `INSERT INTO attempts (investigation_id, n, contract, cost_usd, input_tokens, output_tokens)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [id, n, JSON.stringify(contract), result.costUsd, result.inputTokens, result.outputTokens],
      );
      await sql.query(
        `UPDATE investigations
         SET classification = $2, decision = $3, confidence = $4, cost_usd = cost_usd + $5,
             model = $6, prompt_version = $7, updated_at = now()
         WHERE id = $1`,
        [id, contract.classification, contract.decision, contract.confidence, result.costUsd, result.model, result.promptVersion],
      );
    },

    /**
     * Records why attempt n failed, with what it cost, and ends the investigation as
     * failed (or cost_capped when the cost cap stopped it).
     */
    async failAttempt(
      id: string,
      n: number,
      error: string,
      opts: { costUsd?: number; inputTokens?: number; outputTokens?: number; costCapped?: boolean } = {},
    ): Promise<{ investigationId: string; status: "failed" | "cost_capped" }> {
      const status = opts.costCapped ? "cost_capped" : "failed";
      const costUsd = opts.costUsd ?? 0;
      await sql.query(
        `INSERT INTO attempts (investigation_id, n, error, cost_usd, input_tokens, output_tokens)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (investigation_id, n) DO UPDATE SET error = EXCLUDED.error`,
        [id, n, error, costUsd, opts.inputTokens ?? null, opts.outputTokens ?? null],
      );
      await sql.query(
        "UPDATE investigations SET status = $2, cost_usd = cost_usd + $3, updated_at = now() WHERE id = $1",
        [id, status, costUsd],
      );
      return { investigationId: id, status };
    },

    /**
     * Recovers an investigation left `running` by an interrupted run: records the lost attempt
     * and puts it back in the queue, or marks it failed when both attempts are used. The lost
     * attempt still counts, so the limit holds. Returns the new status, or null when not stale.
     */
    async reclaimStale(id: string, minutes = STALE_RUNNING_MINUTES): Promise<"queued" | "failed" | null> {
      const { rows } = await sql.query<{ fix_attempts: number; status: "queued" | "failed" }>(
        `UPDATE investigations
         SET status = CASE WHEN fix_attempts >= $3 THEN 'failed' ELSE 'queued' END, updated_at = now()
         WHERE id = $1 AND status = 'running' AND updated_at < now() - make_interval(mins => $2::int)
         RETURNING fix_attempts, status`,
        [id, minutes, MAX_FIX_ATTEMPTS],
      );
      const row = rows[0];
      if (!row) return null;
      if (row.fix_attempts > 0) {
        await sql.query(
          `INSERT INTO attempts (investigation_id, n, error) VALUES ($1, $2, 'interrupted: still running after ' || $3 || ' minutes')
           ON CONFLICT (investigation_id, n) DO NOTHING`,
          [id, row.fix_attempts, minutes],
        );
      }
      return row.status;
    },

    /** The most recent attempt for an investigation, with its contract if one was saved. */
    async getLatestAttempt(id: string): Promise<{ n: number; contract: RepairContract | null; error: string | null } | null> {
      const { rows } = await sql.query<{ n: number; contract: RepairContract | null; error: string | null }>(
        "SELECT n, contract, error FROM attempts WHERE investigation_id = $1 ORDER BY n DESC LIMIT 1",
        [id],
      );
      return rows[0] ?? null;
    },

    /** Every attempt for an investigation, oldest first, with its repair commit and CI result. */
    async listAttempts(id: string): Promise<AttemptRow[]> {
      const { rows } = await sql.query<AttemptRow>(
        "SELECT n, repair_sha, ci_conclusion FROM attempts WHERE investigation_id = $1 ORDER BY n",
        [id],
      );
      return rows;
    },

    /** The investigation for one run attempt under a repo key, if there is one. */
    async findInvestigation(repo: string, runId: number, attempt: number): Promise<Investigation | null> {
      const { rows } = await sql.query<Investigation>(
        "SELECT * FROM investigations WHERE repo = $1 AND run_id = $2 AND run_attempt = $3",
        [repo, runId, attempt],
      );
      return rows[0] ?? null;
    },

    async saveEvalRun(run: {
      id: string;
      model: string;
      promptVersion: string;
      gitSha: string;
      scores: unknown;
      acceptance: unknown;
    }): Promise<void> {
      await sql.query(
        `INSERT INTO eval_runs (id, model, prompt_version, git_sha, scores, acceptance)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [run.id, run.model, run.promptVersion, run.gitSha, JSON.stringify(run.scores), JSON.stringify(run.acceptance)],
      );
    },

    /** The policy or apply refused attempt n's patch: record why and end as failed. */
    async rejectPatch(id: string, n: number, reason: string): Promise<{ investigationId: string; status: "failed" }> {
      await sql.query("UPDATE attempts SET patch_rejected_reason = $3, error = $3 WHERE investigation_id = $1 AND n = $2", [
        id,
        n,
        reason,
      ]);
      await sql.query("UPDATE investigations SET status = 'failed', updated_at = now() WHERE id = $1", [id]);
      return { investigationId: id, status: "failed" };
    },

    /** Attempt n's repair commit is on its branch; CI decides what happens next. */
    async markAwaitingCi(
      id: string,
      n: number,
      push: { branch: string; sha: string },
    ): Promise<{ investigationId: string; status: "awaiting_ci" }> {
      await sql.query("UPDATE attempts SET repair_sha = $3 WHERE investigation_id = $1 AND n = $2", [id, n, push.sha]);
      await sql.query(
        "UPDATE investigations SET status = 'awaiting_ci', repair_branch = $2, updated_at = now() WHERE id = $1",
        [id, push.branch],
      );
      return { investigationId: id, status: "awaiting_ci" };
    },

    /** Investigations waiting on CI, with the attempt whose commit CI is testing. */
    async listAwaitingCi(): Promise<AwaitingCi[]> {
      const { rows } = await sql.query<AwaitingCi>(
        `SELECT i.id, i.repo, i.run_id, i.run_attempt, i.head_sha, i.repair_branch, i.fix_attempts, i.updated_at,
                i.model, i.prompt_version, i.cost_usd, a.repair_sha, a.ci_run_id, a.ci_conclusion, a.contract
         FROM investigations i
         JOIN attempts a ON a.investigation_id = i.id AND a.n = i.fix_attempts
         WHERE i.status = 'awaiting_ci'
         ORDER BY i.updated_at`,
      );
      return rows;
    },

    /** Records the CI result for attempt n's repair commit. A validation result, never a new investigation. */
    async recordCi(id: string, n: number, ci: { runId: number | null; conclusion: string; error?: string }): Promise<void> {
      await sql.query(
        `UPDATE attempts SET ci_run_id = $3, ci_conclusion = $4, error = COALESCE($5, error)
         WHERE investigation_id = $1 AND n = $2`,
        [id, n, ci.runId, ci.conclusion, ci.error ?? null],
      );
    },

    /** CI passed and the PR is open: the investigation is done. */
    async markPrOpened(id: string, url: string): Promise<{ investigationId: string; status: "pr_opened" }> {
      await sql.query("UPDATE investigations SET status = 'pr_opened', pr_url = $2, updated_at = now() WHERE id = $1", [
        id,
        url,
      ]);
      return { investigationId: id, status: "pr_opened" };
    },

    async finish<S extends FinalStatus>(id: string, status: S): Promise<{ investigationId: string; status: S }> {
      await sql.query("UPDATE investigations SET status = $2, updated_at = now() WHERE id = $1", [id, status]);
      return { investigationId: id, status };
    },
  };
}

export type Repo = ReturnType<typeof createRepo>;

/** Connects to Postgres (Neon) with pg. Call close() when done. */
export function connect(databaseUrl: string): Sql & { close(): Promise<void> } {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  return {
    query: async <T>(text: string, params?: unknown[]) => {
      const result = await pool.query(text, params);
      return { rows: result.rows as T[] };
    },
    exec: (text: string) => pool.query(text),
    close: () => pool.end(),
  };
}
