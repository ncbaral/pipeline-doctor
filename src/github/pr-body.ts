import type { RepairContract } from "../agent/contract.js";

// The PR text is built in code. Text the model wrote (diagnosis, evidence,
// explanation) is neutralised so it can't mention people or inject HTML.

export function prTitle(runId: number, attempt: number): string {
  return `Pipeline Doctor repair: run ${runId}, attempt ${attempt}`;
}

/**
 * Plain text from the model: no @mentions, no HTML. Inline code spans are left
 * as written, because GitHub shows them literally and an escape would show too.
 */
function plain(s: string): string {
  return s
    .split(/(`+[^`]*`+)/)
    .map((part, i) =>
      i % 2 === 1 ? part : part.replaceAll("<", "&lt;").replaceAll(">", "&gt;").replace(/@(?=[\w-])/g, "@\u200b"),
    )
    .join("");
}

/** A fenced block whose fence is longer than any backtick run inside it. */
function fenced(text: string, lang = ""): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${lang}\n${text.replace(/\n$/, "")}\n${fence}`;
}

export interface PrBodyInput {
  owner: string;
  repo: string;
  runId: number;
  ciRunId: number;
  contract: RepairContract;
  diff: { file: string; patch: string }[];
  model: string | null;
  promptVersion: string | null;
  costUsd: number;
}

export function renderPrBody(i: PrBodyInput): string {
  const base = `https://github.com/${i.owner}/${i.repo}/actions/runs`;
  const c = i.contract;
  const evidence = c.evidence.map((e) => {
    const where = e.kind === "file" && e.file ? `\`${plain(e.file)}${e.line ? `:${e.line}` : ""}\`` : "log";
    return `- ${where}\n\n${fenced(e.excerpt)}`;
  });
  return [
    "Pipeline Doctor opened this PR after CI passed on its repair branch.",
    "",
    `- Failed run: ${base}/${i.runId}`,
    `- CI on this branch: ${base}/${i.ciRunId} (passed)`,
    `- Classification: ${c.classification} · confidence ${c.confidence}`,
    "",
    "## Diagnosis",
    "",
    plain(c.diagnosis),
    "",
    "## Evidence",
    "",
    ...evidence,
    "",
    "## Change",
    "",
    ...(c.explanation ? [plain(c.explanation), ""] : []),
    ...i.diff.map((d) => `\`${plain(d.file)}\`\n\n${fenced(d.patch, "diff")}\n`),
    "## Run details",
    "",
    `Model \`${i.model ?? "unknown"}\` · prompt \`${i.promptVersion ?? "unknown"}\` · cost USD ${i.costUsd.toFixed(4)}`,
    "",
    "---",
    "_Opened by Pipeline Doctor. Review the change before merging; nothing is merged automatically._",
  ].join("\n");
}
