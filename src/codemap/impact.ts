import { fileOf, innermost, type Link } from "./links.js";
import type { FileChange } from "./repo.js";
import type { CodeMap, Unit } from "./schema.js";

/** From changed lines to the changed parts, and from those to every entry that depends on them. */

export interface Reached {
  /** the entry unit */
  unit: Unit;
  /** changed node -> ... -> entry, each depending on the one before */
  chain: string[];
}
export interface Impact {
  changed: string[];
  reached: Reached[];
  /** the change runs for all of something ("every request"): then `reached` is only a part */
  everywhere: { runsFor: string; chain: string[] }[];
  /** changed files that the map does not cover, and why */
  uncovered: { path: string; why: string }[];
}

const MAX_HOPS = 8;

/** `side`: which line numbers of the diff belong to this map. */
export function impactOf(map: CodeMap, links: Link[], diff: FileChange[], side: "base" | "head"): Impact {
  const units = new Map(Object.values(map.files).flatMap((f) => f.units.map((u) => [u.id, u] as const)));
  const changed = new Set<string>();
  const uncovered: Impact["uncovered"] = [];
  for (const c of diff) {
    const path = side === "base" ? c.path : c.newPath;
    if ((side === "base" && c.status === "added") || (side === "head" && c.status === "deleted")) continue;
    const facts = map.files[path];
    if (!facts) {
      uncovered.push({ path, why: map.unread[path] ?? "not in the map" });
      continue;
    }
    for (const h of c.hunks) {
      const [start, count] = side === "base" ? [h.oldStart, h.oldLines] : [h.newStart, h.newLines];
      for (let line = start; line < start + count; line++) {
        const u = innermost(facts.units, line);
        changed.add(u ? u.id : path);
      }
    }
  }

  const dependents = new Map<string, Set<string>>();
  for (const l of links) dependents.set(l.to, (dependents.get(l.to) ?? new Set()).add(l.from));
  const inner = (u: Unit) => map.files[fileOf(u.id)]!.units.filter((x) => x !== u && x.start >= u.start && x.end <= u.end && x.end - x.start < u.end - u.start);
  // a listener inside a page or a library function is an entry, but its callers matter too
  const starts = (u: Unit) => !!u.entry && u.entry.kind !== "library" && u.entry.kind !== "event";
  const next = (node: string): string[] => {
    const file = map.files[fileOf(node)]!;
    // a part that holds entries (a router) shows its effect in them; whoever mounts it only wires it up
    const own = units.get(node);
    const held = (own ? inner(own) : file.units).filter(starts);
    if (held.length) return held.map((x) => x.id);
    const out = [...(dependents.get(node) ?? [])];
    const u = own;
    if (u) {
      // whoever loads the whole file (not when it holds entries), and the part this one sits in
      if (!file.units.some(starts)) out.push(...(dependents.get(fileOf(node)) ?? []));
      const outer = file.units.filter((p) => p !== u && p.start <= u.start && p.end >= u.end && p.end - p.start > u.end - u.start);
      // a method that others call by name does not affect every user of its class
      if (outer.length && !out.length) out.push(outer.sort((a, b) => a.end - a.start - (b.end - b.start))[0]!.id);
    } else out.push(...file.units.map((x) => x.id)); // top-level code can matter to all of the file
    return out;
  };

  const chains = new Map<string, string[]>([...changed].map((id) => [id, [id]]));
  let front = [...changed];
  for (let hop = 0; hop < MAX_HOPS && front.length; hop++) {
    const found: string[] = [];
    for (const node of front) {
      const at = units.get(node);
      if (at && starts(at) && !inner(at).some(starts)) continue; // a page or command is where the effect shows
      for (const d of next(node)) {
        if (chains.has(d)) continue;
        chains.set(d, [...chains.get(node)!, d]);
        found.push(d);
      }
    }
    front = found;
  }
  const everywhere = [...chains].flatMap(([id, chain]) => (units.get(id)?.everywhere ? [{ runsFor: units.get(id)!.everywhere!, chain }] : []));
  const reached = [...chains]
    .flatMap(([id, chain]) => (units.get(id)?.entry ? [{ unit: units.get(id)!, chain }] : []))
    .sort((a, b) => a.chain.length - b.chain.length || a.unit.id.localeCompare(b.unit.id));
  return { changed: [...changed], reached, everywhere, uncovered };
}

/** The same page in both versions, even when the agent named its part differently. */
export const entryKey = (u: Unit) => `${fileOf(u.id)}\0${u.entry?.name}`;

/** Removed code is only in the base map, added code only in the head map. */
export function mergeImpact(base: Impact, head: Impact): Impact {
  const reached = new Map<string, Reached>();
  for (const r of [...head.reached, ...base.reached]) if (!reached.has(entryKey(r.unit))) reached.set(entryKey(r.unit), r);
  const everywhere = new Map([...base.everywhere, ...head.everywhere].map((e) => [`${fileOf(e.chain.at(-1)!)}\0${e.runsFor}`, e]));
  return {
    everywhere: [...everywhere.values()].sort((a, b) => a.chain.length - b.chain.length),
    changed: [...new Set([...base.changed, ...head.changed])],
    reached: [...reached.values()].sort((a, b) => a.chain.length - b.chain.length || a.unit.id.localeCompare(b.unit.id)),
    uncovered: [...new Map([...base.uncovered, ...head.uncovered].map((u) => [u.path, u])).values()],
  };
}
