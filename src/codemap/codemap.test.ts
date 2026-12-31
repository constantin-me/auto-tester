import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { askApi, type Ask } from "./ask.js";
import { buildMap } from "./build.js";
import { sideOf } from "./check.js";
import { chunksOf, closeReading } from "./close.js";
import { impactOf, mergeImpact } from "./impact.js";
import { linkMap, Resolver } from "./links.js";
import { difference } from "./live.js";
import { changes, unreadable } from "./repo.js";
import { toMarkdown } from "./report.js";
import { removedUnused } from "./removed.js";
import { evidence, parseCoveragePy, parseJunit, parseLcov, runTests, testsOfUnits } from "./tests.js";
import { batches, pointsIntoDiff, review } from "./review.js";
import { FileReading, type CodeMap } from "./schema.js";
import { isSecretFile, maskSecrets } from "./secrets.js";
import { gaps, verifyReading } from "./verify.js";

type U = FileReading["units"][number];
const unit = (name: string, start: number, end: number, more: Partial<U> = {}): U => ({ name, kind: "function", start, end, does: "", exposes: [name], entry: null, everywhere: null, behaviours: [], uses: [], ...more });

/** A small Python + HTML project, to keep the rules free of any one framework. */
const FILES: Record<string, string> = {
  "app/prices.py": "def net_price(x):\n    return x\n\ndef gross_price(x):\n    return net_price(x) * 1.19\n",
  "app/views.py": "from app.prices import gross_price\n\ndef cart():\n    return page('cart.html', gross_price(3))\n\ndef about():\n    return page('about.html')\n",
  "templates/cart.html": "<h1>Cart</h1>\n{% include 'badges/' + kind %}\n",
  "templates/about.html": "<h1>About</h1>\n",
  "templates/badges/new.html": "<b>New</b>\n",
};
const READINGS: Record<string, FileReading> = {
  "app/prices.py": { role: "prices", units: [unit("net_price", 1, 2), unit("gross_price", 4, 5)] },
  "app/views.py": {
    role: "pages",
    units: [
      unit("cart", 3, 4, { entry: { kind: "page", name: "GET /cart" }, uses: [{ target: "templates/cart.html", name: null, line: 4 }] }),
      unit("about", 6, 7, { entry: { kind: "page", name: "GET /about" }, uses: [{ target: "templates/about.html", name: null, line: 7 }] }),
    ],
  },
  "templates/cart.html": { role: "cart page", units: [unit("cart page", 1, 2, { kind: "template", exposes: [], uses: [{ target: "templates/badges/*.html", name: null, line: 2 }] })] },
  "templates/about.html": { role: "about page", units: [unit("about page", 1, 1, { kind: "template", exposes: [] })] },
  "templates/badges/new.html": { role: "badge", units: [unit("new badge", 1, 1, { kind: "template", exposes: [] })] },
};

function project(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "codemap-"));
  const git = (...a: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" });
  const commit = (changed: Record<string, string>) => {
    for (const [p, text] of Object.entries(changed)) {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), text);
    }
    git("add", "-A");
    git("commit", "-qm", "x");
    return git("rev-parse", "HEAD").trim();
  };
  git("init", "-q");
  return { dir, commit, first: commit(files), done: () => rmSync(dir, { recursive: true, force: true }) };
}
const fakeAsk = (asked: string[]): Ask => async (q) => {
  const path = q.user.match(/^File: (.+)/)![1]!;
  asked.push(path);
  return { value: q.schema.parse(READINGS[path]), inputTokens: 1, outputTokens: 1 };
};

test("a change reaches the pages that depend on it, also through a computed include, and no others", async () => {
  const p = project(FILES);
  try {
    const { map } = await buildMap(p.dir, p.first, undefined, fakeAsk([]));
    const links = linkMap(map, (f) => FILES[f]);
    const reach = (path: string, line: number) =>
      impactOf(map, links, [{ path, newPath: path, status: "modified", patch: "", hunks: [{ oldStart: line, oldLines: 1, newStart: line, newLines: 1 }] }], "base").reached.map((r) => r.unit.entry!.name);
    assert.deepEqual(reach("app/prices.py", 2), ["GET /cart"]);
    assert.deepEqual(reach("templates/badges/new.html", 1), ["GET /cart"]);
    assert.deepEqual(reach("templates/about.html", 1), ["GET /about"]);
  } finally {
    p.done();
  }
});

test("an update reads only the files that changed", async () => {
  const p = project(FILES);
  try {
    const { map } = await buildMap(p.dir, p.first, undefined, fakeAsk([]));
    const second = p.commit({ "templates/about.html": "<h1>About us</h1>\n" });
    const asked: string[] = [];
    const { stats } = await buildMap(p.dir, second, map, fakeAsk(asked));
    assert.deepEqual(asked, ["templates/about.html"]);
    assert.equal(stats.reused, 4);
    const [c] = changes(p.dir, p.first, second);
    assert.deepEqual(c!.hunks, [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 }]);
  } finally {
    p.done();
  }
});

test("a file that cannot be read is reported, not dropped", async () => {
  const p = project({ "a.py": "x = 1\n" });
  try {
    const { map, stats } = await buildMap(p.dir, p.first, undefined, async () => {
      throw new Error("no answer");
    }, { waitMs: 1 });
    assert.deepEqual(stats.failed, ["a.py"]);
    assert.match(map.unread["a.py"]!, /no answer/);
    let n = 0; // a service that is busy for a moment does not fail the file
    const later = await buildMap(p.dir, p.first, undefined, async (q) => {
      if (++n < 4) throw new Error("busy");
      return { value: q.schema.parse({ role: "", units: [] }), inputTokens: 1, outputTokens: 1 };
    }, { waitMs: 1 });
    assert.deepEqual(later.stats.failed, []);
  } finally {
    p.done();
  }
});

test("claims that do not match the file are rejected", () => {
  const f = verifyReading("a.py", "b", FILES["app/prices.py"]!, {
    role: "",
    units: [
      unit("net_price", 1, 2, { behaviours: [{ text: "ok", line: 2 }, { text: "wrong place", line: 5 }], uses: [{ target: "app/other.py", name: null, line: 1 }] }),
      unit("not_there", 4, 5),
      unit("too far", 90, 95),
    ],
  });
  assert.deepEqual(f.units.map((u) => u.name), ["net_price"]);
  assert.equal(f.units[0]!.behaviours.length, 1);
  assert.equal(f.rejected.length, 4);
});

test("a long part that nothing describes is found", () => {
  const text = Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n");
  const facts = verifyReading("a", "b", text, { role: "", units: [unit("router", 1, 200, { kind: "other" }), unit("first route", 1, 50, { kind: "route" })] });
  assert.deepEqual(gaps(facts, text), [{ start: 51, end: 200 }]);
});

test("paths resolve by position, by extension and by pattern, and not by guess", () => {
  const r = new Resolver(["src/a/util.ts", "src/b/util.ts", "views/cards/one.html", "views/cards/two.html"]);
  assert.deepEqual(r.resolve("./util.js", "src/a/main.ts", true), ["src/a/util.ts"]);
  assert.deepEqual(r.resolve("util.ts", "lib/main.ts", true), []);
  assert.deepEqual(r.resolve("cards/*.html", "app.py", false), ["views/cards/one.html", "views/cards/two.html"]);
  assert.deepEqual(r.resolve("*.html", "app.py", false), []);
});

test("third-party, generated and binary files are not read", () => {
  const load = (s: string) => () => Buffer.from(s);
  assert.equal(unreadable("web/vendor/x.js", 10, load("x")), "third-party or built code");
  assert.equal(unreadable("a.js", 9000, load("x".repeat(9000))), "minified or generated");
  assert.equal(unreadable("a.bin", 3, load("a\0b")), "binary");
  assert.equal(unreadable("a.go", 3, load("abc")), undefined);
});

test("the report makes model text inert, keeps code spans, and names what was not checked", () => {
  const diff = [{ path: "a.py", newPath: "a.py", status: "modified" as const, patch: "", hunks: [{ oldStart: 10, oldLines: 1, newStart: 10, newLines: 1 }] }];
  assert.equal(pointsIntoDiff({ file: "a.py", line: 12 }, diff), true);
  assert.equal(pointsIntoDiff({ file: "a.py", line: 80 }, diff), false);
  const text = toMarkdown({
    repo: "", base: "", head: "", files: 2, entriesTotal: 5, filesRead: 0, seconds: 1,
    impact: { changed: ["a.py#f"], reached: [], everywhere: [], uncovered: [{ path: "x.bin", why: "binary" }] },
    review: {
      unchanged: "", skipped: [], dropped: [], inputTokens: 0, outputTokens: 0,
      findings: [{ id: "C1", title: "<img> for @someone, `a < b`", before: "", after: "", see: "", entries: [], file: "a.py", line: 10, intent: "looks wrong", why: "", severity: "high", at: [], check: "confirmed", checkReason: "" }],
    },
  });
  assert.match(text, /1 behaviour change to confirm, 1 looks wrong/);
  assert.match(text, /&lt;img&gt; for @\u200bsomeone, `a < b`/);
  assert.match(text, /x\.bin: binary/);
});

/** A map made by hand: the links must hold whatever the agent did or did not report. */
function handMap(files: Record<string, { text: string; units: U[] }>) {
  const facts = Object.entries(files).map(([path, f]) => [path, verifyReading(path, "blob", f.text, { role: "", units: f.units })] as const);
  const map = { schemaVersion: 2, commit: "c", reader: "r", files: Object.fromEntries(facts), unread: {} } as unknown as CodeMap;
  const links = linkMap(map, (p) => files[p]?.text);
  return { map, links, has: (from: string, to: string) => links.some((l) => l.from.startsWith(from) && l.to.startsWith(to)) };
}
const markup = (name: string, end: number, more: Partial<U> = {}) => unit(name, 1, end, { kind: "template", exposes: [], ...more });

test("a path finished at run time and a view named without its folder are found without the agent", () => {
  const m = handMap({
    "web/form.html": { text: "<form>\n{% include 'fields/' + kind %}\n</form>\n", units: [markup("form", 3)] },
    "web/fields/date.html": { text: "<input type=date>\n", units: [markup("date field", 1)] },
    "web/cart.html": { text: "<h1>Cart</h1>\n", units: [markup("cart view", 1)] },
    "app.py": { text: "def cart():\n    return render('cart')\n", units: [unit("cart", 1, 2)] },
  });
  assert.ok(m.has("web/form.html", "web/fields/date.html"));
  assert.ok(m.has("app.py#cart", "web/cart.html"));
});

test("things that look like a use and are none make no link", () => {
  const m = handMap({
    "web/admin.html": { text: "<a href='/orders'>Orders</a>\n", units: [markup("admin view", 1)] },
    "web/orders.html": { text: "<h1>Orders</h1>\n", units: [markup("orders view", 1)] },
    "auth.ts": { text: "export const guard = needRole('admin', 'viewer');\n", units: [unit("guard", 1, 1)] },
    "types.ts": { text: "export interface Shop {\n  getPrices(): void;\n}\n", units: [unit("Shop", 1, 3, { kind: "class" })] },
    "shop.ts": { text: "export function getPrices() {\n  return 1;\n}\n", units: [unit("getPrices", 1, 3)] },
    "app.ts": { text: "app.set('views', join(root, 'web'));\n", units: [unit("setup views", 1, 1, { kind: "config", exposes: [], uses: [{ target: "web/*.html", name: null, line: 1 }] })] },
  });
  assert.equal(m.has("web/admin.html", "web/orders.html"), false, "a hyperlink");
  assert.equal(m.has("auth.ts", "web/admin.html"), false, "a word equal to a view name");
  assert.equal(m.has("types.ts", "shop.ts"), false, "a type that declares the name");
  assert.equal(m.has("app.ts", "web/"), false, "a registered folder");
});

test("code that runs for everything says so, and one page in two versions counts once", () => {
  const files = { "mw.py": { text: "def check_user():\n    pass\n", units: [unit("check_user", 1, 2, { everywhere: "every request" })] } };
  const page = (name: string) => handMap({ "p.py": { text: "def cart():\n    pass\n", units: [unit(name, 1, 2, { entry: { kind: "page", name: "GET /cart" }, exposes: ["cart"] })] } });
  const edit = (path: string) => [{ path, newPath: path, status: "modified" as const, patch: "", hunks: [{ oldStart: 2, oldLines: 1, newStart: 2, newLines: 1 }] }];
  const mw = handMap(files);
  assert.deepEqual(impactOf(mw.map, mw.links, edit("mw.py"), "head").everywhere.map((e) => e.runsFor), ["every request"]);
  const [a, b] = [page("cart"), page("cart page")];
  assert.equal(mergeImpact(impactOf(a.map, a.links, edit("p.py"), "base"), impactOf(b.map, b.links, edit("p.py"), "head")).reached.length, 1);
});

test("secret files are not read, and secret values never reach a prompt", () => {
  for (const p of [".env", "a/.env.docker", "credentials1.json", "conf/service-account.json", "server.pem"]) assert.ok(isSecretFile(p), p);
  for (const p of ["env.py", "app/token_service.py", "tokens.css", "secrets.ts", "credentials.py"]) assert.equal(isSecretFile(p), false, p);
  const bot = "123456789:" + "AbCdE".repeat(7);
  const text = [`BOT = "${bot}"`, "url = 'postgres://me:hunter2@db/x'", 'api_key = "a1b2c3d4e5f6g7h8"', "DB_PASSWORD=Sup3rSecretValue", "token = get_token(user_id1)", 'password = os.environ["DB_PASSWORD_1"]', "f'postgres://{u}:{p}@db'"];
  const lines: number[] = [];
  const out = maskSecrets(text.join("\n"), (l) => lines.push(l)).split("\n");
  assert.deepEqual(lines, [1, 2, 3, 4]);
  assert.doesNotMatch(out.join(), /hunter2|a1b2c3|Sup3r|AbCdE/);
  assert.deepEqual(out.slice(4), text.slice(4));
});

test("a file that only passes names on does not connect everything behind it", () => {
  const m = handMap({
    "app/shop/__init__.py": { text: '"""Shop."""\nfrom .prices import net_price\nfrom .stock import count_stock\n\n__all__ = [\n    "net_price",\n    "count_stock",\n]\n', units: [unit("re-exports", 1, 8, { kind: "config", exposes: ["net_price", "count_stock"] })] },
    "app/shop/prices.py": { text: "def net_price(x):\n    return x\n", units: [unit("net_price", 1, 2)] },
    "app/shop/stock.py": { text: "def count_stock():\n    return 1\n", units: [unit("count_stock", 1, 2)] },
    "main.py": { text: "from app.shop import net_price\n\ndef cart():\n    return net_price(3)\n", units: [unit("cart", 3, 4)] },
  });
  assert.ok(m.has("main.py#cart", "app/shop/prices.py#net_price"));
  assert.equal(m.links.some((l) => l.from.startsWith("app/shop/__init__.py")), false);
  assert.equal(m.has("main.py", "app/shop/stock.py"), false);
});

test("a clean result needs two readings that agree and a real reason", async () => {
  const ctx = { text: "", entries: new Map(), skipped: [] };
  const run = (answers: unknown[]) => {
    let n = 0;
    const ask: Ask = async (q) => ({ value: q.schema.parse(answers[n++]), inputTokens: 1, outputTokens: 1 });
    return review(ctx, [], ask).then((r) => ({ r, n }));
  };
  const none = (unchanged: string) => ({ findings: [], unchanged });
  const ok = await run([none("placeholder"), none("Only a private helper was renamed, and every caller was renamed with it.")]);
  assert.equal(ok.n, 2);
  assert.match(ok.r.unchanged, /private helper/);
  assert.equal(ok.r.inputTokens, 2);
  await assert.rejects(run([none("placeholder"), none("")]), /does not count as a clean result/);
});

test("coverage and results are read from the common formats", () => {
  const lcov = parseLcov("TN:adds\nSF:/w/src/a.js\nDA:1,1\nDA:2,0\nend_of_record\nTN:\nSF:src/a.js\nDA:2,1\nend_of_record\n", "/w");
  assert.deepEqual([...lcov].map(([t, f]) => [t, [...f].map(([p, l]) => [p, [...l]])]), [["adds", [["src/a.js", [1]]]]]);
  const py = parseCoveragePy(JSON.stringify({ files: { "a.py": { contexts: { "1": [""], "2": ["", "t.py::test_a|run", "t.py::test_a|setup"] } } } }));
  assert.deepEqual([...py.keys()], ["t.py::test_a"]);
  assert.deepEqual(
    [...parseJunit('<testsuite><testcase classname="t" name="a &gt; b" time="1"/><testcase classname="t" name="c"><failure message="x">y</failure></testcase><testcase name="d"><skipped/></testcase></testsuite>')],
    [["t a > b", "passed"], ["t c", "failed"], ["d", "skipped"]],
  );
});

test("a test belongs to the parts it runs, not to those it only loads", () => {
  const text = "RATE = 2\n\ndef used(x):\n    return x * RATE\n\ndef loaded(\n    x: int,\n):\n    return x\n";
  const { map, links } = handMap({ "a.py": { text, units: [unit("RATE", 1, 1, { kind: "data" }), unit("used", 3, 4), unit("loaded", 6, 9)] } });
  const of = testsOfUnits(map, links, () => text, new Map([["t", new Map([["a.py", new Set([1, 3, 4, 6, 7])]])]]));
  assert.deepEqual(of, { "a.py#RATE": ["t"], "a.py#used": ["t"] });
  assert.deepEqual(evidence([map.files["a.py"]!.units[1]!, map.files["a.py"]!.units[2]!, { ...map.files["a.py"]!.units[1]!, id: "tests/t.py#t" }], of, {}, new Map([["t", "passed"]]), new Map([["t", "failed"]]), ["tests"]), {
    parts: [{ id: "a.py#used", tests: ["t"] }, { id: "a.py#loaded", tests: [] }],
    changed: [{ test: "t", before: "passed", after: "failed" }],
    passed: 0,
    total: 1,
  });
});

test("the same tests run on both versions, and a command without results is an error", async () => {
  const p = project({ "value.txt": "1\n" });
  try {
    const head = p.commit({ "value.txt": "2\n", "tests/run.sh": 'printf "TN:reads\\nSF:value.txt\\nDA:$(cat value.txt),1\\n" > "$AUTOTESTER_OUT/coverage.lcov"\nexit 1\n' });
    const lines = async (c: string) => [...(await runTests(p.dir, c, "sh tests/run.sh", ["tests"], head)).coverage.get("reads")!.get("value.txt")!];
    assert.deepEqual([await lines(p.first), await lines(head)], [[1], [2]]);
    await assert.rejects(runTests(p.dir, head, "echo broken setup", [], head), /broken setup/);
  } finally {
    p.done();
  }
});

test("removed code that nothing used is shown with its history, never as no change", () => {
  const helpers = "def cut_off(x):\n    return helper(x)\n\ndef never(x):\n    # like this:\n    y = never(1)\n\ndef kept(x):\n    return x\n\ndef in_use(x):\n    return x\n\ndef helper(x):\n    return x\n";
  const p = project({ "h.py": helpers, "m.py": "from h import cut_off, in_use\n\ndef main():\n    return cut_off(in_use(1))\n" });
  try {
    const cutAt = p.commit({ "m.py": "from h import in_use\n\ndef main():\n    return in_use(1)\n" });
    const head = p.commit({ "h.py": "def kept(x):\n    return x\n", "m.py": "def main():\n    return 1\n" });
    const main = "from h import in_use\n\ndef main():\n    return in_use(1)\n";
    const b = handMap({ "h.py": { text: helpers, units: [unit("cut_off", 1, 2), unit("never", 4, 6), unit("kept", 8, 9), unit("in_use", 11, 12), unit("helper", 14, 15)] }, "m.py": { text: main, units: [unit("main", 3, 4)] } });
    b.map.commit = cutAt;
    const h = handMap({ "h.py": { text: "def kept(x):\n    return x\n", units: [unit("kept", 1, 2)] } });
    const removed = removedUnused(p.dir, b.map, h.map, b.links, changes(p.dir, cutAt, head), (path) => (path === "h.py" ? helpers : main), () => "def kept(x):\n    return x\n");
    assert.deepEqual(removed.map((r) => [r.unit.name, r.neverUsed, r.lastUse?.line]), [["cut_off", false, "return cut_off(in_use(1))"], ["helper", false, undefined], ["never", true, undefined]]);
    const report = toMarkdown({
      repo: "r", base: cutAt, head, files: 2, impact: { changed: [], reached: [], everywhere: [], uncovered: [] }, entriesTotal: 1, filesRead: 0, seconds: 1, removed,
      review: { findings: [], unchanged: "", skipped: [], dropped: [], inputTokens: 0, outputTokens: 0 },
    });
    assert.match(report, /^## No behaviour change found, 3 removed parts to confirm/);
    assert.match(report, /`h\.py#helper`.*\n.*Used only by `h\.py#cut_off`, removed too/);
    assert.match(report, /which removed `return cut_off\(in_use\(1\)\)` from `m\.py`/);
  } finally {
    p.done();
  }
});

test("the API gets the allowed values as a rule, not as a hint", async () => {
  let sent: any;
  const client = {
    messages: {
      stream: (body: unknown) => {
        sent = body;
        const message = { stop_reason: "end_turn", content: [{ type: "text", text: '{"role":"","units":[]}' }], usage: { input_tokens: 1, output_tokens: 1 } };
        return { finalMessage: async () => message };
      },
    },
  };
  await askApi(client as never)({ model: "m", effort: "low", system: "", user: "", schema: FileReading });
  const unit = sent.output_config.format.schema.properties.units.items;
  assert.ok(unit.properties.kind.enum.includes("function"));
  assert.equal(unit.additionalProperties, false);
});

test("a large change is read in parts, whole files, none lost", () => {
  const file = (newPath: string, size: number) => ({ path: newPath, newPath, status: "modified" as const, patch: "x".repeat(size), hunks: [] });
  const parts = batches([file("c", 60), file("a", 50), file("b", 40), file("big", 500)], 100);
  assert.deepEqual(parts.map((p) => p.map((c) => c.newPath)), [["a", "b", "big"], ["c"]]);
  assert.deepEqual(batches([]), []);
});

test("a helper of code that was in use until this change is not called unused", () => {
  const text = "def outer_sum(x):\n    return inner_sum(x)\n\ndef inner_sum(x):\n    return x\n";
  const main = "from h import outer_sum\n\ndef main():\n    return outer_sum(1)\n";
  const p = project({ "h.py": text, "m.py": main });
  try {
    const head = p.commit({ "h.py": "X = 1\n", "m.py": "def main():\n    return 1\n" });
    const b = handMap({ "h.py": { text, units: [unit("outer_sum", 1, 2), unit("inner_sum", 4, 5)] }, "m.py": { text: main, units: [unit("main", 3, 4)] } });
    b.map.commit = p.first;
    const h = handMap({ "h.py": { text: "X = 1\n", units: [] } });
    assert.deepEqual(removedUnused(p.dir, b.map, h.map, b.links, changes(p.dir, p.first, head), (f) => (f === "h.py" ? text : main), () => "X = 1\n"), []);
  } finally {
    p.done();
  }
});

/** The cart page answers with a new field name; the about page stays. */
async function renamedAnswer() {
  const p = project(FILES);
  const before = await buildMap(p.dir, p.first, undefined, fakeAsk([]));
  const head = p.commit({ "app/views.py": FILES["app/views.py"]!.replace("gross_price(3))", "gross_price(4))") });
  const after = await buildMap(p.dir, head, before.map, fakeAsk([]));
  return { p, base: sideOf(p.dir, before.map), head: sideOf(p.dir, after.map), diff: changes(p.dir, p.first, head) };
}

test("a changed part is shown with its old and new lines and with the code it uses", async () => {
  const { p, base, head, diff } = await renamedAnswer();
  try {
    const [chunk, ...others] = chunksOf(base, head, diff);
    assert.equal(others.length, 0);
    assert.match(chunk!.text, /^-\t.*gross_price\(3\)/m);
    assert.match(chunk!.text, /^\+4\t.*gross_price\(4\)/m);
    assert.match(chunk!.around, /app\/prices\.py#gross_price, used by it/);
  } finally {
    p.done();
  }
});

test("the second reading settles what is in doubt, adds an answer that does not fit, and leaves what is meant", async () => {
  const { p, base, head, diff } = await renamedAnswer();
  try {
    const finding = (id: string, intent: "unclear" | "meant" | "looks wrong") => ({ id, title: id, before: "", after: "", see: "", entries: [], at: [], file: "app/views.py", line: 4, intent, why: "", severity: "low" as const, check: "confirmed" as const, checkReason: "" });
    const way = (line: number, fits: boolean, problem: string | null) => ({ line, when: "always", answer: "cart.html", compare: "none", fits, problem, expected: null, severity: "low" });
    const settled: string[] = [];
    const ask: Ask = async (q) => {
      if (q.system.startsWith("You check how a program answers")) return { value: q.schema.parse({ ways: [way(4, false, "wrong price"), way(4, true, null)] }), inputTokens: 1, outputTokens: 1 };
      settled.push(...[...q.user.matchAll(/^(C\d+) at/gm)].map((m) => m[1]!));
      const v = (id: string, verdict: string, sameAs: string | null = null) => ({ id, reason: "r", sameAs, verdict });
      return { value: q.schema.parse({ verdicts: [v("C1", "a person must decide"), v("C3", "not true"), v("C4", "wrong", "C1")] }), inputTokens: 1, outputTokens: 1 };
    };
    const r = await closeReading(base, head, diff, [finding("C1", "unclear"), finding("C2", "meant"), finding("C3", "looks wrong")], ask, { read: false, ways: true });
    assert.deepEqual(settled, ["C1", "C3", "C4"]);
    // C4 is the same problem as C1, which takes over the harder verdict
    assert.deepEqual(r.findings.map((f) => [f.id, f.intent, f.check]), [["C1", "looks wrong", "confirmed"], ["C2", "meant", "confirmed"], ["C3", "looks wrong", "refuted"]]);
  } finally {
    p.done();
  }
});

test("two answers are equal when only times and new ids differ", () => {
  const answer = (body: string, status = 200) => ({ status, head: [], body });
  const id = (c: string) => c.repeat(24);
  assert.equal(difference(answer(`{"id":"${id("a")}","at":"2026-01-01T00:00:00Z"}`), answer(`{"id":"${id("b")}","at":"2026-02-02T00:00:00Z"}`), ""), undefined);
  assert.match(difference(answer(id("a")), answer(id("b")), id("a"))!, /<new id>/);
  assert.match(difference(answer("ok"), answer("ok", 500), "")!, /old: status 200[\s\S]*new: status 500/);
});
