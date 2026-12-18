import { config as loadDotenv } from "dotenv";
import { ConfigError, loadGitHubConfig } from "./config.js";
import { createApp, installationOctokit } from "./github/app.js";
import { loadRun } from "./github/runs.js";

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

async function run(): Promise<void> {
  const [target, runIdArg, attemptArg] = process.argv.slice(3);
  const [owner, repo] = (target ?? "").split("/");
  const runId = Number(runIdArg);
  if (!owner || !repo || !Number.isInteger(runId)) {
    throw new UsageError("Usage: pd run <owner/repo> <runId> [attempt]");
  }
  const attempt = attemptArg === undefined ? undefined : Number(attemptArg);
  const octokit = await installationOctokit();
  const bundle = await loadRun(octokit, owner, repo, runId, attempt);

  console.log(`Run ${bundle.runId} attempt ${bundle.attempt}: ${bundle.workflowName} on ${bundle.headBranch} @ ${bundle.headSha.slice(0, 7)}`);
  console.log(`Failed jobs: ${bundle.failedJobs.length}`);
  for (const job of bundle.failedJobs) {
    console.log(`\n== ${job.name} (job ${job.id})`);
    console.log(`Failed steps: ${job.failedSteps.join(", ") || "(none)"}`);
    console.log(`Log: ${job.log.length} chars, ${job.log.split("\n").length} lines. Last 15 lines:`);
    console.log(job.log.trimEnd().split("\n").slice(-15).join("\n"));
  }
}

const commands: Record<string, () => Promise<void>> = { whoami, run };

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
