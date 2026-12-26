import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { fileOf, innermost, type Link } from "./links.js";
import { commitOf, git } from "./repo.js";
import type { CodeMap, Unit } from "./schema.js";

/**
 * Connects a project's own tests to the map: which test runs which part.
 *
 * The project gives one command. It runs in a copy of the repository and writes, into the folder
 * named by $AUTOTESTER_OUT, files that most test tools can already write:
 *   coverage.lcov  LCOV with the test's name in TN:, or
 *   coverage.json  the JSON of coverage.py with contexts
 *   junit.xml      optional: the result of each test
 * Only what a test really executed counts. An import or a name in a test file does not.
 */

/** test -> file -> lines it executed */
export type Coverage = Map<string, Map<string, Set<number>>>;
export type Outcome = "passed" | "failed" | "skipped";
export interface TestRun {
  coverage: Coverage;
  outcomes: Map<string, Outcome>;
}

const put = (c: Coverage, test: string, file: string, line: number) => {
  const files = c.get(test) ?? c.set(test, new Map()).get(test)!;
  (files.get(file) ?? files.set(file, new Set()).get(file)!).add(line);
};
/** Tools write absolute paths, or paths from the folder the command ran in. */
const within = (root: string, path: string) => posix.normalize(path.startsWith(root + "/") ? path.slice(root.length + 1) : path);

export function parseLcov(text: string, root = ""): Coverage {
  const out: Coverage = new Map();
  let test = "";
  let file = "";
  for (const line of text.split("\n")) {
    if (line.startsWith("TN:")) test = line.slice(3).trim();
    else if (line.startsWith("SF:")) file = within(root, line.slice(3).trim());
    else if (line.startsWith("DA:")) {
      const [n, hits] = line.slice(3).split(",").map(Number);
      if (test && hits! > 0) put(out, test, file, n!);
    }
  }
  return out;
}

export function parseCoveragePy(text: string, root = ""): Coverage {
  const out: Coverage = new Map();
  const files = (JSON.parse(text) as { files: Record<string, { contexts?: Record<string, string[]> }> }).files;
  for (const [path, f] of Object.entries(files))
    for (const [line, contexts] of Object.entries(f.contexts ?? {}))
      // pytest-cov adds the phase: "test_a|run"
      for (const c of contexts) if (c) put(out, c.replace(/\|\w+$/, ""), within(root, path), Number(line));
  return out;
}

export function parseJunit(xml: string): Map<string, Outcome> {
  const out = new Map<string, Outcome>();
  const text = (s = "") => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  for (const m of xml.matchAll(/<testcase\b((?:[^>"']|"[^"]*"|'[^']*')*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const at = (name: string) => text(m[1]!.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1]);
    const body = m[2] ?? "";
    out.set([at("classname"), at("name")].filter(Boolean).join(" "), /<(failure|error)\b/.test(body) ? "failed" : /<skipped\b/.test(body) ? "skipped" : "passed");
  }
  return out;
}

/**
 * Runs the tests on a commit, in a copy, so the repository itself is never touched.
 * `testFiles` are taken from `testsAt`: the same tests then run on both versions.
 */
export async function runTests(repo: string, commit: string, command: string, testFiles: string[], testsAt: string): Promise<TestRun> {
  const root = mkdtempSync(join(tmpdir(), "autotester-"));
  try {
    const dir = join(root, "code");
    const out = join(root, "out");
    mkdirSync(dir);
    mkdirSync(out);
    const unpack = (ref: string, paths: string[]) =>
      execFileSync("tar", ["-x", "-C", dir], { input: execFileSync("git", ["-C", repo, "archive", commitOf(repo, ref), "--", ...paths], { maxBuffer: 1 << 30 }) });
    unpack(commit, ["."]);
    if (testFiles.length) {
      for (const f of testFiles) rmSync(join(dir, posix.normalize(`/${f}`)), { recursive: true, force: true });
      const there = testFiles.filter((f) => git(repo, ["ls-tree", "--name-only", commitOf(repo, testsAt), "--", f]).trim());
      if (there.length) unpack(testsAt, there);
    }
    // a failing test makes the command fail; what it wrote decides whether it ran
    const { code, tail } = await new Promise<{ code: number | null; tail: string }>((done, fail) => {
      const child = spawn(command, { cwd: dir, shell: true, env: { ...process.env, AUTOTESTER_OUT: out }, stdio: ["ignore", "pipe", "pipe"] });
      let tail = "";
      const keep = (d: Buffer) => (tail = (tail + d).slice(-2000));
      child.stdout.on("data", keep);
      child.stderr.on("data", keep);
      child.on("error", fail);
      child.on("close", (code) => done({ code, tail }));
    });
    const read = (name: string) => (existsSync(join(out, name)) ? readFileSync(join(out, name), "utf8") : undefined);
    const lcov = read("coverage.lcov");
    const json = read("coverage.json");
    const coverage = lcov ? parseLcov(lcov, dir) : json ? parseCoveragePy(json, dir) : new Map();
    if (!coverage.size) throw new Error(`the test command (exit code ${code}) wrote no coverage per test to $AUTOTESTER_OUT/coverage.lcov or coverage.json:\n${tail}`);
    return { coverage, outcomes: parseJunit(read("junit.xml") ?? "") };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const RUNS = new Set(["function", "route", "script"]);
/** Kinds for which "no test runs it" means something; not a list of exports or a style. */
const TESTABLE = new Set([...RUNS, "class", "data"]);

/**
 * Which tests run each part. The line that declares a function runs when its file is loaded, so
 * only the lines after it show that something called it. A part that is no function (a constant,
 * a table) counts as run by the tests of the parts that use it.
 */
export function testsOfUnits(map: CodeMap, links: Link[], textOf: (path: string) => string | undefined, coverage: Coverage): Record<string, string[]> {
  const direct = new Map<string, Set<string>>();
  const bodies = new Map<string, { units: Unit[]; from: Map<string, number> }>();
  for (const [path, f] of Object.entries(map.files)) {
    const lines = (textOf(path) ?? "").split("\n");
    const from = new Map(
      f.units.map((u) => {
        const name = u.name.split(".").pop()!;
        let at = Math.max(u.start, u.start + lines.slice(u.start - 1, u.end).findIndex((l) => l.includes(name)));
        // the parameters run at load time too, when they stand on lines of their own
        for (let depth = 0; at <= u.end; at++) {
          for (const c of lines[at - 1] ?? "") depth += c === "(" ? 1 : c === ")" ? -1 : 0;
          if (depth <= 0) break;
        }
        return [u.id, at < u.end ? at + 1 : u.start] as const;
      }),
    );
    bodies.set(path, { units: f.units, from });
  }
  for (const [test, files] of coverage)
    for (const [path, lines] of files) {
      const file = bodies.get(path);
      if (!file) continue;
      for (const line of lines) {
        const u = innermost(file.units, line);
        if (u && RUNS.has(u.kind) && line >= file.from.get(u.id)!) (direct.get(u.id) ?? direct.set(u.id, new Set()).get(u.id)!).add(test);
      }
    }
  const out: Record<string, string[]> = {};
  for (const f of Object.values(map.files))
    for (const u of f.units) {
      const tests = new Set(direct.get(u.id));
      if (!RUNS.has(u.kind)) {
        for (const l of links) if (l.to === u.id) for (const t of direct.get(l.from) ?? []) tests.add(t);
        for (const x of f.units) if (x !== u && x.start >= u.start && x.end <= u.end) for (const t of direct.get(x.id) ?? []) tests.add(t);
      }
      if (tests.size) out[u.id] = [...tests].sort();
    }
  return out;
}

export interface TestEvidence {
  /** changed parts and the tests that run them, in either version */
  parts: { id: string; tests: string[] }[];
  /** the same test, a different result; `undefined` when it did not run there */
  changed: { test: string; before?: Outcome; after?: Outcome }[];
  passed: number;
  total: number;
}

export const isTestFile = (path: string, testFiles: string[]) => testFiles.some((f) => path === f || path.startsWith(f.replace(/\/$/, "") + "/"));

export function evidence(units: Unit[], base: Record<string, string[]>, head: Record<string, string[]>, before: Map<string, Outcome>, after: Map<string, Outcome>, testFiles: string[]): TestEvidence {
  const all = [...new Set([...before.keys(), ...after.keys()])];
  return {
    parts: units.filter((u) => TESTABLE.has(u.kind) && !isTestFile(fileOf(u.id), testFiles)).map(({ id }) => ({ id, tests: [...new Set([...(base[id] ?? []), ...(head[id] ?? [])])].sort() })),
    changed: all.flatMap((test) => (before.get(test) === after.get(test) ? [] : [{ test, before: before.get(test), after: after.get(test) }])),
    passed: [...after.values()].filter((o) => o === "passed").length,
    total: after.size,
  };
}
