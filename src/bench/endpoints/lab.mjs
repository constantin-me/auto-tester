/**
 * Runs versions of DVinyl in throwaway containers without internet, and records what every
 * request in trace.mjs answers and stores. Several pairs of app and database work side by side.
 */
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const IMAGE = "autotester-bench-dvinyl-app:latest";
const NET = "autotester-endpoints";
const run = (cmd, args, o = {}) => new Promise((ok, no) => execFile(cmd, args, { maxBuffer: 1 << 30, encoding: "buffer", ...o }, (e, out, err) => (e ? no(new Error(`${cmd} ${args.slice(0, 4).join(" ")}: ${err.toString().slice(-800)}`)) : ok(out))));
const docker = (...a) => run("docker", a);

// refused at once instead of waiting for a name lookup: the providers are out of reach on purpose
const HOSTS = ["api.discogs.com", "www.discogs.com", "api.hardcover.app", "api.themoviedb.org", "api.igdb.com", "id.twitch.tv", "rebrickable.com", "www.gravatar.com", "freeipapi.com", "openlibrary.org", "covers.openlibrary.org", "www.googleapis.com", "lrclib.net", "api.deezer.com", "itunes.apple.com", "musicbrainz.org", "api.lyrics.ovh", "api.upcitemdb.com", "image.tmdb.org"];
const names = (i) => [`${NET}-app-${i}`, `${NET}-db-${i}`];
export async function up(n, fixture) {
  await down();
  await docker("network", "create", "--internal", NET);
  await Promise.all(
    Array.from({ length: n }, async (_, i) => {
      const [app, db] = names(i);
      await docker("run", "-d", "--name", db, "--network", NET, "--tmpfs", "/data/db", "mongo:latest");
      const env = { MONGODB_URL: `mongodb://${db}:27017/trace`, PASSJWT: "throwaway-jwt-for-the-trace-only-0123456789", SESSION_SECRET: "throwaway-session-for-the-trace-only-0123456789", PROD: "false", DISCOGS_TOKEN: "none", TMDB_API_KEY: "none", HARDCOVER_API_KEY: "none", REBRICKABLE_API_KEY: "none", TWITCH_CLIENT_ID: "none", TWITCH_CLIENT_SECRET: "none", TZ: "UTC" };
      await docker("run", "-d", "--init", "--name", app, "--network", NET, ...HOSTS.flatMap((h) => ["--add-host", `${h}:127.0.0.1`]), "--entrypoint", "sleep", ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]), IMAGE, "infinity");
      await docker("exec", app, "mkdir", "-p", "/lab");
      for (const f of ["trace", "seed", "steps", "tool-seed"].map((x) => `${here}/${x}.mjs`)) await docker("cp", f, `${app}:/lab/`);
      await docker("cp", fixture, `${app}:/lab/fixture.json`);
      await docker("exec", app, "sh", "-c", "node /lab/seed.mjs /lab/fixture.json > /lab/seed.json; node /lab/tool-seed.mjs /lab/fixture.json > /lab/tool-seed.json");
    }),
  );
}
export async function down(n = 12) {
  await docker("rm", "-f", "-v", ...Array.from({ length: n }, (_, i) => names(i)).flat()).catch(() => {});
  await docker("network", "rm", NET).catch(() => {});
}

/** files: {path: new text} laid over the commit. Returns the trace's lines, or why the app did not start. */
export const trace = (i, repo, commit, files = {}) =>
  serve(i, repo, commit, files, async (app) => (await docker("exec", app, "node", "/lab/trace.mjs", "/lab/seed.json")).toString().trim().split("\n").map((l) => JSON.parse(l)));

/** Starts a version in pair i and does one thing with it. */
async function serve(i, repo, commit, files, use) {
  const [app, db] = names(i);
  const dir = mkdtempSync(join(tmpdir(), "lab-"));
  try {
    await run("git", ["-C", repo, "archive", "-o", `${dir}/src.tar`, commit]);
    for (const [p, text] of Object.entries(files)) {
      mkdirSync(dirname(`${dir}/over/${p}`), { recursive: true });
      writeFileSync(`${dir}/over/${p}`, text);
    }
    await docker("exec", app, "sh", "-c", "pkill -9 node; cd /app && find . -mindepth 1 -maxdepth 1 ! -name node_modules -exec rm -rf {} +");
    await docker("cp", `${dir}/src.tar`, `${app}:/lab/src.tar`);
    await docker("exec", app, "tar", "-xf", "/lab/src.tar", "-C", "/app");
    if (Object.keys(files).length) await docker("cp", `${dir}/over/.`, `${app}:/app/`);
    await docker("exec", db, "mongosh", "--quiet", "trace", "--eval", "db.dropDatabase()");
    await docker("exec", "-d", app, "sh", "-c", "cd /app && npx tsx app.ts > /lab/app.log 2>&1");
    const ready = await docker("exec", app, "sh", "-c", "for i in $(seq 60); do wget -q -O /dev/null http://127.0.0.1:3099/login 2>/dev/null && echo yes && exit; wget -S -q -O /dev/null http://127.0.0.1:3099/login 2>&1 | grep -q HTTP/ && echo yes && exit; sleep 0.5; done; echo no");
    if (!ready.toString().includes("yes")) return { started: false, log: (await docker("exec", app, "tail", "-5", "/lab/app.log")).toString(), rows: [] };
    return { started: true, rows: await use(app, dir) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
/** auto-tester's own requests against a version: what a project gives it is this data and these accounts */
export const scenarios = (i, repo, commit, list) =>
  serve(i, repo, commit, {}, async (app, dir) => {
    writeFileSync(`${dir}/scenarios.json`, JSON.stringify(list));
    await docker("cp", `${dir}/scenarios.json`, `${app}:/lab/scenarios.json`);
    return JSON.parse((await docker("exec", app, "node", "/lab/steps.mjs", "/lab/scenarios.json")).toString());
  });
export const toolSeed = async (i) => JSON.parse((await docker("exec", names(i)[0], "cat", "/lab/tool-seed.json")).toString());
export const log = async (i, n = 40) => (await docker("exec", names(i)[0], "tail", `-${n}`, "/lab/app.log")).toString();

/** what differs between two traces, per request; lines that already differ between the two runs of one version are noise */
export function compare(a, b) {
  const by = (rows) => {
    const m = new Map();
    for (const r of rows) (m.get(r.id) ?? m.set(r.id, []).get(r.id)).push([...r.head, ...r.body.map((l) => `| ${l}`), ...r.db.map((l) => `db ${l}`)]);
    return m;
  };
  const [x, y] = [by(a), by(b)];
  const out = [];
  for (const [id, runs] of x) {
    const other = y.get(id) ?? [];
    const always = (rs) => rs.map((r) => new Set(r)).reduce((s, r) => new Set([...s].filter((l) => r.has(l))));
    const ever = (rs) => new Set(rs.flat());
    if (!other.length) continue;
    const [seenA, seenB] = [ever(runs), ever(other)];
    const gone = [...always(runs)].filter((l) => !seenB.has(l));
    const came = [...always(other)].filter((l) => !seenA.has(l));
    if (gone.length || came.length) out.push({ id, gone: gone.slice(0, 12), came: came.slice(0, 12), n: gone.length + came.length });
  }
  return out;
}
