/**
 * Makes the set: plants bugs, keeps those that a request can really show, and stores each as a
 * commit in the app's clone.
 *   node --import tsx make.mjs <clone> <base> <out folder> <dev|final> [ui]
 * "alone": the bug is the whole change. "inside": the bug sits in the lines of a real commit of
 * the project, so the check has to find it among wanted changes. Each such commit is also kept
 * without the bug: whatever the check calls wrong there is a possible false alarm.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as server from "./plant.mjs";
import * as pages from "./plant-ui.mjs";
import { compare, trace, up, down } from "./lab.mjs";

const [repo, base, out, part] = [resolve(process.argv[2]), process.argv[3], resolve(process.argv[4]), process.argv[5]];
const UI = process.argv[6] === "ui"; // bugs in the pages instead of the code behind the endpoints
const { apply, draw } = server;
const { sites, harmless } = UI ? pages : server;
const SEED = { dev: 20261227, final: 77120412 }[part] + (UI ? 5 : 0);
const [ALONE, INSIDE] = UI ? [40, 60] : [60, 90];
const WORKERS = 6;
const fixture = resolve("examples/fixtures/dvinyl-qa.json");
const git = (args, o = {}) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 1 << 28, ...o });
const SERVER = UI ? /^(views|plugins)\/.*\.ejs$/ : /^(routes|core|controllers|middleware|models|utils|plugins)\/.*\.ts$/;
const NOT = /oidc/i; // needs a sign-in provider, which the lab does not have
mkdirSync(out, { recursive: true });

const cache = new Map();
const text = (commit, f) => {
  const k = `${commit}:${f}`;
  if (!cache.has(k)) cache.set(k, git(["show", k]));
  return cache.get(k);
};
const hash = (s) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);

function commitWith(parent, tree, files, message) {
  const env = { ...process.env, GIT_INDEX_FILE: `${out}/index.tmp`, GIT_AUTHOR_NAME: "dev", GIT_AUTHOR_EMAIL: "dev@example.test", GIT_COMMITTER_NAME: "dev", GIT_COMMITTER_EMAIL: "dev@example.test" };
  git(["read-tree", tree], { env });
  for (const [f, s] of Object.entries(files)) {
    const blob = git(["hash-object", "-w", "--stdin"], { input: s }).trim();
    git(["update-index", "--cacheinfo", `100644,${blob},${f}`], { env });
  }
  const t = git(["write-tree"], { env }).trim();
  rmSync(`${out}/index.tmp`);
  return git(["commit-tree", t, "-p", parent, "-m", message], { env }).trim();
}

// bugs on their own
const files = git(["ls-tree", "-r", "--name-only", base]).split("\n").filter((f) => SERVER.test(f) && !NOT.test(f));
const alone = draw(files.flatMap((f) => sites(f, text(base, f))), (s) => text(base, s.file), SEED, ALONE).map((s) => ({ tier: "alone", at: base, parent: base, message: "update", ...s }));

// bugs inside real commits; half of the commits are for development, the other half for the final measurement
const commits = git(["log", "--no-merges", "-150", "--format=%H", base]).trim().split("\n").filter((c) => (hash(c) % 2 === 0) === (part === "dev"));
const inside = [];
for (const c of commits) {
  const changed = new Map();
  let f;
  for (const l of git(["diff", "-U0", `${c}^`, c, "--", UI ? "*.ejs" : "*.ts"]).split("\n")) {
    if (l.startsWith("+++ ")) f = l.slice(6);
    const m = /^@@ .* \+(\d+)(?:,(\d+))? @@/.exec(l);
    if (m && SERVER.test(f) && !NOT.test(f)) (changed.get(f) ?? changed.set(f, []).get(f)).push([+m[1], +m[1] + +(m[2] ?? 1) - 1]);
  }
  for (const [file, ranges] of changed) for (const s of sites(file, text(c, file))) if (ranges.some(([a, b]) => s.line >= a && s.last <= b + 1)) inside.push({ tier: "inside", at: c, parent: git(["rev-parse", `${c}^`]).trim(), ...s });
}
const drawn = draw(inside, (s) => text(s.at, s.file), SEED + 1, INSIDE, 4, (s) => s.at).map((s) => ({ ...s, message: git(["log", "-1", "--format=%B", s.at]).trim() }));

const same = draw(files.flatMap((f) => harmless(f, text(base, f))), (s) => text(base, s.file), SEED + 2, 12, 1).map((s) => ({ tier: "harmless", at: base, parent: base, message: "refactor", ...s }));

const all = [...alone, ...drawn, ...same];
console.log(`${alone.length} alone, ${drawn.length} inside ${new Set(drawn.map((s) => s.at)).size} commits, ${same.length} harmless`);

await up(WORKERS, fixture);
const jobs = [];
const cleanOf = new Map();
mkdirSync(`${out}/clean`, { recursive: true });
for (const c of new Set(all.map((s) => s.at)))
  jobs.push(async (w) => {
    const f = `${out}/clean/${c}.json`;
    if (!existsSync(f)) writeFileSync(f, JSON.stringify(await trace(w, repo, c)));
    cleanOf.set(c, JSON.parse(readFileSync(f, "utf8")));
  });
const work = async (list) => {
  const q = [...list];
  await Promise.all(Array.from({ length: WORKERS }, async (_, w) => { for (let j; (j = q.shift()); ) await j(w); }));
};
const t0 = Date.now();
const say = (m) => console.log(`${((Date.now() - t0) / 1000).toFixed(0)} s  ${m}`);
await work(jobs);
for (const [c, r] of cleanOf) if (!r.started) say(`commit ${c.slice(0, 7)} does not start here: ${r.log.trim().split("\n").at(-1)}`);
say(`${cleanOf.size} clean versions recorded`);

const kept = [];
let n = 0;
await work(all.map((s) => async (w) => {
  const clean = cleanOf.get(s.at);
  if (!clean.started) return;
  const src = text(s.at, s.file);
  let bad = await trace(w, repo, s.at, { [s.file]: apply(src, s) }).catch((e) => ({ started: false, log: String(e), rows: [] }));
  const diff = bad.started ? compare(clean.rows, bad.rows) : [];
  s.starts = bad.started;
  s.shown = diff;
  if (++n % 20 === 0) say(`${n} of ${all.length} tried`);
}));
await down();
let i = 0;
for (const s of all) {
  if (s.shown === undefined) continue;
  const src = text(s.at, s.file);
  const id = `${UI ? "u" : ""}${part[0]}${String(++i).padStart(3, "0")}`;
  const head = commitWith(s.parent, s.at, { [s.file]: apply(src, s) }, s.message);
  kept.push({ id, ...s, head, was: src.slice(s.start, s.end), code: src.split("\n").slice(s.line - 1, s.last).join("\n").slice(0, 400) });
}
for (const c of new Set(kept.filter((k) => k.tier === "inside" && k.shown.length).map((k) => k.at))) kept.push({ id: `${UI ? "u" : ""}${part[0]}c${c.slice(0, 6)}`, tier: "clean", at: c, parent: git(["rev-parse", `${c}^`]).trim(), head: c, message: git(["log", "-1", "--format=%B", c]).trim(), shown: [] });
writeFileSync(`${out}/plan-${UI ? "ui-" : ""}${part}.json`, JSON.stringify(kept, null, 1));
const c = (t, f) => kept.filter((k) => k.tier === t && f(k)).length;
for (const t of ["alone", "inside", "harmless"]) say(`${t}: ${c(t, () => true)} tried, ${c(t, (k) => k.shown.length)} shown by a request, ${c(t, (k) => !k.starts)} stop the app at start`);
say(`${c("clean", () => true)} clean commits kept for false alarms`);
