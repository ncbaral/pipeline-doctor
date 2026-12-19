export const MAX_CHARS = 40_000;
export const TAIL_LINES = 300;

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?/;
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*m/g;
const STEP_START = /^##\[group\]Run /;
const CLEANUP_START = /^Post job cleanup\./;

interface Section {
  header: string;
  lines: string[];
}

function splitSections(lines: string[]): Section[] {
  const sections: Section[] = [{ header: "", lines: [] }];
  for (const line of lines) {
    if (STEP_START.test(line) || CLEANUP_START.test(line)) {
      sections.push({ header: line, lines: [] });
    }
    sections[sections.length - 1]!.lines.push(line);
  }
  return sections;
}

function capEnd(text: string): string {
  return text.length > MAX_CHARS ? text.slice(-MAX_CHARS) : text;
}

/** Keep the failed steps' sections of a GitHub Actions job log, then cap the size. */
export function trimLog(raw: string, failedSteps: string[]): string {
  const lines = raw.replace(/\r\n/g, "\n").split("\n").map((l) => l.replace(TIMESTAMP, "").replace(ANSI, ""));
  const wanted = new Set(failedSteps.map((s) => `##[group]${s}`));

  const kept = splitSections(lines).filter(
    (s) => s.header !== "" && (wanted.has(s.header) || s.lines.some((l) => l.startsWith("##[error]"))),
  );

  const text = kept.length > 0 ? kept.map((s) => s.lines.join("\n")).join("\n") : lines.slice(-TAIL_LINES).join("\n");
  return capEnd(text.trim());
}
