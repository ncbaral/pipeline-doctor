import { createTwoFilesPatch } from "diff";
import type { Edit } from "../agent/contract.js";

// The agent describes its change as find-and-replace edits. This turns them
// into a unified diff, which then goes through the diff policy and patch apply
// like any other patch. Nothing here decides what may change.

export type BuildResult = { ok: true; patch: string } | { ok: false; reason: string };

/** Original text by path for the files the edits touch that exist at the commit. */
export type EditOriginals = ReadonlyMap<string, string>;

/**
 * Some models write line breaks as the two characters `\n`. Only when the text
 * has no real line break, turn written-out `\n`, `\r\n` and `\t` into real ones.
 */
export function withRealNewlines(s: string): string {
  if (s.includes("\n") || !s.includes("\\n")) return s;
  return s.replaceAll("\\r\\n", "\n").replaceAll("\\n", "\n").replaceAll("\\t", "\t");
}

function count(haystack: string, needle: string): number {
  let n = 0;
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + needle.length)) n++;
  return n;
}

/** Applies one file's edits in order. Each find must appear exactly once in the text so far. */
function editFile(
  path: string,
  original: string,
  edits: readonly Edit[],
): { ok: true; text: string } | { ok: false; reason: string } {
  const crlf = original.includes("\r\n");
  const eol = (s: string) => (crlf ? s.replaceAll("\r\n", "\n").replaceAll("\n", "\r\n") : s);
  let text = original;
  for (const e of edits) {
    if (e.find === "") return { ok: false, reason: `empty find for existing file: ${path}` };
    let find = eol(e.find);
    let replace = eol(e.replace);
    if (count(text, find) === 0) {
      // Retry once with real line breaks; it still has to match the file exactly.
      const retry = eol(withRealNewlines(e.find));
      if (retry !== find && count(text, retry) > 0) {
        find = retry;
        replace = eol(withRealNewlines(e.replace));
      }
    }
    const hits = count(text, find);
    if (hits === 0) return { ok: false, reason: `find text not found in ${path}` };
    if (hits > 1) return { ok: false, reason: `find text found ${hits} times in ${path}` };
    text = text.replace(find, () => replace);
  }
  return { ok: true, text };
}

/**
 * Builds one unified diff from the edits. A file missing from `originals` is a
 * new file, and needs exactly one edit with an empty find.
 */
export function buildPatch(edits: readonly Edit[], originals: EditOriginals): BuildResult {
  if (edits.length === 0) return { ok: false, reason: "no edits" };
  const byFile = new Map<string, Edit[]>();
  for (const e of edits) byFile.set(e.file, [...(byFile.get(e.file) ?? []), e]);

  let patch = "";
  for (const [path, fileEdits] of byFile) {
    const original = originals.get(path);
    if (original === undefined) {
      const [only, ...others] = fileEdits;
      if (!only || others.length > 0 || only.find !== "") {
        return { ok: false, reason: `new file needs one edit with an empty find: ${path}` };
      }
      patch += createTwoFilesPatch("/dev/null", `b/${path}`, "", withRealNewlines(only.replace));
      continue;
    }
    const edited = editFile(path, original, fileEdits);
    if (!edited.ok) return edited;
    if (edited.text === original) return { ok: false, reason: `edits change nothing in ${path}` };
    patch += createTwoFilesPatch(`a/${path}`, `b/${path}`, original, edited.text);
  }
  return { ok: true, patch };
}
