import { config as loadDotenv } from "dotenv";
import { ConfigError, loadDatabaseConfig, loadGitHubConfig, loadModelConfig } from "./config.js";
import { createApp, installationOctokit } from "./github/app.js";
import { buildPrompt, prepareLog } from "./agent/prompt.js";
import { loadRun } from "./github/runs.js";
import { migrate } from "./db/migrate.js";
import { connect, createRepo, MAX_FIX_ATTEMPTS, STALE_RUNNING_MINUTES } from "./db/repo.js";
import { createDoctor } from "./agent/doctor.js";
import { createInvestigateWorkflow } from "./workflow/investigate.js";

loadDotenv({ quiet: true });

class UsageError extends Error {}

async function whoami(): Promise<void> {
  const config = loadGitHubConfig();
  const app = createApp(config);
  const { data: info } = await app.octokit.request("GET /app");
  console.log(`App: ${info?.name} (id ${info?.id})`);
  console.log("Permissions:");
  for (const [name, level] of Object.entries(info?.permissions ?? {})) {
    console.log(`  ${name}: ${level}`);
  }
  console.log(`Events: ${info?.events?.join(", ") || "(none)"}`);

  const octokit = await app.getInstallationOctokit(config.GITHUB_INSTALLATION_ID);
  const { data } = await octokit.request("GET /installation/repositories", { per_page: 100 });
  console.log(`Installed on ${data.total_count} repo(s):`);
  for (const repo of data.repositories) console.log(`  ${repo.full_name}`);
  if (!data.repositories.some((r) => r.full_name === config.PD_TARGET_REPO)) {
    console.warn(`Warning: PD_TARGET_REPO ${config.PD_TARGET_REPO} is not in the installation.`);
  }
}

function runArgs(usage: string): { owner: string; repo: string; runId: number; attempt?: number } {
  const [target, runIdArg, attemptArg] = process.argv.slice(3);
  const [owner, repo] = (target ?? "").split("/");
  const runId = Number(runIdArg);
  const attempt = attemptArg === undefined ? undefined : Number(attemptArg);
  if (!owner || !repo || !Number.isInteger(runId) || (attempt !== undefined && !Number.isInteger(attempt))) {
    throw new UsageError(`Usage: pd ${usage} <owner/repo> <runId> [attempt]`);
  }
  return { owner, repo, runId, attempt };
}

async function run(): Promise<void> {
  const { owner, repo, runId, attempt } = runArgs("run");
  const bundle = await loadRun(await installationOctokit(), owner, repo, runId, attempt);

  console.log(`Run ${bundle.runId} attempt ${bundle.attempt}: ${bundle.workflowName} on ${bundle.headBranch} @ ${bundle.headSha.slice(0, 7)}`);
  console.log(`Failed jobs: ${bundle.failedJobs.length}`);
  for (const job of bundle.failedJobs) {
    console.log(`  ${job.name}: ${job.failedSteps.join(", ") || "(no failed step)"}, log ${job.log.length} chars`);
  }
}

async function load(): Promise<void> {
  const { owner, repo, runId, attempt } = runArgs("load");
  const bundle = await loadRun(await installationOctokit(), owner, repo, runId, attempt);
  const prompt = buildPrompt(bundle, prepareLog(bundle), { allowPatch: false });
  console.log(prompt);
  console.error(`\n[${prompt.length} chars, about ${Math.ceil(prompt.length / 4)} tokens]`);
}

async function withDb<T>(fn: (sql: ReturnType<typeof connect>) => Promise<T>): Promise<T> {
  const sql = connect(loadDatabaseConfig().DATABASE_URL);
  try {
    return await fn(sql);
  } catch (error) {
    if ((error as { code?: string }).code === "42P01") {
      throw new UsageError("Database tables are missing. Run `npm run pd migrate` first.");
    }
    throw error;
  } finally {
    await sql.close();
  }
}

async function migrateCommand(): Promise<void> {
  const applied = await withDb((sql) => migrate(sql));
  console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Database is up to date.");
}

async function investigate(): Promise<void> {
  const { owner, repo, runId, attempt } = runArgs("investigate");
  const modelConfig = loadModelConfig();
  if (modelConfig.PD_PHASE !== "diagnose-only") {
    throw new UsageError("Only PD_PHASE=diagnose-only is built so far (repairs come in Phase 5).");
  }
  const octokit = await installationOctokit();
  const bundle = await loadRun(octokit, owner, repo, runId, attempt);

  await withDb(async (sql) => {
    const db = createRepo(sql);
    const inv = await db.createInvestigation({
      repo: `${owner}/${repo}`,
      runId,
      attempt: bundle.attempt,
      headSha: bundle.headSha,
      source: "manual",
    });
    let label = inv.created ? "created" : "resuming queued";
    if (inv.status === "running") {
      const reclaimed = await db.reclaimStale(inv.id);
      if (!reclaimed) {
        console.log(`exists: ${inv.id} (running for less than ${STALE_RUNNING_MINUTES} minutes; another run may be active)`);
        return;
      }
      if (reclaimed === "failed") {
        console.log(`exists: ${inv.id} (failed: the interrupted run used the last of ${MAX_FIX_ATTEMPTS} attempts)`);
        return;
      }
      label = "recovered interrupted run";
    } else if (inv.status !== "queued") {
      console.log(`exists: ${inv.id} (${inv.status})`);
      return;
    }
    console.error(`${label}: ${inv.id}, diagnosing with ${modelConfig.PD_MODEL}...`);

    const doctor = createDoctor(modelConfig, { onProgress: (line) => console.error(`  ${line}`) });
    const workflow = createInvestigateWorkflow({ repo: db, octokit, doctor, config: modelConfig });
    const run = await workflow.createRun();
    const result = await run.start({
      inputData: { investigationId: inv.id, owner, repo, runId, attempt: bundle.attempt },
    });

    if (result.status !== "success") {
      throw new Error(`Workflow ${result.status}: ${"error" in result ? String(result.error) : ""}`);
    }

    const { status, costUsd, reason } = result.result;
    const saved = await db.getInvestigation(inv.id);
    console.log(`${status}: ${saved?.classification ?? "-"} / ${saved?.decision ?? "-"} / ${saved?.confidence ?? "-"}`);
    if (reason) console.log(`reason: ${reason}`);
    console.log(`cost: USD ${costUsd.toFixed(4)}`);
    const { rows } = await sql.query<{ contract: unknown }>(
      "SELECT contract FROM attempts WHERE investigation_id = $1 ORDER BY n DESC LIMIT 1",
      [inv.id],
    );
    if (rows[0]?.contract) console.log(JSON.stringify(rows[0].contract, null, 2));
  });
}

const commands: Record<string, () => Promise<void>> = { whoami, run, load, migrate: migrateCommand, investigate };

async function main(): Promise<void> {
  const name = process.argv[2] ?? "";
  const command = commands[name];
  if (!command) {
    console.error(`Usage: pd <${Object.keys(commands).join(" | ")}>`);
    process.exit(2);
  }
  await command();
}

main().catch((error: unknown) => {
  console.error(error instanceof ConfigError || error instanceof UsageError ? error.message : error);
  process.exit(1);
});
