import { isSecretFile } from "./secrets.js";
import { execFileSync } from "node:child_process";

/** Read-only access to a git repository at a revision. Never touches the working tree. */

export function git(repo: string, args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
}

/** Full commit id of a ref. Refs come from CLI args and CI variables, so options are refused. */
export function commitOf(repo: string, ref: string): string {
  if (ref.startsWith("-")) throw new Error(`refusing suspicious git ref: ${JSON.stringify(ref)}`);
  return git(repo, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim();
}

export const mergeBase = (repo: string, a: string, b: string): string => git(repo, ["merge-base", commitOf(repo, a), commitOf(repo, b)]).trim();

export interface TrackedFile {
  path: string;
  blob: string;
  size: number;
}

/** Every regular file of a commit (submodules and symlinks have no content of their own). */
export function filesAt(repo: string, commit: string): TrackedFile[] {
  return git(repo, ["ls-tree", "-r", "-l", "-z", commit])
    .split("\0")
    .flatMap((row) => {
      const m = row.match(/^100\d+ blob (\w+)\s+(\d+)\t([\s\S]+)$/);
      return m ? [{ blob: m[1]!, size: Number(m[2]), path: m[3]! }] : [];
    });
}

export function readBlob(repo: string, blob: string): Buffer {
  return execFileSync("git", ["-C", repo, "cat-file", "blob", blob], { maxBuffer: 1 << 28 });
}

export interface FileChange {
  /** path on the base side; for an added file, its new path */
  path: string;
  newPath: string;
  status: "added" | "deleted" | "modified";
  patch: string;
  hunks: { oldStart: number; oldLines: number; newStart: number; newLines: number }[];
}

/** base -> head. No context lines in `hunks`: they are exactly the changed lines. */
export function changes(repo: string, base: string, head: string): FileChange[] {
  const range = [commitOf(repo, base), commitOf(repo, head)];
  const flags = ["--no-ext-diff", "--no-color", "--find-renames", "--src-prefix=a/", "--dst-prefix=b/"];
  const names = git(repo, ["diff", "--name-status", "-z", "--find-renames", ...range]).split("\0");
  const out: FileChange[] = [];
  for (let i = 0; i < names.length - 1; ) {
    const code = names[i++]!;
    const path = names[i++]!;
    const newPath = /^[RC]/.test(code) ? names[i++]! : path;
    const paths = [...new Set([path, newPath])];
    const patch = git(repo, ["diff", ...flags, "-U3", ...range, "--", ...paths]);
    const exact = git(repo, ["diff", ...flags, "-U0", ...range, "--", ...paths]);
    const hunks = [...exact.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map((m) => ({
      oldStart: Number(m[1]),
      oldLines: Number(m[2] ?? 1),
      newStart: Number(m[3]),
      newLines: Number(m[4] ?? 1),
    }));
    out.push({ path, newPath, status: code === "A" ? "added" : code === "D" ? "deleted" : "modified", patch, hunks });
  }
  return out;
}

const DEPENDENCY_DIR = /(^|\/)(node_modules|vendor|third_party|bower_components|\.yarn|dist|build)\//;
const LOCK_FILE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|composer\.lock|Gemfile\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|Cargo\.lock|go\.sum)$/;
const PROSE = /(\.(md|mdx|rst|adoc)|(^|\/)(LICENSE|COPYING|AUTHORS|CHANGELOG)[^/]*)$/i;
const OWN_FILES = /(^|\/)\.autotester\//;
const MAX_CHARS = 200_000;

/** Why a file is not worth an agent's reading, or undefined when it is. */
export function unreadable(path: string, size: number, load: () => Buffer): string | undefined {
  if (OWN_FILES.test(path)) return "auto-tester's own data";
  if (isSecretFile(path)) return "holds secrets by its name";
  if (DEPENDENCY_DIR.test(path)) return "third-party or built code";
  if (LOCK_FILE.test(path)) return "lock file";
  if (PROSE.test(path)) return "documentation";
  if (size === 0) return "empty";
  if (size > MAX_CHARS) return "too large";
  const data = load();
  if (data.subarray(0, 8000).includes(0)) return "binary";
  const lines = data.toString("utf8").split("\n");
  if (data.length > 5000 && data.length / lines.length > 400) return "minified or generated";
  return undefined;
}

/** Many blobs in one git process: a process per file makes a large repository slow. */
export function readBlobs(repo: string, blobs: string[]): Map<string, string> {
  const out = new Map<string, string>();
  if (!blobs.length) return out;
  const data = execFileSync("git", ["-C", repo, "cat-file", "--batch"], { input: blobs.join("\n") + "\n", maxBuffer: 1 << 30 });
  for (let at = 0; at < data.length; ) {
    const eol = data.indexOf(10, at);
    const [id, type, size] = data.subarray(at, eol).toString().split(" ");
    if (type !== "blob") throw new Error(`git cat-file: ${id} ${type}`);
    const end = eol + 1 + Number(size);
    out.set(id!, data.subarray(eol + 1, end).toString("utf8"));
    at = end + 1;
  }
  return out;
}
