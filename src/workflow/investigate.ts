import { createStep, createWorkflow } from "@mastra/core/workflows";
import { z } from "zod";
import { contractViolation, Edit } from "../agent/contract.js";
import type { Doctor } from "../agent/doctor.js";
import { buildPrompt, prepareLog, type RetryContext } from "../agent/prompt.js";
import type { ModelConfig } from "../config.js";
import type { Repo } from "../db/repo.js";
import type { GitHubClient } from "../github/app.js";
import { loadRun } from "../github/runs.js";
import { pushRepair, type RepairResult } from "./repair.js";

export interface InvestigateDeps {
  repo: Repo;
  octokit: GitHubClient;
  doctor: Doctor;
  config: Pick<ModelConfig, "PD_PHASE" | "PD_PROMPT_VERSION">;
}

export const InvestigateInput = z.object({
  investigationId: z.string(),
  owner: z.string(),
  repo: z.string(),
  runId: z.number().int(),
  attempt: z.number().int().positive(),
  /** Set by the CI poller: the repair branch's failed CI run and the edits it tested. */
  retry: z.object({ ciRunId: z.number().int(), previousEdits: z.array(Edit) }).optional(),
});

const Prepared = InvestigateInput.extend({ sha: z.string(), prompt: z.string() });

export const InvestigateOutput = z.object({
  investigationId: z.string(),
  status: z.string(),
  costUsd: z.number(),
  reason: z.string().optional(),
});

/**
 * load → trim/redact → diagnose → check → save, then in the repair phase
 * policy → apply → push. All durable state lives in our own tables.
 */
export function createInvestigateWorkflow(deps: InvestigateDeps) {
  const allowPatch = deps.config.PD_PHASE !== "diagnose-only";

  const prepare = createStep({
    id: "prepare",
    inputSchema: InvestigateInput,
    outputSchema: Prepared,
    execute: async ({ inputData }) => {
      const run = await loadRun(deps.octokit, inputData.owner, inputData.repo, inputData.runId, inputData.attempt);
      let retry: RetryContext | undefined;
      if (inputData.retry) {
        const ci = await loadRun(deps.octokit, inputData.owner, inputData.repo, inputData.retry.ciRunId);
        retry = { edits: inputData.retry.previousEdits, log: prepareLog(ci) };
      }
      const prompt = buildPrompt(run, prepareLog(run), { allowPatch, retry });
      return { ...inputData, sha: run.headSha, prompt };
    },
  });

  const diagnose = createStep({
    id: "diagnose",
    inputSchema: Prepared,
    outputSchema: InvestigateOutput,
    execute: async ({ inputData: i }) => {
      const { repo, doctor } = deps;
      const n = await repo.startFixAttempt(i.investigationId);
      const out = await doctor.diagnose({ owner: i.owner, repo: i.repo, sha: i.sha, octokit: deps.octokit }, i.prompt);

      if (!out.ok) {
        const failed = await repo.failAttempt(i.investigationId, n, out.error, {
          costUsd: out.costUsd,
          ...out.usage,
          costCapped: out.costCapped,
        });
        return { ...failed, costUsd: out.costUsd, reason: out.error };
      }

      await repo.saveContract(i.investigationId, n, {
        contract: out.contract,
        costUsd: out.costUsd,
        ...out.usage,
        model: out.model,
        promptVersion: deps.config.PD_PROMPT_VERSION,
      });
      const violation = contractViolation(out.contract, { allowPatch });
      if (violation) {
        const failed = await repo.failAttempt(i.investigationId, n, violation);
        return { ...failed, costUsd: out.costUsd, reason: violation };
      }
      if (out.contract.decision === "dont_fix") {
        return { ...(await repo.finish(i.investigationId, "dont_fix")), costUsd: out.costUsd };
      }
      if (!allowPatch) {
        return { ...(await repo.finish(i.investigationId, "diagnosed")), costUsd: out.costUsd };
      }
      let pushed: RepairResult;
      try {
        pushed = await pushRepair(deps.octokit, {
          owner: i.owner,
          repo: i.repo,
          sha: i.sha,
          runId: i.runId,
          attempt: n,
          edits: out.contract.edits ?? [],
        });
      } catch (error) {
        const reason = `push failed: ${error instanceof Error ? error.message : String(error)}`;
        return { ...(await repo.failAttempt(i.investigationId, n, reason)), costUsd: out.costUsd, reason };
      }
      if (!pushed.ok) {
        return { ...(await repo.rejectPatch(i.investigationId, n, pushed.reason)), costUsd: out.costUsd, reason: pushed.reason };
      }
      return { ...(await repo.markAwaitingCi(i.investigationId, n, pushed)), costUsd: out.costUsd };
    },
  });

  return createWorkflow({
    id: "investigate",
    inputSchema: InvestigateInput,
    outputSchema: InvestigateOutput,
  })
    .then(prepare)
    .then(diagnose)
    .commit();
}
