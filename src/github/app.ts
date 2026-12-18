import { readFileSync } from "node:fs";
import { App } from "@octokit/app";
import { loadGitHubConfig, type GitHubConfig } from "../config.js";

export function createApp(config: GitHubConfig = loadGitHubConfig()): App {
  return new App({
    appId: config.GITHUB_APP_ID,
    privateKey: readFileSync(config.GITHUB_APP_PRIVATE_KEY_PATH, "utf8"),
  });
}

export async function installationOctokit(config: GitHubConfig = loadGitHubConfig()) {
  return createApp(config).getInstallationOctokit(config.GITHUB_INSTALLATION_ID);
}

export type GitHubClient = Awaited<ReturnType<typeof installationOctokit>>;
