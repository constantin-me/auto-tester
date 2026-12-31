import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { defaultAsk } from "../codemap/ask.js";
import { buildMap, loadMap, saveMap } from "../codemap/build.js";
import { compare, reach, sideOf } from "../codemap/check.js";
import { closeReading } from "../codemap/close.js";
import { removedUnused } from "../codemap/removed.js";
import { evidence, runTests, testsOfUnits, type TestEvidence } from "../codemap/tests.js";
import { entryKey } from "../codemap/impact.js";
import { fileOf, forwards } from "../codemap/links.js";
import { changes, commitOf, mergeBase } from "../codemap/repo.js";
import { toMarkdown, type CheckReport } from "../codemap/report.js";

/**
 * Check a pull request against the map. No configuration.
 *   npm run check -- <repo> <base> <head> [--map <file>] [--about <file>] [--out <folder>]
 *     [--tests "<command>"] [--test-files tests,pytest.ini]
 * With a test command, the head's tests run on both versions, in copies, and are connected to the
 * map by what they execute. The command writes its results to $AUTOTESTER_OUT, see tests.ts.
 * A missing or old map is brought up to date first. Exit code: 0 = the check ran (whatever it
 * found), 1 = it did not run to the end. A broken check never looks like a clean one.
 */
const argv = process.argv.slice(2);
const option = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv.splice(i, 2)[1] : undefined;
};
const mapArg = option("--map");
const aboutArg = option("--about");
const outArg = option("--out");
const testsArg = option("--tests");
const testFiles = (option("--test-files") ?? "").split(",").map((f) => f.trim()).filter(Boolean);
const [repoArg, baseRef, headRef] = argv;
if (!repoArg || !baseRef || !headRef) {
  console.error("usage: npm run check -- <path-to-git-repo> <base> <head> [--map <file>] [--about <file with the PR text>] [--out <folder>] [--tests <command>] [--test-files <paths>]");
  process.exit(2);
}

const started = Date.now();
const repo = resolve(repoArg);
const mapFile = resolve(mapArg ?? `${repo}/.autotester/codemap.json`);
const outDir = resolve(outArg ?? `${repo}/.autotester/check`);
const { ask, via } = defaultAsk();
const step = (msg: string) => console.log(`[check] ${((Date.now() - started) / 1000).toFixed(1)} s  ${msg}`);

const base = mergeBase(repo, baseRef, headRef);
const head = commitOf(repo, headRef);
const diff = changes(repo, base, head);
step(`${diff.length} changed files, via ${via}`);

const stored = loadMap(mapFile);
const b = await buildMap(repo, base, stored, ask);
if (b.stats.read) saveMap(mapFile, b.map);
// a pull request is often checked again after a small push
const headFile = `${outDir}/head-map.json`;
const h = await buildMap(repo, head, b.map, ask, { also: loadMap(headFile) });
saveMap(headFile, h.map);
for (const { stats: s, map } of [b, h]) {
  if (s.failed.length) throw new Error(`the map is not complete, these files could not be read:\n${s.failed.map((f) => `  ${f}: ${map.unread[f]}`).join("\n")}`);
}
step(`map ready: ${b.stats.read + h.stats.read} files read, ${h.stats.reused} reused`);

const [baseSide, headSide] = [sideOf(repo, b.map), sideOf(repo, h.map)];
const [baseText, baseLinks, headText, headLinks] = [baseSide.text, baseSide.links, headSide.text, headSide.links];
const impact = reach(baseSide, headSide, diff);
step(`${impact.changed.length} changed parts reach ${impact.reached.length} entries`);

const removed = removedUnused(repo, b.map, h.map, baseLinks, diff, baseText, headText);
step(`${removed.length} removed parts that nothing used`);

let tests: TestEvidence | undefined;
if (testsArg) {
  const [before, after] = await Promise.all([base, head].map((c) => runTests(repo, c, testsArg, testFiles, head)));
  const ofBase = testsOfUnits(b.map, baseLinks, baseText, before!.coverage);
  b.map.tests = { commit: base, of: ofBase };
  saveMap(mapFile, b.map);
  // a list of exports runs nothing, so no test can be missing for it
  const units = new Map([[b.map, baseText] as const, [h.map, headText] as const].flatMap(([m, text]) => Object.values(m.files).flatMap((f) => f.units.filter((u) => !forwards((text(fileOf(u.id)) ?? "").split("\n").slice(u.start - 1, u.end).join("\n"))).map((u) => [u.id, u] as const))));
  tests = evidence(impact.changed.flatMap((id) => units.get(id) ?? []), ofBase, testsOfUnits(h.map, headLinks, headText, after!.coverage), before!.outcomes, after!.outcomes, testFiles);
  step(`tests ran on both versions: ${tests.changed.length} different results, ${tests.parts.filter((p) => p.tests.length).length} of ${tests.parts.length} changed parts that can run are run by a test`);
}

const about = aboutArg ? readFileSync(aboutArg, "utf8") : "";
const compared = await compare(repo, baseSide, headSide, ask, { about, testFiles });
if (compared.parts > 1) step(`the change was large: compared in ${compared.parts} parts`);
// a second reading: every answer of a changed endpoint next to its neighbours, and a verdict on what is in doubt
const second = await closeReading(baseSide, headSide, compared.diff, compared.review.findings, ask, { about, read: false, ways: true });
const result = { ...compared.review, findings: second.findings, inputTokens: compared.review.inputTokens + second.inputTokens, outputTokens: compared.review.outputTokens + second.outputTokens };
step(`${result.findings.length} differences, ${result.findings.filter((f) => f.check === "refuted").length} refuted`);

const report: CheckReport = {
  repo,
  base,
  head,
  files: diff.length,
  impact,
  review: result,
  removed,
  tests,
  // both versions, as in `impact`: a removed page counts too
  entriesTotal: new Set([b.map, h.map].flatMap((m) => Object.values(m.files).flatMap((f) => f.units.filter((u) => u.entry).map(entryKey)))).size,
  filesRead: b.stats.read + h.stats.read,
  seconds: Math.round((Date.now() - started) / 1000),
};
mkdirSync(outDir, { recursive: true });
writeFileSync(`${outDir}/report.json`, JSON.stringify(report, null, 2) + "\n");
writeFileSync(`${outDir}/report.md`, toMarkdown(report));
console.log("\n" + toMarkdown(report));
step(`wrote ${outDir}/report.md and report.json`);
