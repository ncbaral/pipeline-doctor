import { describe, expect, it } from "vitest";
import type { RepairContract } from "../src/agent/contract.js";
import { prTitle, renderPrBody } from "../src/github/pr-body.js";

const contract: RepairContract = {
  classification: "code_bug",
  decision: "fix",
  diagnosis: "lineTotals loops with i <= items.length, so items[i] is undefined on the last pass.",
  evidence: [
    { kind: "log", excerpt: "TypeError: Cannot read properties of undefined (reading 'price')" },
    { kind: "file", file: "src/cart.ts", line: 27, excerpt: "for (let i = 0; i <= items.length; i++) {" },
  ],
  confidence: "high",
  explanation: "Stop the loop at the last valid index.",
  edits: [{ file: "src/cart.ts", find: "i <= items.length", replace: "i < items.length" }],
};

const input = {
  owner: "o",
  repo: "r",
  runId: 99,
  ciRunId: 500,
  contract,
  diff: [{ file: "src/cart.ts", patch: "@@ -27 +27 @@\n-  for (let i = 0; i <= items.length; i++) {\n+  for (let i = 0; i < items.length; i++) {" }],
  model: "openrouter/nvidia/nemotron-3.5-super-vl:free",
  promptVersion: "v2",
  costUsd: 0,
};

describe("PR text", () => {
  it("uses a neutral title", () => {
    expect(prTitle(50300103410, 1)).toBe("Pipeline Doctor repair: run 50300103410, attempt 1");
  });

  it("renders the body", () => {
    expect(renderPrBody(input)).toMatchInlineSnapshot(`
      "Pipeline Doctor opened this PR after CI passed on its repair branch.

      - Failed run: https://github.com/o/r/actions/runs/99
      - CI on this branch: https://github.com/o/r/actions/runs/500 (passed)
      - Classification: code_bug · confidence high

      ## Diagnosis

      lineTotals loops with i &lt;= items.length, so items[i] is undefined on the last pass.

      ## Evidence

      - log

      \`\`\`
      TypeError: Cannot read properties of undefined (reading 'price')
      \`\`\`
      - \`src/cart.ts:27\`

      \`\`\`
      for (let i = 0; i <= items.length; i++) {
      \`\`\`

      ## Change

      Stop the loop at the last valid index.

      \`src/cart.ts\`

      \`\`\`diff
      @@ -27 +27 @@
      -  for (let i = 0; i <= items.length; i++) {
      +  for (let i = 0; i < items.length; i++) {
      \`\`\`

      ## Run details

      Model \`openrouter/nvidia/nemotron-3.5-super-vl:free\` · prompt \`v2\` · cost USD 0.0000

      ---
      _Opened by Pipeline Doctor. Review the change before merging; nothing is merged automatically._"
    `);
  });

  it("neutralises mentions and HTML from the model", () => {
    const body = renderPrBody({
      ...input,
      contract: { ...contract, diagnosis: "Ping @octocat and <img src=x onerror=alert(1)> please, as the log says." },
    });
    expect(body).toContain("Ping @\u200boctocat and &lt;img src=x onerror=alert(1)&gt; please");
    expect(body).not.toContain("@octocat");
    expect(body).not.toContain("<img");
  });

  it("leaves inline code as written and escapes the text around it", () => {
    const body = renderPrBody({
      ...input,
      contract: { ...contract, diagnosis: "The loop uses `i <= items.length` instead of `i < items.length`, so 1 < 2 fails." },
    });
    expect(body).toContain("The loop uses `i <= items.length` instead of `i < items.length`, so 1 &lt; 2 fails.");
  });

  it("keeps a code block closed when the excerpt holds backticks", () => {
    const body = renderPrBody({ ...input, contract: { ...contract, evidence: [{ kind: "log", excerpt: "```\n## injected" }] } });
    expect(body).toContain("````\n```\n## injected\n````");
  });
});
