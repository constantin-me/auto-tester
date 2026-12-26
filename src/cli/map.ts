import { resolve } from "node:path";
import { defaultAsk } from "../codemap/ask.js";
import { buildMap, loadMap, saveMap } from "../codemap/build.js";

/**
 * Build or update the map of a repository. No configuration.
 *   npm run map -- <repo> [ref] [--out <file>]
 */
const argv = process.argv.slice(2);
const outAt = argv.indexOf("--out");
const out = outAt >= 0 ? argv.splice(outAt, 2)[1] : undefined;
const [repoArg, ref = "HEAD"] = argv;
if (!repoArg) {
  console.error("usage: npm run map -- <path-to-git-repo> [ref] [--out <file>]");
  process.exit(2);
}
const repo = resolve(repoArg);
const file = resolve(out ?? `${repo}/.autotester/codemap.json`);
const { ask, via } = defaultAsk();
const started = Date.now();
console.log(`[map] ${repo} at ${ref}, via ${via}`);

let last = 0;
const { map, stats } = await buildMap(repo, ref, loadMap(file), ask, {
  onFile: (partial, s) => {
    // keep the work of a stopped run
    if (Date.now() - last < 5000) return;
    last = Date.now();
    saveMap(file, partial);
    console.log(`[map] ${s.read + s.failed.length} of ${s.files - s.reused} files read`);
  },
});
saveMap(file, map);
const facts = Object.values(map.files);
const units = facts.flatMap((f) => f.units);
console.log(`[map] ${stats.read} files read, ${stats.reused} reused, ${stats.unread} not read, ${stats.failed.length} failed, in ${Math.round((Date.now() - started) / 1000)} s`);
console.log(`[map] ${units.length} parts, ${units.filter((u) => u.entry).length} entries, ${units.reduce((n, u) => n + u.behaviours.length, 0)} behaviours, ${facts.reduce((n, f) => n + f.rejected.length, 0)} claims rejected`);
console.log(`[map] tokens: ${stats.inputTokens} in, ${stats.outputTokens} out`);
console.log(`[map] wrote ${file}`);
for (const f of stats.failed) console.error(`[map] FAILED ${f}: ${map.unread[f]}`);
if (stats.failed.length) process.exitCode = 1;
