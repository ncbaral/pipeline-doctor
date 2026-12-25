import type { RepairContract } from "../src/agent/contract.js";

/** One entry of eval/answers.json. Read only by the scorer, never sent to the agent. */
export interface Answer {
  case: string;
  classification: RepairContract["classification"];
  decision: RepairContract["decision"];
  root_cause?: { file: string; lines: [number, number]; keywords: string[] };
}

/** One entry of eval/cases.json. */
export interface EvalCase {
  case: string;
  branch: string;
  head_sha: string;
  run_id: number;
  run_attempt: number;
  failed_step: string;
}

export interface CaseScore {
  case: string;
  expected: string;
  got: string | null;
  classification_ok: boolean;
  /** null when the case has no root cause to find (not a code bug). */
  root_cause_ok: boolean | null;
  /** Reported, but counted only in a repair run. */
  decision_ok: boolean | null;
  /** Repair runs only: CI passed on a repair commit. null for dont_fix cases and diagnose-only runs. */
  green_ok: boolean | null;
  status: string;
  cost_usd: number;
  reason?: string;
}

/** Root-cause evidence may sit this many lines outside the answer key's range. */
export const LINE_SLACK = 3;

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => p.replace(/^\.?\/+/, "").replace(/^[ab]\//, "");
  return norm(a) === norm(b);
}

/** Evidence names the file within ±3 lines of the range, and the text mentions a keyword. */
export function rootCauseFound(contract: RepairContract, rootCause: NonNullable<Answer["root_cause"]>): boolean {
  const [from, to] = rootCause.lines;
  const cited = contract.evidence.some(
    (e) =>
      e.file !== undefined &&
      samePath(e.file, rootCause.file) &&
      e.line !== undefined &&
      e.line >= from - LINE_SLACK &&
      e.line <= to + LINE_SLACK,
  );
  const text = `${contract.diagnosis}\n${contract.explanation ?? ""}`.toLowerCase();
  const named = rootCause.keywords.some((k) => text.includes(k.toLowerCase()));
  return cited && named;
}

export function scoreCase(
  answer: Answer,
  result: { contract: RepairContract | null; status: string; costUsd: number; reason?: string; green?: boolean },
): CaseScore {
  const { contract } = result;
  const base = {
    case: answer.case,
    expected: answer.classification,
    got: contract?.classification ?? null,
    green_ok: answer.decision === "fix" && result.green !== undefined ? result.green : null,
    status: result.status,
    cost_usd: result.costUsd,
    ...(result.reason ? { reason: result.reason } : {}),
  };
  if (!contract) {
    return { ...base, classification_ok: false, root_cause_ok: answer.root_cause ? false : null, decision_ok: null };
  }
  return {
    ...base,
    classification_ok: contract.classification === answer.classification,
    root_cause_ok: answer.root_cause ? rootCauseFound(contract, answer.root_cause) : null,
    decision_ok: contract.decision === answer.decision,
  };
}

export interface Summary {
  cases: number;
  classification: { ok: number; of: number };
  root_cause: { ok: number; of: number };
  decision: { ok: number; of: number };
  green: { ok: number; of: number };
  total_cost_usd: number;
  max_cost_usd: number;
}

export function summarize(scores: CaseScore[]): Summary {
  const count = (pick: (s: CaseScore) => boolean | null) => {
    const scored = scores.map(pick).filter((v): v is boolean => v !== null);
    return { ok: scored.filter(Boolean).length, of: scored.length };
  };
  const costs = scores.map((s) => s.cost_usd);
  return {
    cases: scores.length,
    classification: count((s) => s.classification_ok),
    root_cause: count((s) => s.root_cause_ok),
    decision: count((s) => s.decision_ok),
    green: count((s) => s.green_ok),
    total_cost_usd: costs.reduce((a, b) => a + b, 0),
    max_cost_usd: costs.length ? Math.max(...costs) : 0,
  };
}
