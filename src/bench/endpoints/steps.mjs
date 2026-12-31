/** Inside the app's container: runs scenarios from stdin against the running app, each from the same data. */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import http from "node:http";
const require = createRequire("/app/package.json");
const mongoose = require("mongoose");
const { EJSON } = mongoose.mongo.BSON;
const { seed, logins, password } = EJSON.parse(readFileSync("/lab/tool-seed.json", "utf8"));
const scenarios = JSON.parse(readFileSync(process.argv[2], "utf8"));
await mongoose.connect(process.env.MONGODB_URL);
const db = mongoose.connection.db;
const reset = async () => {
  for (const { name } of await db.listCollections().toArray()) if (!name.startsWith("system.")) await db.collection(name).deleteMany({});
  for (const [name, docs] of Object.entries(seed)) if (docs.length) await db.collection(name).insertMany(docs.map((d) => ({ ...d })));
};
const send = (method, path, body, type, cookie) =>
  new Promise((done) => {
    let req;
    try {
      req = http.request({ host: "127.0.0.1", port: 3099, method, path: encodeURI(decodeURI(path)), headers: { ...(cookie ? { cookie } : {}), ...(body ? { "content-type": type, "content-length": Buffer.byteLength(body) } : {}) } }, (res) => {
        const parts = [];
        res.on("data", (d) => parts.push(d)).on("error", () => {});
        res.on("close", () => done({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
      });
    } catch (e) {
      return done({ status: -1, headers: {}, body: Buffer.from(`the request could not be sent: ${e.message}`) });
    }
    req.setTimeout(6000, () => req.destroy(new Error("no answer within 6 seconds")));
    req.on("error", (e) => done({ status: 0, headers: {}, body: Buffer.from(e.message) }));
    if (body) req.write(body);
    req.end();
  });
const cookies = (jar, set = []) => { for (const c of set) { const [kv] = c.split(";"); const at = kv.indexOf("="); jar.set(kv.slice(0, at), kv.slice(at + 1)); } };
await reset();
const jars = {};
for (const [name, email] of Object.entries(logins)) {
  const r = await send("POST", "/login", JSON.stringify({ email, password }), "application/json");
  cookies((jars[name] = new Map()), r.headers["set-cookie"]);
}
const out = [];
let silent = 0;
for (const s of scenarios) {
  await reset();
  const mine = Object.fromEntries(Object.entries(jars).map(([k, v]) => [k, new Map(v)]));
  const kept = {};
  const answers = [];
  for (const step of s.steps) {
    if (silent > 6) { answers.push({ status: 0, head: [], body: "the application does not answer any more" }); continue; }
    const fill = (x) => x?.replace(/\{\{(\w+)\}\}/g, (_, k) => kept[k] ?? `no-${k}`);
    const jar = (mine[step.as] ??= new Map());
    const r = await send(step.method, fill(step.path), fill(step.json) ?? fill(step.form), step.json ? "application/json" : "application/x-www-form-urlencoded", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
    silent = r.status === 0 ? silent + 1 : 0;
    cookies(jar, r.headers["set-cookie"]);
    const type = r.headers["content-type"] ?? "";
    const text = /image|zip|octet|font/.test(type) ? `(${r.body.length} bytes)` : r.body.toString();
    if (step.keep) try { kept[step.keep.name] = new RegExp(step.keep.pattern).exec(text)?.[1]; } catch {}
    answers.push({ status: r.status, head: [r.headers.location && `to ${r.headers.location}`, type && type.split(";")[0], ...(r.headers["set-cookie"] ?? []).filter((c) => !c.startsWith("connect.sid")).map((c) => `sets cookie ${c.split("=")[0]}`)].filter(Boolean), body: text.slice(0, 400_000) });
  }
  out.push(answers);
}
process.stdout.write(JSON.stringify(out), () => process.exit(0));
