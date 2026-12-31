/** Test data for trace.mjs: DVinyl's QA fixture plus people of every role, a second collection, share links. */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const require = createRequire("/app/package.json");
const mongoose = require("mongoose");
const bcrypt = require("bcrypt");
const { EJSON, ObjectId } = mongoose.mongo.BSON;
const f = JSON.parse(readFileSync(process.argv[2], "utf8"));
const password = "trace-pass-1"; // only for the throwaway instance
const hash = bcrypt.hashSync(password, 4);
let next = 0x100;
const oid = () => `6af0e700000000000000${(next++).toString(16).padStart(4, "0")}`;
const O = (s) => new ObjectId(s);
const ids = {};
const old = new Date("2026-11-01T00:00:00Z");
const revive = (v, k) =>
  Array.isArray(v) ? v.map((x) => revive(x, k)) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([a, b]) => [a, revive(b, a)])) : typeof v === "string" && /^[0-9a-f]{24}$/.test(v) ? O(v) : typeof v === "string" && /^\d{4}-\d\d-\d\dT/.test(v) ? new Date(v) : v;
const c = { users: revive(f.users), albums: revive(f.albums), settings: revive(f.settings), collections: revive(f.collections) };
const main = c.collections[0]._id;
ids.main = String(main);
ids.second = oid();
const user = (name, x = {}) => {
  const _id = O(oid());
  c.users.push({ _id, username: name, email: `${name}@example.test`, password: hash, img: "/ressources/no-pp.jpg", isAdmin: false, theme: "dark", language: "en", currency: "USD", pluginData: {}, lastActiveCollectionId: main, lastChange: old, __v: 0, ...x });
  return _id;
};
Object.assign(c.users[0], { password: hash, lastChange: old });
const admin = c.users[0]._id;
ids.adminId = String(admin);
const u = {
  admin2: user("admin2", { isAdmin: true }),
  cadmin: user("cadmin"),
  editor: user("editor"),
  viewer: user("viewer"),
  both: user("both"),
  sso: user("sso", { oidc: { sub: "sub-1", linkedAt: old } }),
  outsider: user("outsider", { lastActiveCollectionId: O(ids.second) }),
  ownerTwo: user("ownertwo", { lastActiveCollectionId: O(ids.second) }),
  homeless: user("homeless", { lastActiveCollectionId: null }),
  lonely: user("lonely", { lastActiveCollectionId: null }),
  // changed the password after signing in
  stale: user("stale", { lastChange: new Date("2036-01-01T00:00:00Z") }),
};
for (const [k, v] of Object.entries(u)) ids[k] = String(v);
c.collections[0].members.push({ user: u.cadmin, role: "admin" }, { user: u.editor, role: "editor" }, { user: u.viewer, role: "viewer" }, { user: u.both, role: "editor" }, { user: u.sso, role: "viewer" });
const link = (token, x) => ({ _id: O(oid()), token, label: token, enabled: true, scope: [], ...x });
Object.assign(ids, { linkAll: "share-all-0001", linkCd: "share-cd-0002", linkOff: "share-off-0003", linkOther: "share-other-0004" });
c.collections[0].shareLinks = [link(ids.linkAll), link(ids.linkCd, { scope: [{ _id: O(oid()), pluginId: "music", formats: ["cd"] }] }), link(ids.linkOff, { enabled: false })];
c.collections.push({ _id: O(ids.second), name: "Second", slug: "second", createdBy: u.ownerTwo, isDefault: false, members: [{ user: u.ownerTwo, role: "admin" }, { user: u.outsider, role: "editor" }, { user: u.both, role: "editor" }], shareLinks: [link(ids.linkOther)], created_at: old, updated_at: old, __v: 0 });
const album = (key, x) => {
  const { _id, ...like } = c.albums.find((a) => a.kind === (x.kind ?? "Music"));
  ids[key] = oid();
  c.albums.push({ ...like, _id: O(ids[key]), added_at: new Date(`2026-10-${10 + c.albums.length % 18}T00:00:00Z`), sort_title: x.title.toLowerCase(), ...x });
};
album("hidden", { title: "Hidden Album", genre: "Rock", genres: ["Rock"] });
album("wish", { title: "Second Wished", in_wishlist: true });
album("cd", { title: "Compact Fixture", media_type: "cd", format_type: "CD", genre: "Jazz", genres: ["Jazz"], styles: ["Hard"], year: "1984", artist: "Zed" });
album("secret", { title: "Secret fixture of others", collection: O(ids.second), owner: u.ownerTwo });
album("show", { kind: "Dvd", title: "Long Show", media_type: "tv", tmdb_id: 500 });
album("season", { kind: "Dvd", title: "Long Show season 1", media_type: "tv", season: 1, tmdb_id: 500, parent: O(ids.show), episodes: [{ _id: O(oid()), number: 1, name: "Pilot", runtime: 40, watched: false, rating: 3, notes: "old" }, { _id: O(oid()), number: 2, name: "Next", runtime: 41, watched: true }] });
album("noGenre", { title: "Hidden by genre", genre: "Secret", genres: ["Secret"] });
ids.track = oid();
const one = c.albums.find((a) => String(a._id) === "6af0e68a5398e20de3841e1d");
Object.assign(one, { barcode: "0601234567", location: "Shelf", tracklist: [{ _id: O(ids.track), position: "A1", title: "Opening", duration: "3:10", rating: 2, tags: ["x"], notes: "", lyrics: "la la" }, { _id: O(oid()), position: "A2", title: "Second", duration: "4:00", tags: [] }], discogs_id: 1234, modified_by: u.editor, modified_at: old, extra: { extra_note: "before" } });
const s = c.settings[0];
s.visibility.hiddenItems = [O(ids.hidden)];
s.visibility.hiddenGenres = ["Secret"];
s.mergeDuplicates = true;
s.pluginExtraFields = { music: [{ name: "extra_note", label: "Note", type: "text" }, { name: "extra_date", label: "Bought", type: "date" }, { name: "extra_tags", label: "Tags", type: "tags" }, { name: "extra_flag", label: "Signed", type: "boolean" }] };
const { _id: _s, ...rest } = s;
c.settings.push({ ...rest, _id: O(oid()), collection: O(ids.second), siteName: "Second", pluginExtraFields: {}, visibility: { applyToAdmin: false, hiddenItems: [], hiddenGenres: [], hiddenTypes: [] } });
c.loginlogs = [1, 2, 3].map((d) => ({ _id: O(oid()), user: admin, username: "qa-admin", email: "qa@example.test", ip: `10.0.0.${d}`, country: "XX", city: "x", userAgent: "t", status: "success", timestamp: new Date(`2026-11-0${d}T00:00:00Z`), __v: 0 }));
ids.ip = oid();
c.blockedips = [{ _id: O(ids.ip), ip: "6.6.6.6", createdAt: old, __v: 0 }];
c.instancesettings = [{ _id: O(oid()), key: "instance", allowMemberCollectionCreation: true, maxCollectionsPerUser: 2, created_at: old, updated_at: old, __v: 0 }];
c.pricehistories = [{ _id: O(oid()), collection: O(ids.second), capturedAt: old, value: 5, minValue: 1, maxValue: 9, currency: "USD", itemCount: 1, __v: 0 }];
ids.logins = Object.fromEntries([["admin", c.users[0].email], ...Object.keys(u).filter((k) => k !== "lonely").map((k) => [k, k === "ownerTwo" ? "ownertwo@example.test" : `${k}@example.test`])]);
process.stdout.write(EJSON.stringify({ password, collections: { ...c, ids } }));
