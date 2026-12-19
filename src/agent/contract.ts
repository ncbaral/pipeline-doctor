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

export const RepairContract = z.object({
  classification: Classification,
  decision: z.enum(["fix", "dont_fix"]),
  diagnosis: z.string().min(20).max(2000),
  evidence: z.array(Evidence).min(1).max(10),
  confidence: z.enum(["low", "medium", "high"]),
  patch: z.string().max(20_000).optional(),
  explanation: z.string().max(2000).optional(),
  suggested_action: z.string().max(1000).optional(),
});

export type RepairContract = z.infer<typeof RepairContract>;

/** Rules enforced in code on top of the schema. Returns the reason, or null if the contract is fine. */
export function contractViolation(c: RepairContract): string | null {
  if (c.decision === "fix") {
    if (c.classification !== "code_bug") return "fix requires code_bug";
    if (c.confidence === "low") return "low confidence must be dont_fix";
    if (!c.patch || !c.explanation) return "fix requires patch and explanation";
    if (!c.evidence.some((e) => e.kind === "file" && e.file)) return "fix requires file evidence from a source file";
    return null;
  }
  if (c.patch) return "dont_fix must not include a patch";
  if (!c.suggested_action) return "dont_fix requires suggested_action";
  return null;
}
