import type { FileFacts, FileReading, Unit } from "./schema.js";

/**
 * Checks an agent's reading of a file against the file itself. A claim that points at the wrong
 * place is dropped and counted, never stored: the map may miss something, but what it says about
 * places and names is in the code. (Whether a sentence describes the code well is not checkable here.)
 */

const NEAR = 3;

export function verifyReading(path: string, blob: string, text: string, reading: FileReading): FileFacts {
  const lines = text.replace(/\n$/, "").split("\n");
  const rejected: string[] = [];
  const near = (line: number, needle: string, by = NEAR) => lines.slice(Math.max(0, line - 1 - by), line + by).some((l) => l.includes(needle));
  const seen = new Map<string, number>();
  const units: Unit[] = [];

  for (const u of reading.units) {
    const start = Math.trunc(u.start);
    const end = Math.min(Math.trunc(u.end), lines.length);
    if (start < 1 || start > end) {
      rejected.push(`${u.name}: lines ${u.start}-${u.end} are not in the file`);
      continue;
    }
    // a plain identifier must be written where the unit starts; a label ("POST /login") need not be
    if (/^[A-Za-z_$][\w$]{2,}[?!]?$/.test(u.name) && (u.kind === "function" || u.kind === "class") && !near(start, u.name)) {
      rejected.push(`${u.name}: not found near line ${start}`);
      continue;
    }
    const inside = (line: number) => line >= start && line <= end;
    const n = (seen.get(u.name) ?? 0) + 1;
    seen.set(u.name, n);
    units.push({
      id: `${path}#${u.name}${n > 1 ? `~${n}` : ""}`,
      name: u.name,
      kind: u.kind,
      start,
      end,
      does: u.does,
      // a nested key ("admin.save") is written piece by piece, so its last piece is checked
      exposes: [...new Set(u.exposes)].filter((x) => x.length > 2 && (text.includes(x.split(".").pop()!) || (rejected.push(`${u.name}: exposes "${x}", which is not in the file`), false))),
      // the route that renders a template is the entry, not the template
      entry: u.kind === "template" || u.kind === "style" ? null : u.entry,
      everywhere: u.everywhere,
      behaviours: u.behaviours.filter((b) => inside(b.line) || (rejected.push(`${u.name}: behaviour at line ${b.line} is outside it`), false)),
      // the line may be an import above the unit
      uses: u.uses.filter((x) => useIsWritten(x, near) || (rejected.push(`${u.name}: use of ${x.target} not found at line ${x.line}`), false)),
    });
  }
  return { blob, role: reading.role, units, rejected };
}

/**
 * Long stretches that no unit describes on its own, inside a file or inside a large unit: the
 * usual sign that the agent skipped something. They are read a second time (build.ts).
 */
export function gaps(facts: FileFacts, text: string, min = 60): { start: number; end: number }[] {
  const lines = text.replace(/\n$/, "").split("\n");
  const holders = facts.units.filter((u) => facts.units.some((x) => x !== u && x.start >= u.start && x.end <= u.end && x.end - x.start < u.end - u.start));
  const covered = new Array<boolean>(lines.length).fill(false);
  for (const u of facts.units) if (!holders.includes(u)) covered.fill(true, u.start - 1, u.end);
  const out: { start: number; end: number }[] = [];
  let from = 0;
  for (let i = 0; i <= lines.length; i++) {
    if (i < lines.length && !covered[i]) continue;
    if (lines.slice(from, i).filter((l) => l.trim()).length >= min) out.push({ start: from + 1, end: i });
    from = i + 1;
  }
  return out;
}

/** Some fixed piece of the target (its name, a file or folder name) must be written at that line. */
function useIsWritten(use: { target: string; name: string | null; line: number }, near: (line: number, needle: string) => boolean): boolean {
  const pieces = use.target
    .split("/")
    .flatMap((s) => s.replace(/\.\w+$/, "").split(/[*{},?[\]]+/))
    .filter((s) => s.length > 2);
  return [...(use.name ? [use.name] : []), ...pieces].some((p) => near(use.line, p));
}
