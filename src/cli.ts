import { config as loadDotenv } from "dotenv";
import { ConfigError, loadDatabaseConfig, loadGitHubConfig, loadModelConfig } from "./config.js";
import { createApp, installationOctokit } from "./github/app.js";
import { buildPrompt, prepareLog } from "./agent/prompt.js";
import { loadRun } from "./github/runs.js";
import { migrate } from "./db/migrate.js";
import { connect, createRepo } from "./db/repo.js";
import { createDoctor } from "./agent/doctor.js";
import { investigateRun } from "./workflow/run.js";
import { pollAwaitingCi } from "./jobs/poll-ci.js";
import { runEval, writeResults } from "../eval/harness.js";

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
  const octokit = await installationOctokit();

  await withDb(async (sql) => {
    const db = createRepo(sql);
    const doctor = createDoctor(modelConfig, { onProgress: (line) => console.error(`  ${line}`) });
    console.error(`diagnosing with ${modelConfig.PD_MODEL}...`);
    const outcome = await investigateRun(
      { repo: db, octokit, doctor, config: modelConfig },
      { repoKey: `${owner}/${repo}`, owner, repo, runId, attempt, source: "manual" },
      (line) => console.error(line),
    );
    if (!outcome.ran) {
      console.log(`exists: ${outcome.id} (${outcome.note})`);
      return;
    }

    const saved = await db.getInvestigation(outcome.id);
    console.log(`${outcome.status}: ${saved?.classification ?? "-"} / ${saved?.decision ?? "-"} / ${saved?.confidence ?? "-"}`);
    if (outcome.reason) console.log(`reason: ${outcome.reason}`);
    if (saved?.repair_branch) console.log(`branch: ${saved.repair_branch}`);
    console.log(`cost: USD ${outcome.costUsd.toFixed(4)}`);
    const latest = await db.getLatestAttempt(outcome.id);
    if (latest?.contract) console.log(JSON.stringify(latest.contract, null, 2));
  });
}

function requireDiagnoseOnly<C extends { PD_PHASE: string }>(config: C): C {
  if (config.PD_PHASE !== "diagnose-only") {
    throw new UsageError("pd eval only runs with PD_PHASE=diagnose-only for now.");
  }
  return config;
}

async function evalCommand(): Promise<void> {
  const args = process.argv.slice(3);
  const fresh = args.includes("--fresh");
  const casesAt = args.indexOf("--cases");
  const only = casesAt >= 0 ? (args[casesAt + 1] ?? "").split(",").filter(Boolean) : undefined;
  const usage = "Usage: npm run pd -- eval [--fresh] [--cases case-01,case-08]";
  if (casesAt >= 0 && !only?.length) throw new UsageError(usage);
  // npm swallows flags given before a bare `--`, which would silently turn a subset into a full run.
  const stray = args.filter((a, i) => a !== "--fresh" && a !== "--cases" && !(casesAt >= 0 && i === casesAt + 1));
  if (stray.length) throw new UsageError(`Unexpected argument(s): ${stray.join(" ")}. ${usage}`);

  const modelConfig = requireDiagnoseOnly(loadModelConfig());
  const { PD_TARGET_REPO } = loadGitHubConfig();
  const octokit = await installationOctokit();
  await withDb(async (sql) => {
    const report = await runEval({
      db: createRepo(sql),
      octokit,
      doctor: createDoctor(modelConfig, { onProgress: (line) => console.error(`    ${line}`) }),
      config: modelConfig,
      targetRepo: PD_TARGET_REPO,
      fresh,
      only,
      log: (line) => console.error(line),
    });
    const files = await writeResults(report);
    console.log(report.markdown);
    console.log(`\nWrote ${files.join(" and ")}`);
  });
}

const POLL_INTERVAL_MS = 30_000;

async function poll(): Promise<void> {
  const args = process.argv.slice(3);
  const watch = args.includes("--watch");
  const stray = args.filter((a) => a !== "--watch");
  if (stray.length) throw new UsageError(`Unexpected argument(s): ${stray.join(" ")}. Usage: npm run pd -- poll [--watch]`);
  const modelConfig = loadModelConfig();
  if (modelConfig.PD_PHASE !== "repair") throw new UsageError("pd poll needs PD_PHASE=repair, because a retry pushes a new repair branch.");
  const octokit = await installationOctokit();

  await withDb(async (sql) => {
    const db = createRepo(sql);
    const doctor = createDoctor(modelConfig, { onProgress: (line) => console.error(`  ${line}`) });
    for (;;) {
      const lines = await pollAwaitingCi({ repo: db, octokit, doctor, config: modelConfig });
      if (lines.length === 0) console.log("nothing is awaiting CI");
      for (const l of lines) console.log(`${l.result}: ${l.id} ${l.branch ?? "-"} · ${l.detail}`);
      const pending = lines.some((l) => l.result === "waiting" || l.result === "running" || l.result === "retried");
      if (!watch || !pending) return;
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }
  });
}

const commands: Record<string, () => Promise<void>> = {
  whoami,
  run,
  load,
  migrate: migrateCommand,
  investigate,
  eval: evalCommand,
  poll,
};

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
