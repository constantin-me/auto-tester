/**
 * The benchmark's own ground truth: did a planted bug change any page at all? Plain HTTP and
 * a text comparison, with no model and none of auto-tester's code, so it can judge
 * auto-tester. It sees the HTML the server sends, not what page scripts do afterwards.
 */
export interface Snapshot {
  status: number;
  /** final path after redirects */
  path: string;
  lines: string[];
}
export type Pages = Record<string, Snapshot>;

export async function login(baseUrl: string, loginPath: string, fields: Record<string, string>): Promise<string> {
  const body = Object.fromEntries(Object.entries(fields).map(([sel, v]) => [sel.match(/name=["']?(\w+)/)?.[1] ?? sel, v]));
  const res = await fetch(new URL(loginPath, baseUrl), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), redirect: "manual" });
  const cookie = res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  if (!cookie || res.status >= 400) throw new Error(`benchmark login failed: HTTP ${res.status}`);
  return cookie;
}

export async function snapshot(baseUrl: string, paths: string[], cookie: string): Promise<Pages> {
  const out: Pages = {};
  for (const p of paths) {
    try {
      const res = await fetch(new URL(p, baseUrl), { headers: { cookie }, signal: AbortSignal.timeout(20_000) });
      out[p] = { status: res.status, path: new URL(res.url).pathname, lines: (await res.text()).split("\n").map((l) => l.trim()).filter(Boolean) };
    } catch {
      out[p] = { status: 0, path: p, lines: [] };
    }
  }
  return out;
}

/** Lines that differ between two reads of the same version (times, random ids): never evidence. */
export function unstableLines(a: Pages, b: Pages): Set<string> {
  const noise = new Set<string>();
  for (const p of Object.keys(a)) {
    const inA = new Set(a[p]!.lines);
    const inB = new Set(b[p]?.lines ?? []);
    for (const l of inA) if (!inB.has(l)) noise.add(l);
    for (const l of inB) if (!inA.has(l)) noise.add(l);
  }
  return noise;
}

export interface PageChange {
  path: string;
  status?: string;
  removed: string[];
  added: string[];
}

/** Pages that differ from base, compared as line multisets so order of equal lines does not matter. */
export function changedPages(base: Pages, head: Pages, headAgain: Pages): PageChange[] {
  const noise = unstableLines(head, headAgain);
  const out: PageChange[] = [];
  for (const [path, b] of Object.entries(base)) {
    const h = head[path]!;
    const count = new Map<string, number>();
    for (const l of b.lines) count.set(l, (count.get(l) ?? 0) - 1);
    for (const l of h.lines) count.set(l, (count.get(l) ?? 0) + 1);
    const removed: string[] = [];
    const added: string[] = [];
    for (const [l, n] of count) if (n !== 0 && !noise.has(l)) (n < 0 ? removed : added).push(l);
    const status = b.status !== h.status || b.path !== h.path ? `${b.status} ${b.path} -> ${h.status} ${h.path}` : undefined;
    if (status || removed.length || added.length) out.push({ path, status, removed: removed.slice(0, 20), added: added.slice(0, 20) });
  }
  return out;
}
