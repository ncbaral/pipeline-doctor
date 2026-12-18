import { config as loadDotenv } from "dotenv";
import { ConfigError, loadGitHubConfig } from "./config.js";
import { createApp } from "./github/app.js";

loadDotenv({ quiet: true });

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

const commands: Record<string, () => Promise<void>> = { whoami };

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
  console.error(error instanceof ConfigError ? error.message : error);
  process.exit(1);
});
