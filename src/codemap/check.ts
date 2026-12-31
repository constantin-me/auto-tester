import { pool, type Ask } from "./ask.js";
import { impactOf, mergeImpact, type Impact } from "./impact.js";
import { linkMap, type Link } from "./links.js";
import { changes, readBlobs, type FileChange } from "./repo.js";
import { batches, contextOf, joinReviews, review, type ReviewResult } from "./review.js";
import type { CodeMap } from "./schema.js";
import { isTestFile } from "./tests.js";

/** One version of the software: its map, the links in it, and its text. */
export interface Side {
  map: CodeMap;
  links: Link[];
  text: (path: string) => string | undefined;
}

export function sideOf(repo: string, map: CodeMap): Side {
  const blobs = readBlobs(repo, Object.values(map.files).map((f) => f.blob));
  const text = (path: string) => (map.files[path] ? blobs.get(map.files[path].blob) : undefined);
  return { map, links: linkMap(map, text), text };
}

export interface Compared {
  diff: FileChange[];
  impact: Impact;
  /** how many parts the change was read in */
  parts: number;
  review: ReviewResult;
}

export const reach = (base: Side, head: Side, diff: FileChange[]): Impact => mergeImpact(impactOf(base.map, base.links, diff, "base"), impactOf(head.map, head.links, diff, "head"));

/** What the change from one version to the other does, read from the code. */
export async function compare(repo: string, base: Side, head: Side, ask: Ask, opts: { about?: string; testFiles?: string[] } = {}): Promise<Compared> {
  const diff = changes(repo, base.map.commit, head.map.commit);
  const parts = batches(diff.filter((c) => !isTestFile(c.newPath, opts.testFiles ?? []) && (base.map.files[c.path] || head.map.files[c.newPath])));
  const found = await pool(parts, 4, async (part) => {
    const elsewhere = parts.filter((p) => p !== part).flatMap((p) => p.map((c) => c.newPath));
    return review(contextOf(base.map, head.map, head.links, reach(base, head, part), part, head.text, opts.about ?? "", elsewhere), part, ask);
  });
  return { diff, impact: reach(base, head, diff), parts: parts.length, review: joinReviews(found) };
}
