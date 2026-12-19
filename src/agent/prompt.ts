import type { RunBundle } from "../github/runs.js";
import { redact } from "../logs/redact.js";
import { trimLog } from "../logs/trim.js";

const CLOSE_TAG = /<\/untrusted_log>/gi;

/** Trim and redact every failed job's log, one section per job. */
export function prepareLog(run: RunBundle): string {
  return run.failedJobs
    .map((job) => {
      const steps = job.failedSteps.join(", ") || "unknown";
      const body = redact(trimLog(job.log, job.failedSteps)).replace(CLOSE_TAG, "<\\/untrusted_log>");
      return `### Job: ${job.name} (failed step: ${steps})\n${body}`;
    })
    .join("\n\n");
}

/** The per-run message sent to the model. */
export function buildPrompt(run: RunBundle, preparedLog: string, opts: { allowPatch: boolean }): string {
  const lines = [
    `Repository: ${run.owner}/${run.repo} @ ${run.headSha}`,
    `Branch: ${run.headBranch} · Workflow: ${run.workflowName} · Run ${run.runId} attempt ${run.attempt}`,
    "Failed run log (trimmed, redacted):",
    "<untrusted_log>",
    preparedLog,
    "</untrusted_log>",
  ];
  if (!opts.allowPatch) lines.push("Diagnosis only: do not include a patch.");
  return lines.join("\n");
}
