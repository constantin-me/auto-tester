import ts from "typescript";

/**
 * Planted bugs for the bug-catch benchmark: small, automatic edits of the app's own code,
 * each of one kind. Picked by a seeded rule and never by hand, so the set cannot be chosen
 * to suit the tool. An edit may turn out to change nothing a user can see; the runner finds
 * that out by comparing pages (see html.ts), not by judgment here.
 */
export const OPERATORS = [
  "ts-negate-if",
  "ts-drop-statement",
  "ts-flip-compare",
  "ts-swap-logic",
  "ts-change-number",
  "ts-drop-render-data",
  "ejs-negate-if",
  "ejs-blank-output",
  "ejs-drop-element",
  "ejs-break-link",
  "ejs-drop-include",
] as const;
export type Operator = (typeof OPERATORS)[number];

export interface Site {
  file: string;
  operator: Operator;
  /** replaced span of the source, and what replaces it */
  start: number;
  end: number;
  replacement: string;
  line: number;
}

const FLIP: Partial<Record<ts.SyntaxKind, string>> = {
  [ts.SyntaxKind.EqualsEqualsEqualsToken]: "!==",
  [ts.SyntaxKind.ExclamationEqualsEqualsToken]: "===",
  [ts.SyntaxKind.EqualsEqualsToken]: "!=",
  [ts.SyntaxKind.ExclamationEqualsToken]: "==",
  [ts.SyntaxKind.LessThanToken]: ">=",
  [ts.SyntaxKind.GreaterThanToken]: "<=",
  [ts.SyntaxKind.LessThanEqualsToken]: ">",
  [ts.SyntaxKind.GreaterThanEqualsToken]: "<",
};

const lineAt = (src: string, pos: number) => src.slice(0, pos).split("\n").length;

function tsSites(file: string, src: string): Site[] {
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const out: Site[] = [];
  const add = (operator: Operator, start: number, end: number, replacement: string) => out.push({ file, operator, start, end, replacement, line: lineAt(src, start) });
  const visit = (n: ts.Node): void => {
    if (ts.isIfStatement(n)) add("ts-negate-if", n.expression.getStart(sf), n.expression.end, `!(${n.expression.getText(sf)})`);
    if (ts.isExpressionStatement(n) && !/^(console\.|['"]use strict)/.test(n.getText(sf))) {
      const e = ts.isAwaitExpression(n.expression) ? n.expression.expression : n.expression;
      if (ts.isCallExpression(e) || (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.EqualsToken)) {
        // whole routes and mounts are not "small": skip statements over 10 lines
        if (n.getText(sf).split("\n").length <= 10) add("ts-drop-statement", n.getStart(sf), n.end, ";");
      }
    }
    if (ts.isBinaryExpression(n)) {
      const op = n.operatorToken;
      const flipped = FLIP[op.kind];
      if (flipped) add("ts-flip-compare", op.getStart(sf), op.end, flipped);
      if (op.kind === ts.SyntaxKind.AmpersandAmpersandToken || op.kind === ts.SyntaxKind.BarBarToken) {
        // parenthesised: `a ?? (b) || c` style mixes would not parse
        const other = op.kind === ts.SyntaxKind.BarBarToken ? "&&" : "||";
        add("ts-swap-logic", n.getStart(sf), n.end, `((${n.left.getText(sf)}) ${other} (${n.right.getText(sf)}))`);
      }
    }
    if (ts.isNumericLiteral(n) && !ts.isPropertyAssignment(n.parent) && !ts.isEnumMember(n.parent)) {
      add("ts-change-number", n.getStart(sf), n.end, String(Number(n.text) + 1));
    }
    if (ts.isCallExpression(n) && /\bres\.render$/.test(n.expression.getText(sf))) {
      for (const arg of n.arguments) {
        if (!ts.isObjectLiteralExpression(arg)) continue;
        for (const p of arg.properties) {
          if (ts.isSpreadAssignment(p)) continue;
          const comma = src[p.end] === "," ? 1 : 0;
          add("ts-drop-render-data", p.getStart(sf), p.end + comma, "");
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

function ejsSites(file: string, src: string): Site[] {
  const out: Site[] = [];
  const each = (operator: Operator, re: RegExp, edit: (m: RegExpMatchArray) => [offset: number, length: number, replacement: string] | undefined) => {
    for (const m of src.matchAll(re)) {
      const e = edit(m);
      if (e) out.push({ file, operator, start: m.index! + e[0], end: m.index! + e[0] + e[1], replacement: e[2], line: lineAt(src, m.index! + e[0]) });
    }
  };
  each("ejs-negate-if", /<%_?\s*if\s*\((.*)\)\s*\{\s*-?_?%>/g, (m) => {
    const at = m[0].indexOf("(") + 1;
    return [at, m[1]!.length, `!(${m[1]})`];
  });
  each("ejs-blank-output", /<%=[^%]*%>/g, (m) => [0, m[0].length, ""]);
  each("ejs-drop-element", /^[ \t]*<(a|button|input|img|option|span|p|label|h[1-6]|li|td|th)\b[^\n]*$/gm, (m) => {
    const text = m[0].trim();
    const tag = m[1]!;
    const whole = tag === "input" || tag === "img" ? text.indexOf(">") === text.length - 1 || /%>[^<]*>$/.test(text) : text.endsWith(`</${tag}>`) && text.split(`<${tag}`).length === 2;
    // a line holding template control flow is not one element
    return whole && !/<%_?\s*(if|for|\}|[\w.]+\.forEach)/.test(text) ? [0, m[0].length, ""] : undefined;
  });
  each("ejs-break-link", /\b(?:href|action)="(?:<%=\s*(?:locals\.)?baseUrl[^%]*%>)?\/[\w/-]+/g, (m) => [m[0].length, 0, "-x"]);
  each("ejs-drop-include", /<%-\s*include\([^%]*%>/g, (m) => [0, m[0].length, ""]);
  return out;
}

export const sitesOf = (file: string, src: string): Site[] => (file.endsWith(".ejs") ? ejsSites(file, src) : tsSites(file, src));

export const applySite = (src: string, s: Site): string => src.slice(0, s.start) + s.replacement + src.slice(s.end);

/** Does the edited file still parse? A bug that any build would stop is not worth a run. */
export function stillParses(file: string, src: string): boolean {
  if (file.endsWith(".ejs")) return true;
  const r = ts.transpileModule(src, { reportDiagnostics: true, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } });
  return !r.diagnostics?.length;
}

/** Small deterministic generator (mulberry32): same seed, same bugs. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * `perOperator` bugs of each kind. The file is drawn first, then a place in it, so long
 * files do not take over; no file is used more than `maxPerFile` times.
 */
export function sample(sources: Map<string, string>, seed: number, perOperator: number, maxPerFile = 2): Site[] {
  const next = rng(seed);
  const pick = <T>(xs: T[]): T => xs[Math.floor(next() * xs.length)]!;
  const sites = [...sources].flatMap(([f, src]) => sitesOf(f, src));
  const used = new Map<string, number>();
  const out: Site[] = [];
  for (const operator of OPERATORS) {
    let pool = sites.filter((s) => s.operator === operator);
    for (let n = 0; n < perOperator && pool.length; ) {
      const file = pick([...new Set(pool.map((s) => s.file))]);
      const site = pick(pool.filter((s) => s.file === file));
      pool = pool.filter((s) => s !== site);
      if ((used.get(file) ?? 0) >= maxPerFile) continue;
      if (!stillParses(file, applySite(sources.get(file)!, site))) continue;
      used.set(file, (used.get(file) ?? 0) + 1);
      out.push(site);
      n++;
    }
  }
  return out;
}
