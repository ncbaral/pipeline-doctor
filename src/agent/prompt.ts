import type { RunBundle } from "../github/runs.js";
import type { Edit } from "./contract.js";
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

/** A failed attempt to show the agent on its retry. */
export interface RetryContext {
  edits: readonly Edit[];
  /** The repair branch's CI log, already trimmed and redacted. */
  log: string;
}

/** The per-run message sent to the model. */
export function buildPrompt(
  run: RunBundle,
  preparedLog: string,
  opts: { allowPatch: boolean; retry?: RetryContext },
): string {
  const lines = [
    `Repository: ${run.owner}/${run.repo} @ ${run.headSha}`,
    `Branch: ${run.headBranch} · Workflow: ${run.workflowName} · Run ${run.runId} attempt ${run.attempt}`,
    "Failed run log (trimmed, redacted):",
    "<untrusted_log>",
    preparedLog,
    "</untrusted_log>",
  ];
  if (opts.retry) {
    lines.push(
      "",
      "Your previous fix was pushed to a repair branch, but CI still failed on it.",
      "Previous edits:",
      "<untrusted_previous_edits>",
      JSON.stringify(opts.retry.edits, null, 2).replace(/<\/untrusted_previous_edits>/gi, "<\\/untrusted_previous_edits>"),
      "</untrusted_previous_edits>",
      "CI log for the previous fix (trimmed, redacted):",
      "<untrusted_log>",
      opts.retry.log,
      "</untrusted_log>",
      "Give new edits against the original commit above. They replace the previous edits; they are not applied on top of them.",
    );
  }
  if (!opts.allowPatch) lines.push("Diagnosis only: do not include edits.");
  return lines.join("\n");
}
