/** The test data auto-tester itself gets: DVinyl's QA fixture and one account per role. Not the data of the truth trace. */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const require = createRequire("/app/package.json");
const mongoose = require("mongoose");
const { EJSON, ObjectId } = mongoose.mongo.BSON;
const f = JSON.parse(readFileSync(process.argv[2], "utf8"));
const password = "tool-pass-1";
const hash = require("bcrypt").hashSync(password, 4);
const revive = (v) => (Array.isArray(v) ? v.map(revive) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([a, b]) => [a, revive(b)])) : typeof v === "string" && /^[0-9a-f]{24}$/.test(v) ? new ObjectId(v) : typeof v === "string" && /^\d{4}-\d\d-\d\dT/.test(v) ? new Date(v) : v);
const seed = Object.fromEntries(["users", "albums", "settings", "collections"].map((k) => [k, revive(f[k])]));
const old = new Date("2026-11-01T00:00:00Z");
Object.assign(seed.users[0], { password: hash, lastChange: old });
const main = seed.collections[0];
const logins = { admin: seed.users[0].email };
["editor", "viewer", "outsider"].forEach((name, i) => {
  const _id = new ObjectId(`6af0e800000000000000000${i + 1}`);
  seed.users.push({ ...seed.users[0], _id, username: name, email: `${name}@example.test`, isAdmin: false, lastActiveCollectionId: name === "outsider" ? null : main._id });
  if (name !== "outsider") main.members.push({ user: _id, role: name });
  logins[name] = `${name}@example.test`;
});
process.stdout.write(EJSON.stringify({ seed, logins, password }));
