import type { Impact } from "./impact.js";
import type { Confirmable, ReviewResult } from "./review.js";

export interface CheckReport {
  repo: string;
  base: string;
  head: string;
  files: number;
  impact: Impact;
  review: ReviewResult;
  /** entries in the whole map, to show how much of the software the change can reach */
  entriesTotal: number;
  filesRead: number;
  seconds: number;
}

const ORDER = { "looks wrong": 0, unclear: 1, meant: 2 } as const;
const SEVERITY = { high: 0, medium: 1, low: 2 } as const;
const HEADING = { "looks wrong": "Looks wrong", unclear: "You decide", meant: "Looks meant" } as const;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export const toConfirm = (r: CheckReport): Confirmable[] =>
  r.review.findings.filter((f) => f.check !== "refuted").sort((a, b) => ORDER[a.intent] - ORDER[b.intent] || SEVERITY[a.severity] - SEVERITY[b.severity]);

function headline(r: CheckReport): string {
  const list = toConfirm(r);
  if (!list.length) return r.impact.uncovered.length || r.review.skipped.length ? "No behaviour change found in the files that were read" : "No behaviour change found";
  const wrong = list.filter((f) => f.intent === "looks wrong").length;
  return `${plural(list.length, "behaviour change")} to confirm${wrong ? `, ${wrong} ${wrong === 1 ? "looks" : "look"} wrong` : ""}`;
}

/** What was not checked is part of the result: a short list must not read as a clean bill. */
function limits(r: CheckReport): string[] {
  const notes = [
    ...r.impact.uncovered.map((u) => `${u.path}: ${u.why}`),
    ...r.review.skipped.map((p) => `${p}: left out, the change is too large for one check`),
  ];
  return notes;
}

// text from a model or a repository goes into markdown and HTML: keep it on one line and inert
const inert = (s: string) => s.replace(/[<>]/g, (c) => (c === "<" ? "&lt;" : "&gt;")).replace(/@(?=\w)/g, "@\u200b").replace(/([[\]|])/g, "\\$1").replace(/`/g, "'");
/** `code` spans are inert already, and an escape inside one would be shown as written. */
const md = (s: string) =>
  s
    .replace(/\s+/g, " ")
    .split(/(`[^`]+`)/)
    .map((part, i) => (i % 2 ? part : inert(part)))
    .join("");
const code = (s: string) => "`" + s.replace(/[`\n]/g, " ") + "`";

export function toMarkdown(r: CheckReport): string {
  const out = [`## ${headline(r)}`, ""];
  const global = r.impact.everywhere[0];
  out.push(`${plural(r.files, "changed file")}. The change can reach ${r.impact.reached.length} of ${r.entriesTotal} entries (pages, URLs, commands, jobs)${global ? `, and it is linked to code that runs for ${md(global.runsFor)}` : ""}.`, "");
  const list = toConfirm(r);
  for (const intent of ["looks wrong", "unclear", "meant"] as const) {
    const group = list.filter((f) => f.intent === intent);
    if (!group.length) continue;
    out.push(`### ${HEADING[intent]}`, "");
    for (const f of group) {
      out.push(`- [ ] **${md(f.title)}**${intent === "meant" ? "" : ` (${f.severity})`}`);
      out.push(`  - Before: ${md(f.before)}`, `  - After: ${md(f.after)}`);
      const where = [...new Set(f.at.map((a) => a.entry))];
      if (where.length) out.push(`  - Where: ${where.slice(0, 6).map(code).join(", ")}${where.length > 6 ? ` and ${where.length - 6} more` : ""}`);
      out.push(`  - See it: ${md(f.see)}`, `  - Code: ${code(`${f.file}:${f.line}`)}. ${md(f.why)}`);
      if (f.check === "not certain") out.push(`  - Second reader is not certain: ${md(f.checkReason)}`);
    }
    out.push("");
  }
  if (r.review.unchanged) out.push(`**No visible effect:** ${md(r.review.unchanged)}`, "");
  const refuted = r.review.findings.filter((f) => f.check === "refuted");
  if (refuted.length) out.push(`<details><summary>${plural(refuted.length, "claim")} refuted by the second reader</summary>`, "", ...refuted.map((f) => `- ${md(f.title)}: ${md(f.checkReason)}`), "", "</details>", "");
  const notes = limits(r);
  if (notes.length) out.push(`<details><summary>Not checked: ${plural(notes.length, "file")}</summary>`, "", ...notes.map((n) => `- ${md(n)}`), "", "</details>", "");
  out.push("---", `_Read from the code by agents, not run. ${r.seconds} s, ${plural(r.filesRead, "file")} read again for the map, ${(r.review.inputTokens + r.review.outputTokens).toLocaleString("en-US")} tokens for the comparison._`);
  return out.join("\n") + "\n";
}
