/**
 * Caught = a finding describes the planted bug, calls it wrong, and was not refuted. Which finding
 * describes the bug is decided by a separate reader that sees the edit; its answers are kept.
 *   node --import tsx score.mjs <plan.json> <results.jsonl>
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { z } from "zod/v4";
import { defaultAsk, pool } from "../../codemap/ask.ts";

delete process.env.ANTHROPIC_API_KEY;
const [planFile, file] = process.argv.slice(2);
const plan = new Map(JSON.parse(readFileSync(planFile, "utf8")).map((k) => [k.id, k]));
const rows = [...new Map(readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).map((r) => [r.id, r])).values()];
const { ask } = defaultAsk();
const OLD = process.argv.includes("--first"); // score what the check found before the new steps
if (OLD) for (const r of rows) if (r.first) [r.findings, r.tokens] = [r.first, r.firstTokens];
const cacheFile = `${file}${OLD ? ".first" : ""}.match.json`;
const cache = existsSync(cacheFile) ? JSON.parse(readFileSync(cacheFile, "utf8")) : {};
const Match = z.object({ ids: z.array(z.string()).describe("ids of the findings that describe this edit or its direct effect; empty when none does") });
const isBug = (r) => ["alone", "inside", "ui"].includes(r.tier);
await pool(rows.filter((r) => isBug(r) && !r.error && r.findings.length && !cache[r.id]), 10, async (r) => {
  const k = plan.get(r.id);
  const edit = `${k.file}:${k.line}\nold text: ${k.was || "(nothing)"}\nnew text: ${k.text || "(removed)"}\nthe lines before the edit:\n${k.code ?? k.diff}\nwhat a caller sees change: ${JSON.stringify(k.shown.slice(0, 3)).slice(0, 1500)}`;
  const a = await ask({ model: "claude-sonnet-5-6", effort: "low", system: "A bug was planted in a code change. A tool listed findings about the whole change. Say which findings describe the planted edit or its direct effect. A finding about another part of the change does not count, even when it is in the same file.", user: `# Planted edit\n${edit}\n\n# Findings\n${r.findings.map((f) => `${f.id} ${f.file}:${f.line} ${f.title}\n  before: ${f.before}\n  after: ${f.after}`).join("\n")}`, schema: Match });
  cache[r.id] = a.value.ids;
  writeFileSync(cacheFile, JSON.stringify(cache));
});
const wrong = (f) => f.intent === "looks wrong" && f.check !== "refuted";
const table = {};
const missed = [];
for (const r of rows) {
  const t = (table[r.tier] ??= { runs: 0, failed: 0, caught: 0, listed: 0, extraWrong: 0, runsWithExtra: 0 });
  t.runs++;
  if (r.error) { t.failed++; continue; }
  const mine = r.findings.filter((f) => (cache[r.id] ?? []).includes(f.id));
  if (isBug(r)) {
    if (mine.some(wrong)) t.caught++;
    if (mine.some((f) => f.check !== "refuted")) t.listed++;
    if (!mine.some(wrong)) missed.push(`${r.id} ${r.tier} ${plan.get(r.id).kind} ${plan.get(r.id).file}:${plan.get(r.id).line} | ${mine.map((f) => `${f.title} [${f.intent}, ${f.check}]`).join("; ") || `not listed among ${r.findings.length}`}`);
  }
  const extra = r.findings.filter((f) => wrong(f) && !mine.includes(f));
  t.extraWrong += extra.length;
  if (extra.length) t.runsWithExtra++;
}
console.table(table);
console.log(`tokens in/out: ${rows.reduce((n, r) => n + (r.tokens?.[0] ?? 0), 0)} / ${rows.reduce((n, r) => n + (r.tokens?.[1] ?? 0), 0)}, median seconds ${rows.map((r) => r.seconds ?? 0).sort((a, b) => a - b)[rows.length >> 1]}`);
console.log("missed:\n" + missed.join("\n"));
if (process.argv.includes("--extra")) for (const r of rows) for (const f of r.findings ?? []) if (wrong(f) && !(cache[r.id] ?? []).includes(f.id)) console.log(`EXTRA ${r.id} ${r.tier} [${f.severity}] ${f.file}:${f.line} ${f.title}\n   ${f.why}`);
