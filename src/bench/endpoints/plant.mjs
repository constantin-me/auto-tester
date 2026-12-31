/**
 * Bugs a developer could really make in the code behind an endpoint, planted by rule and by
 * seed, never by hand. The edits leave no trace of a tool: no `!(…)`, no empty statement.
 */
import ts from "typescript";
import { rng, stillParses } from "../mutate.ts";

const GUARD = /^(requireAuth|requireAdmin|requireAuthOrShareView|requireCollectionRole\(.*\)|requireInstanceImportAccess)$/;
const SCOPE = /^(collection|owner|in_wishlist|enabled|parent|kind|'?members\.user'?|"members\.user")$/;
const STATUS = { 200: "202", 201: "200", 202: "200", 400: "200", 401: "403", 403: "401", 404: "200", 413: "400", 429: "400", 500: "200", 502: "500" };
const BOUND = { "<": "<=", "<=": "<", ">": ">=", ">=": ">" };
const EQ = { "===": "!==", "!==": "===", "==": "!=", "!=": "==" };

export function sites(file, src) {
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const out = [];
  const line = (p) => sf.getLineAndCharacterOfPosition(p).line + 1;
  const add = (kind, start, end, text) => out.push({ file, kind, start, end, text, line: line(start), last: line(end) });
  /** removes a statement or a property together with its own line */
  const drop = (kind, n) => {
    let [a, b] = [n.getStart(sf), n.end];
    if (src[b] === ",") b++;
    const from = src.lastIndexOf("\n", a - 1) + 1;
    if (!src.slice(from, a).trim() && /^[ \t]*\n/.test(src.slice(b))) {
      a = from;
      b = src.indexOf("\n", b) + 1;
    } else if (src[b] === " ") b++;
    add(kind, a, b, "");
  };
  const visit = (n) => {
    const t = (x) => x.getText(sf);
    if (ts.isCallExpression(n)) {
      const name = t(n.expression);
      if (/^(router|app)\.(get|post|put|patch|delete|use)$/.test(name) || /\.(get|post|put|patch|delete)$/.test(name)) {
        for (const a of n.arguments) {
          if (!GUARD.test(t(a))) continue;
          drop("guard removed", a);
          const role = /^requireCollectionRole\((['"])(admin|editor)\1\)$/.exec(t(a));
          if (role) add("role too low", a.arguments[0].getStart(sf), a.arguments[0].end, `${role[1]}${role[2] === "admin" ? "editor" : "viewer"}${role[1]}`);
        }
      }
      if (/\.status$/.test(name) && n.arguments[0] && STATUS[t(n.arguments[0])]) add("wrong status", n.arguments[0].getStart(sf), n.arguments[0].end, STATUS[t(n.arguments[0])]);
      if (/\.(trim|toLowerCase|lean|sort|limit|slice|skip)$/.test(name) && n.arguments.length <= 2 && ts.isPropertyAccessExpression(n.expression)) if (!/\.lean$/.test(name)) add("step skipped", n.expression.expression.end, n.end, "");
    }
    if (ts.isObjectLiteralExpression(n)) {
      const call = (() => { let p = n.parent; while (p && !ts.isCallExpression(p) && !ts.isStatement(p)) p = p.parent; return p && ts.isCallExpression(p) ? t(p.expression) : p && ts.isVariableStatement(p) ? "=" + t(p.declarationList.declarations[0].name) : ""; })();
      for (const p of n.properties) {
        if (!(ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p))) continue;
        const key = t(p.name);
        if (SCOPE.test(key) && n.properties.length > 1 && /\.(find|findOne|updateOne|updateMany|deleteMany|deleteOne|findOneAndUpdate|countDocuments|distinct|aggregate)$|=.*[qQ]uery$/.test(call)) drop("filter missing", p);
        if (/\.(updateOne|updateMany|create|insertMany|findOneAndUpdate|findByIdAndUpdate)$|=(update|updateData|saveObj|set|\$set|fixed|clean)$/.test(call) && !SCOPE.test(key) && !/^\$/.test(key) && !["_id", "upsert", "strict", "username", "email"].includes(key)) drop("field not saved", p);
        if (/\.json$/.test(call)) {
          drop("answer lacks a field", p);
          const bare = key.replace(/['"]/g, "");
          if (/^\w+$/.test(bare) && ts.isPropertyAssignment(p)) add("answer field renamed", p.name.getStart(sf), p.name.end, bare === "success" ? "ok" : bare.endsWith("s") ? bare.slice(0, -1) : `${bare}s`);
        }
      }
    }
    if (ts.isExpressionStatement(n) && !/^(console\.|['"]use strict|router\.|app\.|import )/.test(t(n)) && t(n).split("\n").length <= 8) {
      const e = ts.isAwaitExpression(n.expression) ? n.expression.expression : n.expression;
      if (ts.isCallExpression(e) || (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.EqualsToken)) drop("step skipped", n);
      if (ts.isAwaitExpression(n.expression)) add("await missing", n.getStart(sf), n.expression.expression.getStart(sf), "");
    }
    if (ts.isIfStatement(n) && !n.elseStatement) {
      const only = ts.isBlock(n.thenStatement) ? (n.thenStatement.statements.length === 1 ? n.thenStatement.statements[0] : undefined) : n.thenStatement;
      if (only && (ts.isReturnStatement(only) || ts.isThrowStatement(only)) && t(n).split("\n").length <= 6) drop("check removed", n);
    }
    if (ts.isIfStatement(n) || ts.isConditionalExpression(n)) {
      const c = ts.isIfStatement(n) ? n.expression : n.condition;
      if (ts.isPrefixUnaryExpression(c) && c.operator === ts.SyntaxKind.ExclamationToken && !ts.isParenthesizedExpression(c.operand)) add("condition reversed", c.getStart(sf), c.operand.getStart(sf), "");
      else if (ts.isIdentifier(c) || ts.isPropertyAccessExpression(c)) add("condition reversed", c.getStart(sf), c.getStart(sf), "!");
    }
    if (ts.isBinaryExpression(n)) {
      const op = n.operatorToken, o = t(op);
      if (BOUND[o]) add("off by one", op.getStart(sf), op.end, BOUND[o]);
      if (EQ[o] && !/typeof|undefined|null/.test(t(n))) add("condition reversed", op.getStart(sf), op.end, EQ[o]);
      if (o === "&&" || o === "||") if (/^\s|^$/.test(src[op.end] ?? "")) add("and/or mixed up", op.getStart(sf), op.end, o === "&&" ? "||" : "&&");
    }
    if (ts.isNumericLiteral(n) && !ts.isEnumMember(n.parent) && !/status$/.test(ts.isCallExpression(n.parent) ? t(n.parent.expression) : "")) add("wrong number", n.getStart(sf), n.end, n.text === "0" ? "1" : n.text === "1" ? (ts.isPropertyAssignment(n.parent) ? "-1" : "2") : String(Number(n.text) - 1));
    if (ts.isStringLiteral(n) && /[?&]msg=|^\/[a-z]/.test(n.text) && ts.isCallExpression(n.parent) && /redirect$/.test(t(n.parent.expression))) add("wrong target", n.getStart(sf), n.end, `${src[n.getStart(sf)]}${n.text.includes("msg=error") ? n.text.split("?")[0] : "/"}${src[n.getStart(sf)]}`);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

export const apply = (src, s) => src.slice(0, s.start) + s.text + src.slice(s.end);

/** Takes the kinds in turn; within a kind a random file, then a random place in it. `max` per file. */
export function draw(pool, sources, seed, count, max = 4, key = (s) => s.file) {
  const next = rng(seed);
  const pick = (xs) => xs[Math.floor(next() * xs.length)];
  const kinds = [...new Set(pool.map((s) => s.kind))].sort();
  const used = new Map();
  const out = [];
  let left = [...pool];
  while (out.length < count && left.length) {
    for (const kind of kinds) {
      const mine = left.filter((s) => s.kind === kind && (used.get(key(s)) ?? 0) < max);
      if (!mine.length) { left = left.filter((s) => s.kind !== kind); continue; }
      const group = pick([...new Set(mine.map(key))]);
      const s = pick(mine.filter((x) => key(x) === group));
      left = left.filter((x) => x !== s);
      const src = sources(s);
      const bad = apply(src, s);
      if (bad === src || !stillParses(s.file, bad)) continue;
      used.set(key(s), (used.get(key(s)) ?? 0) + 1);
      out.push(s);
      if (out.length >= count) break;
    }
  }
  return out;
}

/** The same behaviour written another way: what a check must stay silent about. */
export function harmless(file, src) {
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const out = [];
  const line = (p) => sf.getLineAndCharacterOfPosition(p).line + 1;
  const visit = (n) => {
    const t = (x) => x.getText(sf);
    if (ts.isBinaryExpression(n) && ["===", "!=="].includes(t(n.operatorToken)) && t(n).length < 80 && !/typeof/.test(t(n)) && !ts.isBinaryExpression(n.left)) out.push({ file, kind: "sides swapped", start: n.getStart(sf), end: n.end, text: `${t(n.right)} ${t(n.operatorToken)} ${t(n.left)}`, line: line(n.getStart(sf)) });
    if (ts.isIfStatement(n) && n.elseStatement && ts.isBlock(n.elseStatement) && ts.isBlock(n.thenStatement) && (ts.isIdentifier(n.expression) || ts.isPropertyAccessExpression(n.expression)) && !(n.parent && ts.isIfStatement(n.parent)))
      out.push({ file, kind: "branches swapped", start: n.getStart(sf), end: n.end, text: `if (!${t(n.expression)}) ${t(n.elseStatement)} else ${t(n.thenStatement)}`, line: line(n.getStart(sf)) });
    if (ts.isReturnStatement(n) && n.expression && ts.isAwaitExpression(n.expression) && ts.isBlock(n.parent)) out.push({ file, kind: "result named first", start: n.getStart(sf), end: n.end, text: `const result = ${t(n.expression)};\n  return result;`, line: line(n.getStart(sf)) });
    if (ts.isIfStatement(n) && !n.elseStatement && ts.isReturnStatement(n.thenStatement) && t(n).split("\n").length === 1) {
      const pad = /[ \t]*$/.exec(src.slice(0, n.getStart(sf)))[0];
      out.push({ file, kind: "braces added", start: n.getStart(sf), end: n.end, text: `if (${t(n.expression)}) {\n${pad}  ${t(n.thenStatement)}\n${pad}}`, line: line(n.getStart(sf)) });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}
