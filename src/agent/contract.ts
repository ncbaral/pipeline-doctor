import { z } from "zod";

export const Classification = z.enum([
  "code_bug",
  "flaky_test",
  "missing_secret_or_config",
  "dependency_or_registry",
  "runner_or_infra",
  "unknown",
]);

export const Evidence = z.object({
  kind: z.enum(["log", "file"]),
  excerpt: z.string().max(1000),
  file: z.string().optional(),
  line: z.number().int().positive().optional(),
});

/** One find-and-replace change. An empty find on a file that doesn't exist creates it. */
export const Edit = z.object({
  file: z.string().min(1).max(300),
  find: z.string().max(5_000),
  replace: z.string().max(20_000),
});

export type Edit = z.infer<typeof Edit>;

export const RepairContract = z.object({
  classification: Classification,
  decision: z.enum(["fix", "dont_fix"]),
  diagnosis: z.string().min(20).max(2000),
  evidence: z.array(Evidence).min(1).max(10),
  confidence: z.enum(["low", "medium", "high"]),
  edits: z.array(Edit).max(10).optional(),
  explanation: z.string().max(2000).optional(),
  suggested_action: z.string().max(1000).optional(),
});

export type RepairContract = z.infer<typeof RepairContract>;

/**
 * Rules enforced in code on top of the schema. Returns the reason, or null if the contract is fine.
 * With allowPatch false (diagnose-only), a fix must come without edits; everything else still applies.
 */
export function contractViolation(c: RepairContract, opts: { allowPatch: boolean } = { allowPatch: true }): string | null {
  const hasEdits = (c.edits?.length ?? 0) > 0;
  if (!opts.allowPatch && hasEdits) return "edits in diagnose-only phase";
  if (c.decision === "fix") {
    if (c.classification !== "code_bug") return "fix requires code_bug";
    if (c.confidence === "low") return "low confidence must be dont_fix";
    if (!c.explanation) return "fix requires edits and explanation";
    if (opts.allowPatch && !hasEdits) return "fix requires edits and explanation";
    if (!c.evidence.some((e) => e.kind === "file" && e.file)) return "fix requires file evidence from a source file";
    return null;
  }
  if (hasEdits) return "dont_fix must not include edits";
  if (!c.suggested_action) return "dont_fix requires suggested_action";
  return null;
}
