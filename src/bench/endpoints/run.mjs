/**
 * Runs the mind map check on the planted bugs. Every answer is saved, so a stopped run goes on.
 *   node --import tsx run.mjs <clone> <plan.json> <results.jsonl> [how many at a time]
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { defaultAsk, pool } from "../../codemap/ask.ts";
import { changes } from "../../codemap/repo.ts";
import { compare, reach, sideOf } from "../../codemap/check.ts";
import { chunksOf, closeReading } from "../../codemap/close.ts";
import { liveCheck } from "../../codemap/live.ts";
import { down, scenarios, toolSeed, up } from "./lab.mjs";
import { Maps } from "./maps.mjs";

delete process.env.ANTHROPIC_API_KEY; // the local login, never paid API use
const [repo, plan, out] = process.argv.slice(2, 5).map((p) => resolve(p));
const { ask, via } = defaultAsk();
const maps = new Maps(repo, `${dirname(plan)}/maps`, ask);
const done = new Set(existsSync(out) ? readFileSync(out, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => !r.error).map((r) => r.id) : []);
const only = process.env.ONLY?.split(",");
const items = JSON.parse(readFileSync(plan, "utf8")).filter((k) => !done.has(k.id) && (!only || only.includes(k.id)) && (["clean", "harmless"].includes(k.tier) ? !k.shown.length : k.shown.length));
// SAMPLE=tier:count,...: a part of each tier, drawn by a hash of the id so that nobody chooses
if (process.env.SAMPLE) {
  const rank = (id) => createHash("sha256").update(id).digest("hex");
  const want = Object.fromEntries(process.env.SAMPLE.split(",").map((x) => x.split(":")));
  const all = JSON.parse(readFileSync(plan, "utf8")).filter((k) => (["clean", "harmless"].includes(k.tier) ? !k.shown.length : k.shown.length));
  const keep = new Set(Object.entries(want).flatMap(([tier, count]) => all.filter((k) => k.tier === tier).sort((a, b) => (rank(a.id) < rank(b.id) ? -1 : 1)).slice(0, Number(count)).map((k) => k.id)));
  items.splice(0, items.length, ...items.filter((k) => keep.has(k.id)));
}
console.log(`${items.length} to check, ${done.size} done, via ${via}`);

// FIRST=<results>: take the first reading from an earlier run, to compare only what comes after it
const saved = new Map(process.env.FIRST ? readFileSync(process.env.FIRST, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).map((r) => [r.id, r]) : []);
const again = (r, k) => ({ diff: changes(repo, k.parent, k.head), impact: { reached: r.reached.map((n) => ({ unit: { entry: { name: n } } })) }, review: { findings: structuredClone(r.first ?? r.findings), dropped: r.dropped, unchanged: r.unchanged, inputTokens: (r.firstTokens ?? r.tokens)[0], outputTokens: (r.firstTokens ?? r.tokens)[1] } });

// the versions without a planted bug first, one after the other: they share most of their files
const sides = new Map();
for (const c of new Set(items.flatMap((k) => [k.parent, k.at]))) {
  const r = await maps.of(c, undefined, 10);
  sides.set(c, sideOf(repo, r.map));
  if (r.stats.read) console.log(`map of ${c.slice(0, 7)}: ${r.stats.read} files read`);
}
// MODE=settle[,run][,ways][,close]: the steps after the first reading
const MODE = (process.env.MODE ?? "").split(",");
const many = Number(process.argv[5] ?? 6);
const free = Array.from({ length: many }, (_, i) => i);
let accounts = "", data = "";
if (MODE.includes("run")) {
  await up(many, resolve("examples/fixtures/dvinyl-qa.json"));
  const { seed } = await toolSeed(0);
  accounts = "- admin: administrator of the whole instance and of the collection\n- editor: member of the collection with the role editor\n- viewer: member of the collection with the role viewer\n- outsider: signed in, member of no collection\n- anon: not signed in";
  // one record of each kind in full, the others by id and name
  data = Object.entries(seed).map(([name, docs]) => {
    const kinds = new Map(docs.map((d) => [d.kind ?? "", d]));
    const plain = (d) => JSON.stringify(d).replace(/\{"\$(?:oid|date|numberInt|numberDouble)":("[^"]*"|\d+)\}/g, "$1").replace(/"password":"[^"]*",?/, "").slice(0, 1500);
    return `## ${name}: ${docs.length}\n${[...kinds.values()].map(plain).join("\n")}\nall: ${docs.map((d) => `${d._id.$oid} ${d.title ?? d.username ?? d.name ?? ""}${d.kind ? ` (${d.kind}${d.in_wishlist ? ", wishlist" : ""})` : ""}`).join("; ")}`;
  }).join("\n").slice(0, 14000);
}
const t0 = Date.now();
let n = 0;
let stopped = false;
await pool(items, many, async (k) => {
  if (stopped) return;
  const t = Date.now();
  let row;
  try {
    const base = sides.get(k.parent);
    const head = k.head === k.at ? sides.get(k.at) : sideOf(repo, (await maps.of(k.head, sides.get(k.at).map)).map);
    const r = saved.has(k.id) ? again(saved.get(k.id), k) : await compare(repo, base, head, ask, { about: k.tier === "inside" || k.tier === "clean" ? k.message : "" });
    let findings = r.review.findings;
    const first = structuredClone(findings); // what the check found before the new steps
    const firstTokens = [r.review.inputTokens, r.review.outputTokens];
    let extra;
    const about = k.tier === "inside" || k.tier === "clean" ? k.message : "";
    const spent = { first: r.review.inputTokens };
    let live;
    if (MODE.includes("run")) {
      const w = free.pop();
      try {
        const run = async (version, list) => { const x = await scenarios(w, repo, version === "old" ? k.parent : k.head, list); return { started: x.started, log: x.log ?? "", answers: x.rows }; };
        live = await liveCheck(chunksOf(base, head, r.diff), r.impact.full ?? reach(base, head, r.diff), head, { accounts, data, run }, findings.length, ask, about);
      } finally { free.push(w); }
      spent.run = live.inputTokens;
    }
    if (MODE.includes("settle") || MODE.includes("close")) {
      extra = await closeReading(base, head, r.diff, findings, ask, { about, read: MODE.includes("close"), ways: MODE.includes("ways"), seen: live?.findings });
      findings = extra.findings;
      spent.settle = extra.inputTokens;
    } else findings = [...findings, ...(live?.findings ?? [])];
    for (const x of [live, extra]) if (x) { r.review.inputTokens += x.inputTokens; r.review.outputTokens += x.outputTokens; }
    row = { id: k.id, tier: k.tier, spent, live: live && { scenarios: live.scenarios, steps: live.steps, differing: live.differing, notes: live.notes, ids: live.findings.map((f) => f.title) }, findings, first, firstTokens, dropped: r.review.dropped, unchanged: r.review.unchanged, reached: r.impact.reached.map((x) => x.unit.entry.name), tokens: [r.review.inputTokens, r.review.outputTokens], seconds: Math.round((Date.now() - t) / 1000) };
  } catch (e) {
    row = { id: k.id, tier: k.tier, error: String(e?.message ?? e).slice(0, 400) };
    if (/hit your .*limit/.test(row.error)) stopped = true; // the rest waits for the next run
  }
  writeFileSync(out, JSON.stringify(row) + "\n", { flag: "a" });
  console.log(`${Math.round((Date.now() - t0) / 1000)} s  ${++n}/${items.length} ${k.id} ${row.error ? "FAILED " + row.error : `${row.findings.length} findings, ${row.findings.filter((f) => f.intent === "looks wrong" && f.check !== "refuted").length} look wrong`}`);
});
if (MODE.includes("run")) await down();
