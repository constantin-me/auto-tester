import type { Impact } from "./impact.js";
import type { Removed } from "./removed.js";
import type { TestEvidence } from "./tests.js";
import type { Confirmable, ReviewResult } from "./review.js";

export interface CheckReport {
  repo: string;
  base: string;
  head: string;
  files: number;
  impact: Impact;
  review: ReviewResult;
  /** removed code that nothing used: a person decides */
  removed?: Removed[];
  tests?: TestEvidence;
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

/** A test that passed before and does not now. */
const broken = (r: CheckReport) => r.tests?.changed.filter((t) => t.before === "passed" && t.after !== "passed") ?? [];

function headline(r: CheckReport): string {
  const more = [broken(r).length ? `${plural(broken(r).length, "test")} no longer ${broken(r).length === 1 ? "passes" : "pass"}` : "", r.removed?.length ? `${plural(r.removed.length, "removed part")} to confirm` : ""].filter(Boolean);
  return [behaviour(r), ...more].join(", ");
}
function behaviour(r: CheckReport): string {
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

function testLines(r: CheckReport): string[] {
  const t = r.tests;
  if (!t) return [];
  const out = ["### Tests", "", `${t.passed} of ${plural(t.total, "test")} pass on the new version.`, ""];
  const show = (c: TestEvidence["changed"][number]) => `- ${code(c.test)}: ${c.before ?? "not run"} before, ${c.after ?? "not run"} now`;
  const worse = t.changed.filter((c) => c.after === "failed" || c.before === "passed");
  const rest = t.changed.filter((c) => !worse.includes(c));
  out.push(...worse.map((c) => show(c).replace("- ", "- [ ] ")));
  if (rest.length) out.push("", `<details><summary>${plural(rest.length, "test")} with another result on the old version: new or changed behaviour that the tests describe</summary>`, "", ...rest.map(show), "", "</details>");
  if (t.total && !t.changed.length) out.push("Every test has the same result on the old version.");
  const gone = new Set(r.removed?.map((x) => x.unit.id));
  const parts = t.parts.filter((p) => !gone.has(p.id));
  const run = parts.filter((p) => p.tests.length);
  const none = parts.filter((p) => !p.tests.length);
  if (parts.length) out.push("", `**${run.length} of ${plural(parts.length, "changed part")} ${run.length === 1 ? "is" : "are"} run by a test**${gone.size ? ", without the removed parts below" : ""}.${none.length ? " For the others the results above say nothing." : ""}`);
  out.push("");
  if (none.length) out.push(`<details><summary>Run by no test: ${none.length}</summary>`, "", ...none.map((p) => `- ${code(p.id)}`), "", "</details>", "");
  if (run.length) out.push("<details><summary>Which tests run the changed parts</summary>", "", ...run.map((p) => `- ${code(p.id)}: ${p.tests.slice(0, 5).map(code).join(", ")}${p.tests.length > 5 ? ` and ${p.tests.length - 5} more` : ""}`), "", "</details>", "");
  return out;
}

function removedLines(r: CheckReport): string[] {
  if (!r.removed?.length) return [];
  const tests = new Map(r.tests?.parts.map((p) => [p.id, p.tests]));
  const line = (x: Removed) => {
    const why = x.lastUse
      ? `Last used until ${code(x.lastUse.commit)} (${x.lastUse.date}, "${md(x.lastUse.subject)}"), which removed ${code(x.lastUse.line)} from ${code(x.lastUse.file)}.`
      : x.usedBy.length
        ? `Used only by ${x.usedBy.map(code).join(", ")}, removed too.`
        : x.neverUsed
          ? "No commit ever used it."
          : "It was used at some time; the history does not show where that ended.";
    return `- [ ] ${code(x.unit.id)}: ${md(x.unit.does)}\n  - ${why}${tests.get(x.unit.id)?.length ? " A test runs it." : ""}`;
  };
  // a helper of a removed part belongs with that part
  const inPast = (x: Removed, seen = new Set<string>()): boolean => {
    if (x.lastUse || (!x.neverUsed && !x.usedBy.length)) return true;
    seen.add(x.unit.id);
    return r.removed!.some((y) => x.usedBy.includes(y.unit.id) && !seen.has(y.unit.id) && inPast(y, seen));
  };
  const cut = r.removed.filter((x) => inPast(x));
  const never = r.removed.filter((x) => !inPast(x));
  const out = ["### Removed code that nothing used", "", "Removing it changes no behaviour today. Only you can say if it was finished with, or still wanted.", ""];
  if (cut.length) out.push("**Used in the past. Was the use taken away on purpose?**", "", ...cut.map(line), "");
  if (never.length) out.push("**Never used. Dead, or not finished yet?**", "", ...never.map(line), "");
  return out;
}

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
  out.push(...testLines(r), ...removedLines(r));
  if (r.review.unchanged) out.push(`**No visible effect:** ${md(r.review.unchanged)}`, "");
  const refuted = r.review.findings.filter((f) => f.check === "refuted");
  if (refuted.length) out.push(`<details><summary>${plural(refuted.length, "claim")} refuted by the second reader</summary>`, "", ...refuted.map((f) => `- ${md(f.title)}: ${md(f.checkReason)}`), "", "</details>", "");
  const notes = limits(r);
  if (notes.length) out.push(`<details><summary>Not checked: ${plural(notes.length, "file")}</summary>`, "", ...notes.map((n) => `- ${md(n)}`), "", "</details>", "");
  out.push("---", `_${r.tests ? "Differences are read from the code by agents; test results come from running the project's tests on both versions." : "Read from the code by agents, not run."} ${r.seconds} s, ${plural(r.filesRead, "file")} read again for the map, ${(r.review.inputTokens + r.review.outputTokens).toLocaleString("en-US")} tokens for the comparison._`);
  return out.join("\n") + "\n";
}
