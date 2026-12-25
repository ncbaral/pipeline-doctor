import { parsePatch } from "diff";
import { describe, expect, it } from "vitest";
import { applyPatches } from "../src/policy/apply.js";
import { checkDiff } from "../src/policy/diff-policy.js";
import { buildPatch, withRealNewlines } from "../src/policy/edits.js";

const CART = [
  "export function lineTotals(items: Item[]): number[] {",
  "  const out: number[] = [];",
  "  for (let i = 0; i <= items.length; i++) {",
  "    const item = items[i]!;",
  "    out.push(item.price * item.qty);",
  "  }",
  "  return out;",
  "}",
  "",
].join("\n");
const FIXED = CART.replace("i <= items", "i < items");
const LOOP = {
  file: "src/cart.ts",
  find: "  for (let i = 0; i <= items.length; i++) {",
  replace: "  for (let i = 0; i < items.length; i++) {",
};
const originals = (o: Record<string, string>) => new Map(Object.entries(o));

/** Edits → diff → the 5.1 policy → the 5.2 apply, as the repair phase runs them. */
function roundTrip(
  edits: Parameters<typeof buildPatch>[0],
  files: Record<string, string>,
  existing = Object.keys(files),
) {
  const built = buildPatch(edits, originals(files));
  if (!built.ok) return built;
  const policy = checkDiff(built.patch, new Set(existing));
  if (!policy.ok) return policy;
  return applyPatches(policy.files, originals(files));
}

describe("buildPatch", () => {
  it("turns an edit into a diff that passes the policy and applies", () => {
    expect(roundTrip([LOOP], { "src/cart.ts": CART })).toEqual({
      ok: true,
      changes: [{ path: "src/cart.ts", content: FIXED }],
    });
  });

  it("writes a normal unified diff with a/ and b/ names", () => {
    const built = buildPatch([LOOP], originals({ "src/cart.ts": CART }));
    if (!built.ok) throw new Error(built.reason);
    const [file] = parsePatch(built.patch);
    expect(file).toMatchObject({ oldFileName: "a/src/cart.ts", newFileName: "b/src/cart.ts" });
    expect(file?.hunks[0]?.lines.filter((l) => /^[+-]/.test(l))).toEqual([`-${LOOP.find}`, `+${LOOP.replace}`]);
  });

  it("applies several edits to one file in order, as one diff", () => {
    const edits = [LOOP, { file: "src/cart.ts", find: "  return out;", replace: "  return out.slice();" }];
    const r = roundTrip(edits, { "src/cart.ts": CART });
    expect(r).toEqual({
      ok: true,
      changes: [{ path: "src/cart.ts", content: FIXED.replace("return out;", "return out.slice();") }],
    });
  });

  it("creates a new test file from an empty find", () => {
    const test = { file: "test/cart-edge.test.ts", find: "", replace: "it('works', () => {});\n" };
    const r = roundTrip([LOOP, test], { "src/cart.ts": CART }, ["src/cart.ts"]);
    expect(r).toEqual({
      ok: true,
      changes: [
        { path: "src/cart.ts", content: FIXED },
        { path: "test/cart-edge.test.ts", content: "it('works', () => {});\n" },
      ],
    });
  });

  it("keeps CRLF line endings", () => {
    const crlf = CART.replaceAll("\n", "\r\n");
    const edit = {
      file: "src/cart.ts",
      find: "  for (let i = 0; i <= items.length; i++) {\n    const item",
      replace: "  for (let i = 0; i < items.length; i++) {\n    const item",
    };
    expect(roundTrip([edit], { "src/cart.ts": crlf })).toEqual({
      ok: true,
      changes: [{ path: "src/cart.ts", content: FIXED.replaceAll("\n", "\r\n") }],
    });
  });

  it("retries line breaks written out as \\n, and still needs an exact match", () => {
    const written = {
      file: "src/cart.ts",
      find: "  const out: number[] = [];\\n  for (let i = 0; i <= items.length; i++) {",
      replace: "  const out: number[] = [];\\n  for (let i = 0; i < items.length; i++) {",
    };
    expect(roundTrip([written], { "src/cart.ts": CART })).toEqual({
      ok: true,
      changes: [{ path: "src/cart.ts", content: FIXED }],
    });
    const wrong = { ...written, find: written.find.replace("const out", "let out") };
    expect(buildPatch([wrong], originals({ "src/cart.ts": CART }))).toEqual({
      ok: false,
      reason: "find text not found in src/cart.ts",
    });
  });

  it("keeps a written-out \\n in replace when find matched as given", () => {
    const edit = { file: "src/cart.ts", find: "  return out;", replace: '  console.log("a\\nb");\n  return out;' };
    const r = roundTrip([edit], { "src/cart.ts": CART });
    expect(r.ok && r.changes[0]?.content).toContain('console.log("a\\nb");');
  });

  it.each([
    [
      "find text that is not in the file",
      [{ ...LOOP, find: "for (const item of items) {" }],
      "find text not found in src/cart.ts",
    ],
    ["find text that appears more than once", [{ ...LOOP, find: "out" }], "find text found 3 times in src/cart.ts"],
    ["an empty find on an existing file", [{ ...LOOP, find: "" }], "empty find for existing file: src/cart.ts"],
    ["an edit that changes nothing", [{ ...LOOP, replace: LOOP.find }], "edits change nothing in src/cart.ts"],
    [
      "a new file with a find",
      [{ file: "test/new.test.ts", find: "x", replace: "y" }],
      "new file needs one edit with an empty find: test/new.test.ts",
    ],
    ["no edits", [], "no edits"],
  ])("refuses %s", (_name, edits, reason) => {
    expect(buildPatch(edits, originals({ "src/cart.ts": CART }))).toEqual({ ok: false, reason });
  });

  it("leaves what may change to the policy", () => {
    const edit = { file: "test/cart.test.ts", find: "it('a')", replace: "it.skip('a')" };
    expect(roundTrip([edit], { "test/cart.test.ts": "it('a');\n" })).toEqual({
      ok: false,
      reason: "existing tests are read-only: test/cart.test.ts",
    });
  });
});

describe("withRealNewlines", () => {
  it.each([
    ["a\\nb", "a\nb"],
    ["a\\r\\nb\\tc", "a\nb\tc"],
    ["a\nb\\n", "a\nb\\n"],
    ["plain", "plain"],
  ])("%j becomes %j", (input, output) => {
    expect(withRealNewlines(input)).toBe(output);
  });
});
