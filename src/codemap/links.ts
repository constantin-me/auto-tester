import { posix } from "node:path";
import type { CodeMap, Unit } from "./schema.js";

/**
 * Who depends on what. Two independent sources, joined:
 *   text  = a name or a path of one part is written in another part (found by code)
 *   agent = a link the reading agent reported, e.g. a template path built at run time
 * A node is a unit id (`path#name`) or a file path, which stands for the whole file.
 */
export interface Link {
  from: string;
  to: string;
  line: number;
  via: "text" | "agent";
}

/** A name used by more parts than this is a common word, not a link. */
const MAX_OWNERS = 12;
/** A pattern that matches more files than this registers a folder; it does not use each file in it. */
const MAX_GLOB = 20;
/** A name that is unlikely to be an ordinary word: camelCase, snake_case, kebab-case, or a path. */
const distinctive = (n: string) => n.length >= 5 && /[a-z\d][A-Z]|[_\-/:.]/.test(n);
const WORDS = /[A-Za-z_$][\w$]*(?:-[\w$]+)*[?!]?/g;
const COMPUTED = /["'`]((?:[\w.\-]+\/)+)(?:["'`]\s*(?:\+|\.\s|~|%|,)|[$#]?\{)/g;
/** render("cart"), include 'cart', template: "cart" */
const LOADS_VIEW = /(?:render\w*|include|extends|template|layout|partial|view)["']?\s*[(:=]?\s*["'`]([\w-]{3,})["'`]/gi;
/** The path is finished at run time, or is itself a pattern. Without this, a glob only registers a folder. */
const BUILT = /["'`]\s*(?:\+|\.\s|~|%)|(?:\+|\.\s|~)\s*["'`]|[$#]\{|\bf["']|%s|\*/;
/** A shape: it names the parts that fill it, and uses none of them. */
const SHAPE = /^\s*(?:export\s+|declare\s+|public\s+|default\s+)*(?:type|interface|protocol)\s+\w/;
const PATHS = /[\w@.\-]*(?:\/[\w@.\-]+)+|[\w\-]+\.[a-z]\w{0,9}\b/g;

/** A line that is only a comment, in the common syntaxes. A mention there is not a use. */
const COMMENT = /^\s*(\/\/|\/\*|\*[\s/]|#\s|<!--|<%#|--\s|;;)/;
const MARKUP = new Set(["template", "style", "script"]);

/** A folder stands for its index file only in an import, so between files of one language. */
const sameLanguage = (a: string, b: string) => {
  const ext = (p: string) => posix.extname(p).replace(/^\.[cm]?[jt]sx?$/, ".js");
  return ext(a) === ext(b);
};

/** Only imports, exports and lists of names: it passes names on and uses none of them itself. */
const FORWARD = /^\s*(?:(?:from|import|export|use|pub use|require(?:_relative)?|#include)\b(?!.*(?:function|class|=>|\bconst\b|\blet\b)).*|__all__\s*\+?=.*|["'\w.*]+(?:\s+as\s+\w+)?\s*,?(?:\s*#.*)?|[()[\]{},;\s]*(?:from\s+["'][^"']+["'];?)?)$/;
export const forwards = (text: string) => {
  const lines = text.replace(/("""|''')[\s\S]*?\1/g, "").split("\n").filter((l) => l.trim() && !COMMENT.test(l) && !/^\s*#/.test(l));
  return lines.some((l) => /\b(from|import|export|use|require|__all__)\b/.test(l)) && lines.every((l) => FORWARD.test(l));
};

/** `.debt_service`, `app.services.debt`, "./debt.js" */
const MODULE = /(?<=\b(?:from|import|use|require)\b[^"']*)(?:\.*[A-Za-z_]\w*(?:\.\w+)+|\.+\w+)|(?<=["'])[\w@.\-/]+(?=["'])/g;
const modulePath = (word: string, from: string) => {
  if (word.includes("/")) return word;
  const up = word.match(/^\.+/)?.[0].length ?? 0;
  const rest = word.slice(up).replace(/\./g, "/");
  return up ? posix.normalize(posix.join(posix.dirname(from), "../".repeat(up - 1), rest)) : rest;
};

export const fileOf = (node: string) => node.split("#")[0]!;

/** Resolves a written path to files of the repository. */
export class Resolver {
  private readonly byStem = new Map<string, string[]>();
  constructor(private readonly paths: string[]) {
    for (const p of paths) {
      const stem = posix.basename(p).replace(/\.\w+$/, "");
      this.byStem.set(stem, [...(this.byStem.get(stem) ?? []), p]);
    }
  }

  /** `strict`: only an unambiguous match counts (for paths found by text search). */
  resolve(target: string, from: string, strict: boolean): string[] {
    const raw = target.replace(/^["'`]|["'`]$/g, "").replace(/[?#].*$/, "");
    if (/[*{]/.test(raw)) return this.glob(raw, from);
    const rooted = posix.normalize(raw.replace(/^(\.\/|\/|@\/|~\/)/, "")).replace(/^(\.\.\/)+/, "");
    // "/cart" is an address or starts at the root; it is not the file beside this one
    const relative = raw.startsWith("/") ? rooted : posix.normalize(posix.join(posix.dirname(from), raw));
    const stem = posix.basename(rooted).replace(/\.\w+$/, "");
    if (!stem || stem === ".") return [];
    const pool = [...(this.byStem.get(stem) ?? []), ...this.indexOf(rooted, relative).filter((p) => sameLanguage(p, from))];
    // `./x.js` may be written for `x.ts`: compare without the extension
    const bare = (p: string) => p.replace(/\.\w+$/, "").replace(/\/(index|__init__|mod)$/, "");
    for (const want of [relative, rooted]) {
      const exact = pool.filter((p) => p === want);
      if (exact.length) return exact;
      const noExt = pool.filter((p) => bare(p) === bare(want));
      if (noExt.length) return noExt.slice(0, 2);
    }
    const suffix = pool.filter((p) => p.endsWith("/" + rooted) || bare(p).endsWith("/" + bare(rooted)));
    if (strict && (suffix.length !== 1 || !rooted.includes("/"))) return [];
    if (suffix.length) return suffix.length <= 3 ? suffix : [];
    // an agent often has the right name in a slightly wrong folder: drop folders from the left
    const rest = rooted.split("/").slice(1).join("/");
    return rest.includes("/") ? this.resolve(rest, "", false) : [];
  }

  private indexOf(...dirs: string[]): string[] {
    return ["index", "__init__", "mod"].flatMap((s) => this.byStem.get(s) ?? []).filter((p) => dirs.some((d) => posix.dirname(p) === d || posix.dirname(p).endsWith("/" + d)));
  }

  private glob(raw: string, from: string): string[] {
    const fixed = raw.replace(/^(\.{0,2}\/)+/, "");
    // nearest reading first: beside the file, then anywhere, then with another extension, then fewer folders
    const beside = this.match(posix.join(posix.dirname(from), fixed), true);
    if (beside.length) return beside;
    for (let p = fixed; p.includes("/"); p = p.split("/").slice(1).join("/")) {
      const found = this.match(p, false);
      if (found.length) return found;
      const any = this.match(p.replace(/\*\.\w+$/, "*"), false);
      if (any.length) return any;
    }
    return [];
  }

  private match(raw: string, whole: boolean): string[] {
    const src = raw
      .split(/(\*\*\/?|\*|\{[^}]*\})/)
      .map((s) => (s.startsWith("**") ? ".*" : s === "*" ? "[^/]*" : s.startsWith("{") ? "[^/]*" : s.replace(/[.+?^$()|[\]\\{}]/g, "\\$&")))
      .join("");
    // a glob with nothing fixed in it would link everything
    if (raw.replace(/\*|\{[^}]*\}|\.\w+$|[/.]/g, "").length < 3) return [];
    const re = new RegExp(`${whole ? "^" : "(^|/)"}${src}$`);
    const found = this.paths.filter((p) => re.test(p));
    return found.length <= MAX_GLOB ? found : [];
  }
}

export function innermost(units: Unit[], line: number): Unit | undefined {
  return units.filter((u) => u.start <= line && line <= u.end).sort((a, b) => a.end - a.start - (b.end - b.start))[0];
}

/** `textOf` gives a file's content at the map's commit. */
export function linkMap(map: CodeMap, textOf: (path: string) => string | undefined): Link[] {
  const paths = Object.keys(map.files);
  const resolver = new Resolver(paths);
  const owners = new Map<string, Unit[]>();
  const relays = new Set<string>(); // units and files that only pass names on
  for (const [path, f] of Object.entries(map.files)) {
    const text = textOf(path) ?? "";
    if (forwards(text)) relays.add(path);
    const lines = text.split("\n");
    for (const u of f.units) if (forwards(lines.slice(u.start - 1, u.end).join("\n"))) relays.add(u.id);
  }
  for (const f of Object.values(map.files)) {
    for (const u of f.units) {
      if (relays.has(u.id)) continue; // the name belongs to the part that defines it
      // `plugin.cardBadge` is reached as `cardBadge`
      for (const name of new Set([u.name, ...u.exposes].map((n) => n.split(".").pop()!))) if (/^[\w$?!-]+$/.test(name)) owners.set(name, [...(owners.get(name) ?? []), u]);
    }
  }

  // in a file of markup, every part that is not code is markup, whatever the agent called it
  const pages = new Set(paths.filter((p) => map.files[p]!.units.some((u) => u.kind === "template")));
  const markup = (u: Unit) => MARKUP.has(u.kind) || (pages.has(fileOf(u.id)) && u.kind !== "function" && u.kind !== "route");

  // the files a relay stands for: importing a name from it reaches the file that defines the name
  const behind = new Map<string, Set<string>>();
  const passes = new Set([...relays].map(fileOf));
  for (const path of passes) {
    const to = new Set<string>();
    (textOf(path) ?? "").split("\n").forEach((l) => {
      for (const word of l.match(MODULE) ?? []) for (const t of resolver.resolve(modulePath(word, path), path, true)) if (t !== path) to.add(t);
    });
    behind.set(path, to);
  }

  const links = new Map<string, Link>();
  const add = (from: string, to: string, line: number, via: Link["via"]) => {
    if (from === to || relays.has(from) || relays.has(fileOf(from))) return;
    const key = `${from}\0${to}`;
    if (!links.has(key)) links.set(key, { from, to, line, via });
  };

  for (const [path, facts] of Object.entries(map.files)) {
    const lines = (textOf(path) ?? "").split("\n");
    const shapes = new Set(facts.units.filter((u) => SHAPE.test(lines.slice(u.start - 1, u.end).find((l) => l.trim() && !COMMENT.test(l)) ?? "")).map((u) => u.id));
    const at = (line: number) => innermost(facts.units, line)?.id ?? path;

    // a template named without folder or extension, as in render("cart")
    const byStem = (word: string) => paths.filter((p) => posix.basename(p).replace(/\.\w+$/, "") === word && p !== path && pages.has(p));

    // files this one names, by code and by the agent
    const files: { from: string; to: string; line: number; via: Link["via"] }[] = [];
    lines.forEach((l, i) => {
      if (COMMENT.test(l)) return;
      for (const m of l.matchAll(PATHS)) for (const to of resolver.resolve(m[0], path, true)) files.push({ from: at(i + 1), to, line: i + 1, via: "text" });
      // a path finished at run time: "fields/" + type, `fields/${type}`, "fields/#{type}"
      for (const m of l.matchAll(COMPUTED)) for (const to of resolver.resolve(`${m[1]}*`, path, true)) files.push({ from: at(i + 1), to, line: i + 1, via: "text" });
      for (const m of l.matchAll(LOADS_VIEW)) {
        const views = byStem(m[1]!);
        if (views.length === 1) files.push({ from: at(i + 1), to: views[0]!, line: i + 1, via: "text" });
      }
    });
    const named = new Set<string>(); // files reached through one of their names
    for (const u of facts.units) {
      for (const use of u.uses) {
        if (shapes.has(u.id)) continue;
        if (/[*{]/.test(use.target) && !lines.slice(Math.max(0, use.line - 2), use.line + 2).some((l) => BUILT.test(l))) continue;
        for (const to of resolver.resolve(use.target, path, false)) {
          const unit = use.name && map.files[to]!.units.find((x) => x.name === use.name || x.exposes.includes(use.name!));
          if (unit) {
            add(u.id, unit.id, use.line, "agent");
            named.add(to);
          } else files.push({ from: u.id, to, line: use.line, via: "agent" });
        }
      }
    }
    const reaches = new Set(files.map((f) => f.to));
    for (const f of reaches) for (const t of behind.get(f) ?? []) reaches.add(t); // also a relay behind a relay

    // names of other parts written here
    const loose: { to: Unit; line: number }[] = [];
    const inUnits = new Set<string>();
    lines.forEach((l, i) => {
      if (COMMENT.test(l)) return;
      const from = innermost(facts.units, i + 1);
      for (const word of new Set(l.match(WORDS) ?? [])) {
        const all = owners.get(word);
        if (!all) continue;
        const here = all.filter((u) => fileOf(u.id) === path);
        // a name defined in this file means the local one
        const imported = all.filter((u) => reaches.has(fileOf(u.id)));
        // field names and element ids of a template mean something only to scripts; a script function also to templates
        const elsewhere = all.filter((u) => !markup(u) || from?.kind === "script" || (from && markup(from) && u.kind === "script"));
        const targets = here.length ? here : imported.length ? imported : distinctive(word) && elsewhere.length <= MAX_OWNERS ? elsewhere : [];
        for (const to of targets) {
          if (from) {
            if (shapes.has(from.id) && fileOf(to.id) !== path) continue;
            // a style names the markup it styles; a change in the markup does not reach the style
            if (from.kind === "style" && to.kind !== "style") continue;
            if (to.id === from.id || (fileOf(to.id) === path && to.start === i + 1)) continue;
            add(from.id, to.id, i + 1, "text");
            inUnits.add(to.id);
          } else loose.push({ to, line: i + 1 });
          if (fileOf(to.id) !== path) named.add(fileOf(to.id));
        }
      }
    });
    // an import line outside every unit is a link only when no unit uses the name
    for (const { to, line } of loose) if (!inUnits.has(to.id) && fileOf(to.id) !== path) add(path, to.id, line, "text");
    // an import whose names are used further down says nothing more; a template is always used whole
    const whole = (to: string) => map.files[to]!.units.some((u) => MARKUP.has(u.kind));
    for (const f of files) if (!shapes.has(f.from) && (!named.has(f.to) || whole(f.to))) add(f.from, f.to, f.line, f.via);
  }
  return [...links.values()];
}
