import { test } from "node:test";
import assert from "node:assert/strict";
import { applySite, OPERATORS, sample, sitesOf, stillParses } from "./mutate.js";
import { changedPages, type Pages } from "./html.js";

const TS = `router.get("/x", async (req, res) => {
  if (req.user && a === 1) { save(req.user); }
  console.log("hi");
  res.render("x", { items: list, total: 20 });
});`;
const EJS = `<%- include('partials/header') %>
<% if (user) { %>
  <a href="<%= baseUrl %>/settings">Go</a>
  <p><%= t('a.b') %></p>
<% } %>
<input type="text" name="q">
<a class="x">`;

const edits = (file: string, src: string, op: string) => sitesOf(file, src).filter((s) => s.operator === op).map((s) => applySite(src, s));

test("TypeScript edits: each kind makes the change its name says", () => {
  assert.match(edits("a.ts", TS, "ts-negate-if")[0]!, /if \(!\(req\.user && a === 1\)\)/);
  assert.match(edits("a.ts", TS, "ts-flip-compare")[0]!, /a !== 1/);
  assert.match(edits("a.ts", TS, "ts-swap-logic")[0]!, /\(req\.user\) \|\| \(a === 1\)/);
  const dropped = edits("a.ts", TS, "ts-drop-statement");
  assert.ok(dropped.some((s) => !s.includes("save(")));
  assert.ok(!sitesOf("a.ts", TS).some((s) => TS.slice(s.start).startsWith("console")), "log lines are never a planted bug");
  assert.deepEqual(edits("a.ts", TS, "ts-drop-render-data").map((s) => /items/.test(s)), [false, true]);
  for (const s of sitesOf("a.ts", TS)) assert.ok(stillParses("a.ts", applySite(TS, s)), `${s.operator} still parses`);
});

test("template edits: each kind makes the change its name says", () => {
  assert.match(edits("a.ejs", EJS, "ejs-negate-if")[0]!, /if \(!\(user\)\) \{/);
  assert.match(edits("a.ejs", EJS, "ejs-break-link")[0]!, /\/settings-x"/);
  assert.ok(!edits("a.ejs", EJS, "ejs-drop-include")[0]!.includes("include"));
  assert.ok(edits("a.ejs", EJS, "ejs-blank-output").some((s) => s.includes("<p></p>")));
  // the unclosed <a class="x"> is not a whole element
  assert.equal(edits("a.ejs", EJS, "ejs-drop-element").length, 3);
});

test("the sample is the same for the same seed and spreads over files", () => {
  const src = new Map([["a.ts", TS], ["b.ts", TS], ["c.ejs", EJS], ["d.ejs", EJS], ["e.ts", TS], ["f.ts", TS], ["g.ejs", EJS]]);
  const one = sample(src, 7, 1);
  assert.deepEqual(one, sample(src, 7, 1));
  assert.deepEqual(one.map((s) => s.operator), [...OPERATORS]);
  const perFile = new Map<string, number>();
  for (const s of one) perFile.set(s.file, (perFile.get(s.file) ?? 0) + 1);
  assert.ok([...perFile.values()].every((n) => n <= 2));
});

test("page comparison: real changes are seen, lines that vary by themselves are not", () => {
  const page = (...lines: string[]): Pages => ({ "/": { status: 200, path: "/", lines } });
  assert.deepEqual(changedPages(page("a", "t=1"), page("a", "t=2"), page("a", "t=3"))[0]?.added ?? [], []);
  assert.deepEqual(changedPages(page("a", "b"), page("a"), page("a"))[0]!.removed, ["b"]);
  const moved: Pages = { "/": { status: 200, path: "/login", lines: ["a"] } };
  assert.match(changedPages(page("a"), moved, moved)[0]!.status!, /-> 200 \/login/);
});
