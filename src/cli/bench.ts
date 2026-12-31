import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { applySite, sample, type Site } from "../bench/mutate.js";
import { changedPages, login, snapshot, type PageChange, type Pages } from "../bench/html.js";
import type { Report } from "../report/report.js";

/**
 * Bug-catch benchmark: plant one small bug at a time in a throwaway copy of DVinyl, run
 * qa:check on it, and count how many bugs are caught.
 *
 *   npm run bench -- setup    clone the app, start it on :3399, seed it, sample the bugs
 *   npm run bench -- baseline jev|haiku      record that judge's own baseline
 *   npm run bench -- run jev|haiku [ids...]  check every planted bug (resumes; done ones are kept)
 *   npm run bench -- down     stop and delete the throwaway instance
 *
 * The developer's checkout and running instances are never touched: own clone, compose
 * project, port and database. Whether a bug changes any page is decided by comparing plain
 * HTML (bench/html.ts), before and independently of auto-tester.
 */
const TOOL = resolve(import.meta.dirname, "../..");
const ROOT = join(TOOL, "test-projects/bench");
const APP = join(ROOT, "app");
const PROJECT = "autotester-bench";
const PORT = 3399;
const BASE_URL = `http://localhost:${PORT}`;
const SEED = 20261221;
const PER_OPERATOR = 2;
const JUDGES = {
  jev: { provider: "typesafe", model: "jev-1.13.0", concurrency: 8 },
  haiku: { provider: "claude-code", model: "claude-haiku-5-5", concurrency: 6 },
} as const;
type JudgeName = keyof typeof JUDGES;

const SOURCES = /^(app\.ts|(routes|core|controllers|middleware|utils|plugins|views)\/.*\.(ts|ejs))$/;

interface PlannedBug extends Site {
  id: string;
  diff: string;
}
interface Plan {
  base: string;
  seed: number;
  bugs: PlannedBug[];
}
interface Truth {
  appStarted: boolean;
  loginWorks: boolean;
  pages: PageChange[];
}

const sh = (cmd: string, args: string[], cwd = TOOL, input?: Buffer) => execFileSync(cmd, args, { cwd, input, maxBuffer: 1 << 28, stdio: ["pipe", "pipe", "pipe"] });
const git = (...args: string[]) => sh("git", ["-C", APP, ...args]).toString();
const compose = (args: string[], input?: Buffer) => sh("docker", ["compose", "-p", PROJECT, "-f", "docker-compose.yml", "-f", join(ROOT, "ports.yml"), ...args], APP, input);
const readJson = <T>(p: string): T => JSON.parse(readFileSync(p, "utf8")) as T;
const writeJson = (p: string, v: unknown) => writeFileSync(p, JSON.stringify(v, null, 2) + "\n");
const configOf = (j: JudgeName) => join(ROOT, j, "autotester.config.json");
const tool = (script: string, args: string[]) => {
  const r = spawnSync(process.execPath, ["--env-file-if-exists=.env", "--import", "tsx", `src/cli/${script}.ts`, ...args], { cwd: TOOL, encoding: "utf8", maxBuffer: 1 << 28 });
  return { code: r.status, out: r.stdout + r.stderr };
};

async function waitUp(seconds: number): Promise<boolean> {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; ) {
    try {
      await fetch(`${BASE_URL}/login`, { signal: AbortSignal.timeout(5000), redirect: "manual" });
      return true;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  return false;
}

/** Build the current checkout and start it on the seeded data, whatever the last version did to it. */
async function start(restore: boolean): Promise<boolean> {
  compose(["build", "--quiet", "dvinyl-app"]);
  if (restore) {
    compose(["up", "-d", "mongodb"]); // stopped between sessions
    compose(["stop", "-t", "2", "dvinyl-app"]);
    const seed = readFileSync(join(ROOT, "seed.archive.gz"));
    for (let tries = 1; ; tries++) {
      try {
        compose(["exec", "-T", "mongodb", "mongorestore", "--quiet", "--drop", "--gzip", "--archive"], seed);
        break;
      } catch (err) {
        if (tries === 10) throw err; // a database that has just started refuses connections for a moment
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }
  compose(["up", "-d"]);
  return waitUp(45);
}

async function setup() {
  if (existsSync(ROOT)) throw new Error(`${ROOT} exists; run "bench down" and remove it to start over`);
  mkdirSync(ROOT, { recursive: true });
  // HEAD only: the developer's uncommitted changes stay out
  sh("git", ["clone", "--quiet", "--no-hardlinks", join(TOOL, "test-projects/DVinyl"), APP]);
  git("config", "user.name", "bench");
  git("config", "user.email", "bench@example.test");
  const base = git("rev-parse", "HEAD").trim();

  const secret = () => randomBytes(32).toString("hex");
  writeFileSync(join(APP, ".env"), `MONGODB_URL=mongodb://mongodb:27017/dvinyl\nPASSJWT=${secret()}\nSESSION_SECRET=${secret()}\nPROD=false\nVINYL_PORT=3099\nBASE_URL=\n`);
  writeFileSync(
    join(ROOT, "ports.yml"),
    `services:\n  dvinyl-app:\n    container_name: ${PROJECT}_app\n    restart: "no"\n    ports: !override\n      - "127.0.0.1:${PORT}:3099"\n    volumes: !override\n      - uploads:/app/public/uploads\n  mongodb:\n    container_name: ${PROJECT}_db\n    restart: "no"\n    volumes: !override\n      - mongo:/data/db\nvolumes:\n  uploads:\n  mongo:\n`,
  );
  const example = readJson<any>(join(TOOL, "examples/dvinyl-qa.config.json"));
  for (const [name, jev] of Object.entries(JUDGES)) {
    const dir = join(ROOT, name);
    mkdirSync(join(dir, "mindmap"), { recursive: true });
    cpSync(join(TOOL, "examples/.autotester/mindmap/dvinyl/mindmap.json"), join(dir, "mindmap/mindmap.json"));
    writeJson(join(dir, "autotester.config.json"), {
      ...example,
      appRoot: "../app",
      env: { baseUrl: BASE_URL },
      jev,
      store: { backend: "committed-file", dir: "mindmap" },
      qa: { ...example.qa, runsDir: "runs", seed: { ...example.qa.seed, file: "../../../examples/fixtures/dvinyl-qa.json" } },
    });
  }

  const files = git("ls-files").split("\n").filter((f) => SOURCES.test(f) && !f.endsWith(".d.ts"));
  const sources = new Map(files.map((f) => [f, readFileSync(join(APP, f), "utf8")]));
  const bugs = sample(sources, SEED, PER_OPERATOR).map((s, i): PlannedBug => {
    writeFileSync(join(APP, s.file), applySite(sources.get(s.file)!, s));
    const diff = git("diff", "-U2");
    git("checkout", "--quiet", "--", s.file);
    return { ...s, id: `b${String(i + 1).padStart(2, "0")}`, diff };
  });
  writeJson(join(ROOT, "plan.json"), { base, seed: SEED, bugs } satisfies Plan);
  console.log(`[bench] ${bugs.length} bugs sampled from ${files.length} files at ${base.slice(0, 7)} (seed ${SEED})`);

  if (!(await start(false))) throw new Error("the unchanged app did not start");
  const seeded = tool("qa-seed", [configOf("jev")]);
  if (seeded.code !== 0) throw new Error(seeded.out);
  writeFileSync(join(ROOT, "seed.archive.gz"), compose(["exec", "-T", "mongodb", "mongodump", "--quiet", "--db", "dvinyl", "--gzip", "--archive"]));
  console.log("[bench] app started and seeded");
}

async function baseline(judge: JudgeName) {
  git("checkout", "--quiet", "--force", readJson<Plan>(join(ROOT, "plan.json")).base);
  if (!(await start(true))) throw new Error("the unchanged app did not start");
  const t = Date.now();
  for (const script of ["bootstrap", "qa-baseline"]) {
    const r = tool(script, [configOf(judge)]);
    writeFileSync(join(ROOT, judge, `${script}.log`), r.out);
    if (r.code !== 0) throw new Error(`${script} failed:\n${r.out.slice(-1500)}`);
    console.log(r.out.split("\n").filter((l) => /logged in|visiting|texts:|map assertions|Jev:/.test(l)).join("\n"));
  }
  console.log(`[bench] ${judge} baseline took ${Math.round((Date.now() - t) / 1000)}s`);
}

/** Every concrete page the baseline could open. */
function pagePaths(judge: JudgeName): string[] {
  const map = readJson<{ nodes: { observed?: { status: string; path?: string } }[] }>(join(ROOT, judge, "mindmap/mindmap.json"));
  return [...new Set(map.nodes.flatMap((n) => (n.observed?.status === "reachable" && n.observed.path ? [n.observed.path] : [])))].sort();
}

async function run(judge: JudgeName, only: string[]) {
  const plan = readJson<Plan>(join(ROOT, "plan.json"));
  const auth = readJson<any>(configOf(judge)).auth;
  const results = join(ROOT, `results-${judge}.jsonl`);
  const done = new Set(existsSync(results) ? readFileSync(results, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).id) : []);
  const truthFile = join(ROOT, "truth.json");
  const truth: Record<string, Truth> = existsSync(truthFile) ? readJson(truthFile) : {};
  const paths = pagePaths(judge);
  const todo = plan.bugs.filter((b) => !done.has(b.id) && (!only.length || only.includes(b.id)));
  if (!todo.length) return console.log("[bench] nothing to do");

  let base: Pages | undefined;
  let baseCookie = "";
  if (todo.some((b) => !truth[b.id])) {
    git("checkout", "--quiet", "--force", plan.base);
    if (!(await start(true))) throw new Error("the unchanged app did not start");
    baseCookie = await login(BASE_URL, auth.loginPath, auth.fields);
    base = await snapshot(BASE_URL, paths, baseCookie);
    const self = changedPages(base, await snapshot(BASE_URL, paths, baseCookie), await snapshot(BASE_URL, paths, baseCookie));
    // the comparison must be silent on the unchanged app, or it cannot be ground truth
    if (self.length) throw new Error(`page comparison is noisy on the unchanged app: ${JSON.stringify(self).slice(0, 800)}`);
  }

  for (const bug of todo) {
    git("checkout", "--quiet", "--force", plan.base);
    const file = join(APP, bug.file);
    writeFileSync(file, applySite(readFileSync(file, "utf8"), bug));
    // a neutral message: nothing may hint that this is a planted bug
    git("commit", "--quiet", "--no-gpg-sign", "-am", "update");
    const head = git("rev-parse", "HEAD").trim();
    const appStarted = await start(true);

    if (!truth[bug.id]) {
      let loginWorks = appStarted;
      let cookie = baseCookie;
      if (appStarted) {
        try {
          cookie = await login(BASE_URL, auth.loginPath, auth.fields);
        } catch {
          loginWorks = false;
        }
      }
      const pages = appStarted ? changedPages(base!, await snapshot(BASE_URL, paths, cookie), await snapshot(BASE_URL, paths, cookie)) : [];
      truth[bug.id] = { appStarted, loginWorks, pages };
      writeJson(truthFile, truth);
    }

    const t = Date.now();
    const r = tool("qa-check", [configOf(judge), `${plan.base}..${head}`]);
    const seconds = Math.round((Date.now() - t) / 1000);
    writeFileSync(join(ROOT, judge, `${bug.id}.log`), r.out);
    const at = r.out.match(/report -> .*?([^\s]+)report\.md/)?.[1];
    const report = at ? readJson<Report>(join(at, "report.json")) : undefined;
    const row = {
      id: bug.id,
      verdict: report?.verdict ?? "crashed",
      candidates: report?.summary.candidates,
      affected: report?.summary.affected,
      tested: report?.summary.tested,
      requests: report?.jev.requests,
      tokens: report?.jev.tokens,
      seconds,
      flows: report?.flows.map((f) => ({ route: f.route, path: f.path, outcome: f.outcome, why: f.notTestedReason, findings: f.findings.map((x) => `${x.kind} sev${x.severity} ${x.reproduced}: ${x.actual}`.slice(0, 200)) })),
      evidence: at,
    };
    appendFileSync(results, JSON.stringify(row) + "\n");
    const seen = truth[bug.id]!;
    console.log(`[bench] ${bug.id} ${bug.operator.padEnd(20)} ${bug.file}:${bug.line}  pages changed ${seen.appStarted ? seen.pages.length : "app down"}  -> ${row.verdict}  (${row.candidates ?? "-"} linked, ${row.tested ?? "-"} tested, ${row.tokens ?? "-"} tokens, ${seconds}s)`);
  }
}

async function main() {
  const [command, judge, ...rest] = process.argv.slice(2);
  if (command === "setup") return setup();
  if (command === "down") return void compose(["down", "-v"]);
  if ((command === "baseline" || command === "run") && (judge === "jev" || judge === "haiku")) return command === "run" ? run(judge, rest) : baseline(judge);
  console.error("usage: npm run bench -- setup | baseline jev|haiku | run jev|haiku [ids...] | down");
  process.exit(2);
}

main().catch((err) => {
  console.error("[bench] failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
