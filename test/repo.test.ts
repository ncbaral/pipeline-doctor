import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RepairContract } from "../src/agent/contract.js";
import { migrate } from "../src/db/migrate.js";
import { AttemptLimitError, createRepo, type Repo, type Sql } from "../src/db/repo.js";

let pglite: PGlite;
let sql: Sql;
let repo: Repo;

const run = { repo: "acme/app", runId: 50300103410, attempt: 1, headSha: "d365ba5", source: "manual" } as const;

const contract: RepairContract = {
  classification: "code_bug",
  decision: "dont_fix",
  diagnosis: "The loop reads one element past the end of the array.",
  evidence: [{ kind: "log", excerpt: "TypeError: Cannot read properties of undefined" }],
  confidence: "low",
  suggested_action: "Fix the loop bound by hand.",
};

beforeEach(async () => {
  pglite = new PGlite();
  sql = pglite;
  await migrate(sql);
  repo = createRepo(sql);
});

afterEach(async () => {
  await pglite.close();
});

describe("migrate", () => {
  it("applies 001_init once and is a no-op the second time", async () => {
    const fresh = new PGlite();
    expect(await migrate(fresh)).toEqual(["001_init.sql"]);
    expect(await migrate(fresh)).toEqual([]);
    await fresh.close();
  });
});

describe("createInvestigation", () => {
  it("creates one row for the same run attempt, however many times it is called", async () => {
    const first = await repo.createInvestigation(run);
    const second = await repo.createInvestigation(run);

    expect(first.created).toBe(true);
    expect(first.status).toBe("queued");
    expect(second).toEqual({ id: first.id, status: "queued", created: false });
    const { rows } = await sql.query<{ n: number }>("SELECT count(*)::int AS n FROM investigations");
    expect(rows[0]?.n).toBe(1);
  });

  it("treats a re-run attempt of the same run as a new investigation", async () => {
    const first = await repo.createInvestigation(run);
    const retry = await repo.createInvestigation({ ...run, attempt: 2 });
    expect(retry.created).toBe(true);
    expect(retry.id).not.toBe(first.id);
  });

  it("rejects an unknown source in the database", async () => {
    await expect(repo.createInvestigation({ ...run, source: "cron" as never })).rejects.toThrow();
  });
});

describe("startFixAttempt", () => {
  it("allows two attempts and refuses the third", async () => {
    const { id } = await repo.createInvestigation(run);

    expect(await repo.startFixAttempt(id)).toBe(1);
    expect(await repo.startFixAttempt(id)).toBe(2);
    await expect(repo.startFixAttempt(id)).rejects.toBeInstanceOf(AttemptLimitError);

    const inv = await repo.getInvestigation(id);
    expect(inv?.fix_attempts).toBe(2);
    expect(inv?.status).toBe("running");
  });

  it("keeps the limit for a new repo instance on the same database (restart)", async () => {
    const { id } = await repo.createInvestigation(run);
    await repo.startFixAttempt(id);
    await repo.startFixAttempt(id);

    const afterRestart = createRepo(sql);
    await expect(afterRestart.startFixAttempt(id)).rejects.toBeInstanceOf(AttemptLimitError);
  });

  it("refuses an unknown investigation", async () => {
    await expect(repo.startFixAttempt("00000000-0000-0000-0000-000000000000")).rejects.toBeInstanceOf(
      AttemptLimitError,
    );
  });
});

describe("saveContract, failAttempt and finish", () => {
  it("saves the contract and cost on the attempt and the investigation", async () => {
    const { id } = await repo.createInvestigation(run);
    const n = await repo.startFixAttempt(id);
    await repo.saveContract(id, n, {
      contract,
      costUsd: 0.1234,
      inputTokens: 9000,
      outputTokens: 800,
      model: "anthropic/claude-opus-5-5",
      promptVersion: "v1",
    });
    expect(await repo.finish(id, "dont_fix")).toEqual({ investigationId: id, status: "dont_fix" });

    const inv = await repo.getInvestigation(id);
    expect(inv).toMatchObject({
      status: "dont_fix",
      classification: "code_bug",
      decision: "dont_fix",
      confidence: "low",
      cost_usd: "0.1234",
      model: "anthropic/claude-opus-5-5",
      prompt_version: "v1",
    });
    const { rows } = await sql.query<{ contract: RepairContract; input_tokens: number }>(
      "SELECT contract, input_tokens FROM attempts WHERE investigation_id = $1 AND n = $2",
      [id, n],
    );
    expect(rows[0]?.contract).toEqual(contract);
    expect(rows[0]?.input_tokens).toBe(9000);
  });

  it("adds up cost across two attempts", async () => {
    const { id } = await repo.createInvestigation(run);
    const base = { contract, inputTokens: 1, outputTokens: 1, model: "m", promptVersion: "v1" };
    await repo.saveContract(id, await repo.startFixAttempt(id), { ...base, costUsd: 0.25 });
    await repo.saveContract(id, await repo.startFixAttempt(id), { ...base, costUsd: 0.5 });
    expect((await repo.getInvestigation(id))?.cost_usd).toBe("0.7500");
  });

  it("records the error and marks the investigation failed", async () => {
    const { id } = await repo.createInvestigation(run);
    const n = await repo.startFixAttempt(id);
    expect(await repo.failAttempt(id, n, "patch in diagnose-only phase")).toEqual({
      investigationId: id,
      status: "failed",
    });

    expect((await repo.getInvestigation(id))?.status).toBe("failed");
    const { rows } = await sql.query<{ error: string }>("SELECT error FROM attempts WHERE investigation_id = $1", [id]);
    expect(rows).toEqual([{ error: "patch in diagnose-only phase" }]);
  });

  it("rejects an attempt number other than 1 or 2", async () => {
    const { id } = await repo.createInvestigation(run);
    await expect(repo.failAttempt(id, 3, "x")).rejects.toThrow();
  });
});

describe("reclaimStale", () => {
  async function ageRow(id: string, minutes: number) {
    await sql.query("UPDATE investigations SET updated_at = now() - make_interval(mins => $2::int) WHERE id = $1", [id, minutes]);
  }

  it("leaves a recently started run alone", async () => {
    const { id } = await repo.createInvestigation(run);
    await repo.startFixAttempt(id);
    expect(await repo.reclaimStale(id)).toBeNull();
    expect((await repo.getInvestigation(id))?.status).toBe("running");
  });

  it("requeues a stale run, records the lost attempt and keeps it counted", async () => {
    const { id } = await repo.createInvestigation(run);
    await repo.startFixAttempt(id);
    await ageRow(id, 11);

    expect(await repo.reclaimStale(id)).toBe("queued");
    const { rows } = await sql.query<{ n: number; error: string }>("SELECT n, error FROM attempts WHERE investigation_id = $1", [id]);
    expect(rows).toEqual([{ n: 1, error: "interrupted: still running after 10 minutes" }]);

    expect(await repo.startFixAttempt(id)).toBe(2);
    await expect(repo.startFixAttempt(id)).rejects.toBeInstanceOf(AttemptLimitError);
  });

  it("marks a stale run failed when it used the last attempt", async () => {
    const { id } = await repo.createInvestigation(run);
    await repo.startFixAttempt(id);
    await repo.startFixAttempt(id);
    await ageRow(id, 11);
    expect(await repo.reclaimStale(id)).toBe("failed");
    expect((await repo.getInvestigation(id))?.status).toBe("failed");
  });

  it("ignores a row that is not running", async () => {
    const { id } = await repo.createInvestigation(run);
    await ageRow(id, 60);
    expect(await repo.reclaimStale(id)).toBeNull();
  });
});
