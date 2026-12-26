import { fileOf, type Link } from "./links.js";
import { commitOf, git, type FileChange } from "./repo.js";
import type { CodeMap, Unit } from "./schema.js";

/**
 * Removed code that nothing used. Comparing behaviour cannot judge it: the software does the same
 * before and after, whether the code was dead, unfinished, or cut off by accident some time ago.
 * The history tells these apart, so it is shown to a person instead of "no change".
 */
export interface Removed {
  unit: Unit;
  /** the commit that took the last use away */
  lastUse?: { commit: string; date: string; subject: string; file: string; line: string };
  /** no commit ever used it */
  neverUsed: boolean;
  /** used only by these, which are removed too */
  usedBy: string[];
}

/** Declares the name, or only passes it on. */
const declares = (l: string, name: string) => new RegExp(`(?:\\b(?:def|function|class|func|fn|sub|const|let|var|val|type|interface|struct|enum)\\s+|^\\s*(?:export\\s+)?)\\$?${name}\\s*(?:[=:({<]|$)`).test(l) && !new RegExp(`^\\s*${name}\\(`).test(l);
const passesOn = (l: string, name: string) => /^\s*(?:from|import|export\s*[{*]|use|require|#include)\b/.test(l) || new RegExp(`^\\s*["']?${name}["']?\\s*,?\\s*$`).test(l);
const COMMENT = /^\s*(\/\/|\/\*|\*|#|<!--|--\s|>>>|[-*]\s)/;
const PROSE = /\.(md|mdx|rst|adoc|txt)$/i;
/** also a mention in a docstring: "- name(): what it does" */
const isUse = (l: string, name: string) => !COMMENT.test(l) && !declares(l, name) && !passesOn(l, name) && !new RegExp(`${name}\\(\\):?\\s+[-A-Z]`).test(l);

type Past = Pick<Removed, "lastUse" | "neverUsed">;

/** One pass over the history for all names. `own`: the part's own lines, such as an example in its comment. */
export function pastUses(repo: string, base: string, parts: { name: string; own: Set<string> }[]): Past[] {
  if (!parts.length) return [];
  const escaped = (n: string) => n.replace(/[$?]/g, "\\$&");
  const words = parts.map((p) => new RegExp(`(?<![\\w$])${escaped(p.name)}(?![\\w$])`));
  const out: Past[] = parts.map(() => ({ neverUsed: true }));
  const log = git(repo, ["log", "-U0", "--no-ext-diff", "--no-color", "--no-renames", "--date=short", "--format=%x00%h%x01%ad%x01%s", "-G", parts.map((p) => escaped(p.name)).join("|"), commitOf(repo, base)]);
  for (const entry of log.split("\0").slice(1)) {
    const [head, ...lines] = entry.split("\n");
    const [commit, date, subject] = head!.split("\x01");
    const seen = new Map<number, { count: number; gone?: { file: string; line: string } }>();
    let file = "";
    for (const l of lines) {
      const at = l.match(/^(?:---|\+\+\+) (?:[ab]\/(.+)|\/dev\/null)$/);
      if (at) {
        if (at[1]) file = at[1];
        continue;
      }
      if (!/^[+-]/.test(l) || PROSE.test(file)) continue;
      const line = l.slice(1).trim();
      parts.forEach((p, i) => {
        if (out[i]!.lastUse || !l.includes(p.name) || !words[i]!.test(l) || p.own.has(line) || !isUse(l.slice(1), p.name)) return;
        out[i]!.neverUsed = false;
        const s = seen.get(i) ?? seen.set(i, { count: 0 }).get(i)!;
        s.count += l[0] === "+" ? 1 : -1;
        if (l[0] === "-") s.gone ??= { file, line: line.slice(0, 160) };
      });
    }
    // newest first: this is where the uses ended
    for (const [i, s] of seen) if (s.gone && s.count < 0) out[i]!.lastUse = { commit: commit!, date: date!, subject: subject!, ...s.gone };
  }
  return out;
}

/** Parts whose every line is gone, whose name is nowhere in the new version, and that nothing left used. */
export function removedUnused(repo: string, base: CodeMap, head: CodeMap, baseLinks: Link[], diff: FileChange[], baseText: (path: string) => string | undefined, headText: (path: string) => string | undefined): Removed[] {
  if (git(repo, ["rev-parse", "--is-shallow-repository"]).trim() === "true") throw new Error("the history is cut off (shallow clone): fetch it in full, it is needed to judge removed code");
  const gone = new Map<string, Unit>();
  for (const c of diff) {
    const cut = c.status === "deleted" ? () => true : (line: number) => c.hunks.some((h) => line >= h.oldStart && line < h.oldStart + h.oldLines);
    for (const u of base.files[c.path]?.units ?? []) {
      if (c.status === "added" || !/^[A-Za-z_$][\w$]*[?!]?$/.test(u.name)) continue;
      if (Array.from({ length: u.end - u.start + 1 }, (_, i) => u.start + i).every(cut)) gone.set(u.id, u);
    }
  }
  const texts = Object.keys(head.files).map((p) => headText(p) ?? "");
  const moved = (u: Unit) => texts.some((t) => t.split("\n").some((l) => l.includes(u.name) && declares(l, u.name)));
  // used until this very change, directly or by another part that was: the comparison of behaviour covers it
  const used = new Set<string>();
  for (let more = true; more; ) {
    more = false;
    for (const l of baseLinks) {
      if (!gone.has(l.to) || used.has(l.to) || !l.from.includes("#") || (gone.has(l.from) && !used.has(l.from))) continue;
      used.add(l.to);
      more = true;
    }
  }
  const parts = [...gone.values()].filter((u) => !moved(u) && !used.has(u.id));
  const own = (u: Unit) => new Set((baseText(fileOf(u.id)) ?? "").split("\n").slice(u.start - 1, u.end).map((l) => l.trim()));
  const past = pastUses(repo, base.commit, parts.map((u) => ({ name: u.name, own: own(u) })));
  const usedBy = (u: Unit) => [...new Set(baseLinks.filter((l) => l.to === u.id && l.from.includes("#") && parts.some((p) => p.id === l.from)).map((l) => l.from))];
  return parts.map((unit, i) => ({ unit, ...past[i]!, usedBy: usedBy(unit) })).sort((a, b) => a.unit.id.localeCompare(b.unit.id));
}
