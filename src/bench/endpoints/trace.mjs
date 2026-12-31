/**
 * Ground truth for the endpoint benchmark, written by hand for DVinyl and never shown to
 * auto-tester. Runs inside the app's container, next to the app:
 *   node trace.mjs <seed.json>   -> one JSON line per request on stdout
 * Each request starts from the same database. What counts is what a caller or the owner of the
 * data can notice: status, target, cookies, body, and what changed in the database.
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import http from "node:http";
const require = createRequire("/app/package.json");
const mongoose = require("mongoose");
const { EJSON } = mongoose.mongo.BSON;

const BASE = "http://127.0.0.1:3099";
const { collections: seed, password } = EJSON.parse(readFileSync(process.argv[2], "utf8"));
await mongoose.connect(process.env.MONGODB_URL);
const db = mongoose.connection.db;
const TABLES = ["users", "albums", "settings", "collections", "loginlogs", "blockedips", "instancesettings", "customplugins", "pricehistories"];

async function reset() {
  await Promise.all(
    TABLES.map(async (t) => {
      await db.collection(t).deleteMany({});
      if (seed[t]?.length) await db.collection(t).insertMany(seed[t].map((d) => ({ ...d })));
    }),
  );
}
const dump = async () => Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, await db.collection(t).find({}).toArray()])));

const flat = (v, path, out) => {
  if (v && typeof v === "object" && !(v instanceof Date) && !v._bsontype) for (const [k, x] of Object.entries(v)) flat(x, `${path}.${k}`, out);
  else out.push(`${path}=${v instanceof Date ? v.toISOString() : String(v)}`);
  return out;
};
const known = new Set(Object.values(seed).flat().flatMap((d) => JSON.stringify(d).match(/\b[0-9a-f]{24}\b/g) ?? []));
const today = Date.now();
/** values that no two runs share: new ids, times, tokens, hashes */
const norm = (s) =>
  s
    .replace(/\b[0-9a-f]{24}\b/g, (id) => (known.has(id) ? id : "<new-id>"))
    .replace(/\$2[aby]\$\d\d\$[./A-Za-z0-9]{53}/g, "<hash>")
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, (t) => (Math.abs(Date.parse(t) - today) < 864e5 ? "<now>" : t))
    .replaceAll(new Date(today).toLocaleDateString("en-US", { month: "2-digit", day: "2-digit", year: "numeric" }), "<today>")
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "<jwt>")
    .replace(/s%3A[\w%.-]+/g, "<session>")
    .replace(/-run\d/g, "-run");

const lines = (d) => Object.entries(d).flatMap(([t, docs]) => docs.flatMap((x) => flat(x, `${t}[${known.has(String(x._id)) ? x._id : "new"}]`, []))).map(norm);

function dbDiff(before, after) {
  const n = new Map();
  for (const l of before) n.set(l, (n.get(l) ?? 0) - 1);
  for (const l of after) n.set(l, (n.get(l) ?? 0) + 1);
  return [...n].flatMap(([l, c]) => (c ? [`${c < 0 ? "-" : "+"} ${l}`] : [])).sort();
}

function send(method, path, { body, form, headers = {}, cookie, raw } = {}) {
  let data;
  if (raw) data = raw;
  else if (form) {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(form)) for (const x of [v].flat()) p.append(k, x);
    data = p.toString();
    headers = { "content-type": "application/x-www-form-urlencoded", ...headers };
  } else if (body !== undefined) {
    data = JSON.stringify(body);
    headers = { "content-type": "application/json", ...headers };
  }
  return new Promise((done) => {
    const req = http.request(BASE + path, { method, headers: { ...headers, ...(cookie ? { cookie } : {}), ...(data ? { "content-length": Buffer.byteLength(data) } : {}) } }, (res) => {
      const parts = [];
      res.on("data", (d) => parts.push(d));
      res.on("end", () => done({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
      res.on("error", (e) => done({ status: 0, headers: {}, body: Buffer.from(e.code ?? "cut") }));
    });
    req.setTimeout(8000, () => req.destroy(new Error("timeout")));
    req.on("error", (e) => done({ status: 0, headers: {}, body: Buffer.from(e.message === "timeout" ? "timeout" : "no answer") }));
    if (data) req.write(data);
    req.end();
  });
}

const ALBUM = "6af0e68a5398e20de3841e1d"; // first fixture album
const S = seed.ids;
const cases = [];
const add = (as, method, path, opts = {}) => cases.push({ as, method, path, ...opts });
const all = (roles, method, path, opts) => roles.forEach((r) => add(r, method, path, opts));
const P = { music: "/album", books: "/book", dvd: "/dvd", games: "/game", lego: "/lego" };
const first = (kind) => String(seed.albums.find((a) => a.kind === kind && String(a.collection) === S.main && !a.in_wishlist)._id);
const own = { music: ALBUM, books: first("Book"), dvd: first("Dvd"), games: first("Game"), lego: first("Lego") };
const NOPE = "6af0e68a5398e20de3849999";

// access rules: every role on the pages and actions that are limited
for (const p of ["/admin", "/admin/instance", "/admin/personnalisation", "/create-plugin", "/settings", "/manual-add", "/collection", "/wishlist", "/search?q=fixture", "/", "/backup/export", "/backup/collection/export", "/backup/collection/export-csv", "/album/" + ALBUM, "/album/edit/" + ALBUM, "/admin/api/search-collection?q=fixture", "/api/collection/ids"]) all(["anon", "viewer", "editor", "cadmin", "admin", "outsider", "homeless"], "GET", p);
for (const [p, b] of [
  ["/admin/members/invite", { identifier: "outsider", role: "editor" }],
  ["/admin/instance/settings", { allowMemberCollectionCreation: "on", maxCollectionsPerUser: "2" }],
  ["/admin/collections/create", { name: "Try" }],
  ["/admin/block-ip", { ipAddress: "9.9.9.9" }],
  ["/admin/share/create", { label: "x" }],
  ["/admin/delete-last-items", { count: 1, kind: "Music" }],
  ["/admin/modules/save", { musicActive: "on" }],
  ["/admin/visibility/save", { applyToAdmin: "on" }],
  ["/admin/personnalisation/save", { homePreset: "ocean" }],
  ["/admin/delete-user", { userId: S.lonely }],
  ["/admin/reset-password", { userId: S.lonely }],
  ["/save-music", { title: "Role check", artist: "A", year: "2001", quantity: "1" }],
  ["/collection/labels", { ids: [ALBUM] }],
  ["/import/csv/preview", { csv: "title,artist\nA,B\n" }],
  ["/create-plugin/customize/music", { icon: "fa-music" }],
  [`/api/album/${ALBUM}/move-to-wishlist`, {}],
  ["/settings/update-theme", { theme: "light" }],
]) all(["anon", "viewer", "editor", "cadmin"], "POST", p, { body: b });
all(["anon", "viewer", "outsider", "editor"], "DELETE", `/api/album/${ALBUM}`);

// sign in and out
const mail = "wrong-run{{run}}@example.test";
add("anon", "GET", "/login"); add("anon", "GET", "/login?error=x");
add("anon", "POST", "/login", { body: { email: "editor@example.test", password } });
add("anon", "POST", "/login", { body: { email: "editor@example.test", password }, headers: { "x-forwarded-for": "10.1.2.3, 4.4.4.4", "user-agent": "trace" } });
add("anon", "POST", "/login", { body: { email: "lonely@example.test", password: "wrong" } });
add("anon", "POST", "/login", { body: { email: "lonely@example.test", password } });
for (let i = 0; i < 5; i++) add("anon", "POST", "/login", { body: { email: mail, password: "x" } });
add("editor", "GET", "/logout"); add("anon", "GET", "/logout");
add("anon", "GET", "/setup"); add("admin", "POST", "/setup", { body: { username: "a", email: "a@b.co", password: "secret1" } });
add("anon", "GET", "/collection", { headers: { "x-forwarded-for": "6.6.6.6" } });
add("anon", "GET", "/nothing-here"); add("anon", "GET", "/manifest.json"); add("anon", "GET", "/sw.js");
add("stale", "GET", "/settings");
add("anon", "GET", "/setup", { empty: true }); add("anon", "GET", "/collection", { empty: true });
add("anon", "POST", "/setup", { empty: true, body: { username: "boss", email: "boss@example.test", password: "secret-1", language: "de" } });
add("anon", "POST", "/setup", { empty: true, body: { username: "boss", email: "", password: "secret-1" } });

// settings of a person
for (const u of ["editor", "viewer", "nobody-has-this"]) add("editor", "POST", "/settings/check-username", { body: { username: u } });
for (const u of ["editor", "viewer", "new-name"]) add("editor", "POST", "/settings/update-username", { body: { username: u } });
add("editor", "POST", "/settings/update-password", { body: { currentPassword: password, newPassword: "another-1" } });
add("editor", "POST", "/settings/update-password", { body: { currentPassword: "bad", newPassword: "another-1" } });
add("sso", "POST", "/settings/update-password", { body: { currentPassword: "bad", newPassword: "another-1" } });
for (const t of ["light", "dark", "pink"]) add("editor", "POST", "/settings/update-theme", { body: { theme: t } });
for (const l of ["fr", "xx"]) add("editor", "POST", "/settings/update-language", { body: { language: l } });
add("editor", "POST", "/settings/update-language", { body: { language: "de" }, headers: { referer: "/collection" } });
for (const c of ["EUR", "GBP", "YEN"]) add("editor", "POST", "/settings/update-currency", { body: { currency: c } });
add("sso", "POST", "/settings/oidc/unlink", { body: {} });
add("editor", "POST", "/settings/remove-avatar", { body: {} });
add("editor", "POST", "/settings/upload-avatar", { body: {} });
const multipart = (name, file, type, bytes) => ({ raw: Buffer.concat([Buffer.from(`--B\r\ncontent-disposition: form-data; name="${name}"; filename="${file}"\r\ncontent-type: ${type}\r\n\r\n`), bytes, Buffer.from("\r\n--B--\r\n")]), headers: { "content-type": "multipart/form-data; boundary=B" } });
const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
add("editor", "POST", "/settings/upload-avatar", multipart("avatar", "a.jpg", "image/jpeg", jpg));
add("editor", "POST", "/settings/upload-avatar", multipart("avatar", "a.txt", "text/plain", Buffer.from("hello")));
for (const r of ["viewer", "editor"]) add(r, "POST", "/api/item-images/upload", multipart("image", "a.jpg", "image/jpeg", jpg));
add("editor", "POST", "/api/item-images/upload", multipart("image", "a.jpg", "image/jpeg", Buffer.from("no picture")));
add("editor", "POST", "/api/item-images/upload", { body: {} });

// the shelf
for (const q of ["search=one", "search=qa+ensemble", "search=(", "search=" + ALBUM, "search=0601234567", "type=music", "type=books", "type=dvd", "type=nope", "type=music&format=vinyl", "type=music&format=cd", "type=dvd&format=bluray", "genre=Rock", "genre=Rock,Jazz", "style=Hard", "location=Shelf", "artist=QA+Ensemble", "decade=1990", "type=games&platform=PC", "sort=title_asc", "sort=title_desc", "sort=year_asc", "sort=year_desc", "sort=added_asc", "sort=artist_asc", "limit=3", "limit=3&page=2", "limit=0", "limit=9999", "page=-1", "search=one&filterMode=hide", "genre=Rock&filterMode=hide", "type=music&genre=Rock&filterMode=hide", "msg=saved"]) add("editor", "GET", "/collection?" + q);
for (const q of ["", "type=music", "search=wished", "sort=title_asc"]) add("viewer", "GET", "/wishlist?" + q);
add("editor", "GET", "/collection", { cookies: "sortPref=title_asc; limitPref=4" });
for (const q of ["", "q=a", "q=fixture", "q=fixture&page=2", "q=QA+Ensemble", "q=.*", "q=secret", "q=hidden", "q=season"]) for (const r of ["viewer", "cadmin", "both"]) add(r, "GET", "/search?" + q);
add("editor", "GET", "/?msg=error_collection_quota");
for (const r of ["editor", "viewer"]) for (const t of ["", "?type=music", "?type=dvd", "?type=nope"]) add(r, "GET", "/manual-add" + t);

// items of each module
const item = {
  music: { title: "New Album", artist: "Someone", year: "2020", media_type: "cd", label: "Lab", genres: "Rock, Pop", styles: "Hard", barcode: "123", quantity: "2", location: "Box", comments: "c", discogs_id: "77", tracklist_json: JSON.stringify([{ position: "A1", title: "One", duration: "3:00" }]) },
  books: { title: "New Book", author: "Writer", year: "2020", isbn: "9780000000001", quantity: "1", genres: "Novel" },
  dvd: { title: "New Film", director: "Dir", year: "2020", format: "bluray", tmdb_id: "88", watchStatus: "watched", quantity: "1" },
  games: { title: "New Game", developer: "Dev", year: "2020", platform: "PC", quantity: "1" },
  lego: { title: "New Set", theme: "Space", year: "2020", set_num: "100-1", quantity: "1" },
};
for (const [id, prefix] of Object.entries(P)) {
  const x = own[id];
  add("editor", "GET", `${prefix}/${x}`); add("viewer", "GET", `${prefix}/${x}`); add("share", "GET", `${prefix}/${x}`);
  add("editor", "GET", `${prefix}/${x}?from=/collection%3Fpage%3D2`); add("editor", "GET", `${prefix}/${x}?from=//evil.example`);
  add("editor", "GET", `${prefix}/${NOPE}`); add("editor", "GET", `${prefix}/not-an-id`); add("editor", "GET", `${prefix}/edit/${x}`); add("editor", "GET", `${prefix}/edit/${NOPE}`);
  add("editor", "GET", `${prefix}/${own[id === "music" ? "books" : "music"]}`);
  add("editor", "GET", `${prefix}/${x}/label`); add("editor", "GET", `${prefix}/${x}/label?type=barcode`);
  add("editor", "GET", `/add-${id}`); add("editor", "GET", `/add-${id}/manual`);
  add("editor", "POST", `/save-${id}`, { body: item[id] });
  add("editor", "POST", `/save-${id}`, { form: { ...item[id], in_wishlist: "true" } });
  add("editor", "POST", `/save-${id}`, { body: { ...item[id], mongo_id: x, return_to: "/collection?page=2" } });
  add("editor", "POST", `/save-${id}`, { body: { ...item[id], mongo_id: x, quantity: "", added_at: "2020-01-02", return_to: "https://evil.example/" } });
  add("editor", "POST", `/save-${id}`, { body: { ...item[id], mongo_id: NOPE } });
  add("editor", "POST", `/save-${id}`, { body: { title: "" } });
  const have = seed.albums.find((a) => String(a._id) === x);
  add("editor", "POST", `/save-${id}`, { body: { ...item[id], ...Object.fromEntries(Object.entries(have).filter(([, v]) => typeof v === "string" && v)), quantity: "3", barcode: "555" } });
  add("editor", "DELETE", `/api${prefix}/${x}`); add("editor", "DELETE", `/api${prefix}/${NOPE}`); add("both", "DELETE", `/api${prefix}/${S.secret}`);
  add("editor", "POST", `/api${prefix}/${x}/move-to-wishlist`, { body: {} }); add("editor", "POST", `/api${prefix}/${x}/move-to-collection`, { body: {} }); add("editor", "POST", `/api${prefix}/${NOPE}/move-to-collection`, { body: {} });
  add("editor", "POST", `/api${prefix}/${NOPE}/refresh-info`, { body: {} }); add("editor", "POST", `/api${prefix}/${x}/refresh-info`, { body: {} });
  add("editor", "POST", `/search-${id}`, { body: { query: "" } }); add("editor", "POST", `/search-${id}`, { body: { query: "abc" } });
  add("editor", "GET", `/confirm-${id}/1`);
}
add("editor", "POST", "/save-music", { body: { ...item.music, extra_note: "kept", extra_date: "2020-02-03", extra_tags: "a, b", extra_flag: "on", barcode_locked: "on" } });
add("editor", "POST", "/save-music", { body: { ...item.music, images: ["/uploads/items/x.jpg", "https://example.test/b.jpg"] } });
add("editor", "POST", "/save-music", { form: { ...item.music, images: ["https://example.test/a.jpg", "https://example.test/b.jpg"] } });
add("editor", "GET", `/album/${S.wish}`); add("share", "GET", `/album/${S.wish}`); add("viewer", "GET", `/album/${S.hidden}`); add("cadmin", "GET", `/album/${S.hidden}`); add("editor", "GET", `/album/${S.secret}`);
add("editor", "GET", `/dvd/${S.season}`); add("editor", "GET", `/dvd/${S.show}`); add("editor", "GET", `/dvd/${S.season}/episodes`); add("editor", "GET", `/dvd/${NOPE}/episodes`);
add("editor", "DELETE", `/api/dvd/${S.show}`); add("editor", "POST", `/api/dvd/${S.show}/move-to-wishlist`, { body: {} });
for (const b of [{ watched: true }, { rating: 4 }, { rating: 0 }, { rating: 6 }, { rating: 5 }, { notes: " hi " }, { notes: "" }, {}]) add("editor", "POST", `/api/dvd/${S.season}/episode/1/meta`, { body: b });
add("viewer", "POST", `/api/dvd/${S.season}/episode/1/meta`, { body: { watched: true } }); add("editor", "POST", `/api/dvd/${S.season}/episode/9/meta`, { body: { watched: true } }); add("editor", "POST", `/api/dvd/bad/episode/1/meta`, { body: { watched: true } });
for (const b of [{ rating: 4 }, { rating: 0 }, { rating: 7 }, { tags: ["a", "b"] }, { notes: "n" }, { bpm: 120, key: "Am" }, { bpm: "x" }, {}]) add("editor", "POST", `/api/album/${ALBUM}/track/${S.track}/meta`, { body: b });
add("viewer", "POST", `/api/album/${ALBUM}/track/${S.track}/meta`, { body: { rating: 4 } }); add("editor", "POST", `/api/album/${ALBUM}/track/${NOPE}/meta`, { body: { rating: 4 } });
add("editor", "GET", `/api/album/${ALBUM}/track/${S.track}/lyrics`); add("editor", "GET", "/api/estimate/1"); add("cadmin", "GET", "/api/search-discogs-gallery?q=x"); add("cadmin", "POST", "/api/batch-update-barcodes", { body: {} });
for (const b of [{ ids: [ALBUM, own.books], type: "qr" }, { ids: [ALBUM, own.books], type: "barcode" }, { ids: [S.hidden, S.secret, S.wish, S.season] }, { ids: [] }, { ids: ["bad"] }]) add("editor", "POST", "/collection/labels", { body: b });

// collections, members, users
for (const r of ["editor", "admin", "homeless", "outsider"]) add(r, "POST", "/collection/create", { body: { name: " Mine " } });
add("editor", "POST", "/collection/create", { body: { name: "" } });
for (const [r, id, x] of [["both", S.second, {}], ["editor", S.second, {}], ["both", S.second, { redirectTo: "/wishlist" }], ["both", S.second, { redirectTo: "//evil.example" }], ["both", "bad", {}]]) add(r, "POST", "/collection/switch", { body: { collectionId: id, ...x }, headers: { referer: "/collection?page=3" } });
for (const [r, id, n] of [["cadmin", S.main, "Renamed"], ["cadmin", S.second, "Stolen"], ["admin", S.second, "Renamed"], ["admin", S.main, " "], ["admin", "bad", "x"]]) add(r, "POST", `/admin/collections/${id}/rename`, { body: { name: n } });
for (const id of [S.main, S.second, NOPE, "bad"]) add("admin", "POST", `/admin/collections/${id}/delete`, { body: {} });
for (const n of ["Films", "Vinyl", " "]) add("admin", "POST", "/admin/collections/create", { body: { name: n } });
for (const [u, role] of [[S.lonely, "editor"], [S.lonely, "boss"], [S.editor, "admin"], [NOPE, "viewer"], ["bad", "viewer"]]) add("admin", "POST", `/admin/instance/collections/${S.main}/members/add`, { body: { userId: u, role } });
for (const [u, role] of [[S.editor, "admin"], [S.editor, "boss"], [S.lonely, "admin"]]) add("admin", "POST", `/admin/instance/collections/${S.main}/members/role`, { body: { userId: u, role } });
for (const u of [S.editor, S.lonely, "bad"]) add("admin", "POST", `/admin/instance/collections/${S.main}/members/remove`, { body: { userId: u } });
for (const [u, role] of [[S.viewer, "editor"], [S.cadmin, "viewer"], [S.adminId, "viewer"], [S.lonely, "editor"], [S.viewer, "boss"]]) add("cadmin", "POST", "/admin/members/role", { body: { userId: u, role } });
for (const u of [S.viewer, S.cadmin, S.adminId, S.lonely, "bad"]) add("cadmin", "POST", "/admin/members/remove", { body: { userId: u } });
add("ownerTwo", "POST", "/admin/members/remove", { body: { userId: S.ownerTwo } }); add("ownerTwo", "POST", "/admin/members/role", { body: { userId: S.both, role: "admin" } });
add("admin", "POST", "/admin/members/role", { body: { userId: S.cadmin, role: "viewer" } });
for (const b of [{ identifier: "outsider", role: "editor" }, { identifier: "LONELY@example.test" }, { identifier: "editor" }, { identifier: "ghost" }, { identifier: " " }]) add("cadmin", "POST", "/admin/members/invite", { body: b });
for (const b of [{ username: "fresh", email: "Fresh@Example.test", role: "editor" }, { username: "fresh", email: "bad" }, { username: "editor", email: "e2@example.test" }]) { add("cadmin", "POST", "/admin/members/create", { body: b }); add("admin", "POST", "/admin/add-user", { body: b }); }
for (const u of [S.viewer, S.both, S.adminId, S.lonely, "bad"]) add("cadmin", "POST", "/admin/members/reset-password", { body: { userId: u } });
add("admin", "POST", "/admin/members/reset-password", { body: { userId: S.both } });
for (const u of [S.viewer, S.adminId, S.admin2, NOPE]) { add("admin", "POST", "/admin/reset-password", { body: { userId: u } }); add("admin", "POST", "/admin/delete-user", { body: { userId: u } }); }
for (const ip of ["9.9.9.9", "6.6.6.6"]) add("admin", "POST", "/admin/block-ip", { body: { ipAddress: ip } });
add("admin", "POST", "/admin/unblock-ip", { body: { ipId: S.ip } });
for (const c of ["1", "2", "0", "-1", "x"]) add("admin", "POST", "/admin/delete-last-logs", { body: { count: c } });
for (const [c, k] of [["1", "Music"], ["2", "Music"], ["1", "Dvd"], ["0", "Music"], ["1", "Nope"]]) add("cadmin", "POST", "/admin/delete-last-items", { body: { count: c, kind: k } });
add("cadmin", "GET", "/admin?msg=saved"); add("admin", "GET", "/admin/instance?msg=saved");

// share links
for (const [t, r] of [[S.linkAll, "anon"], [S.linkCd, "anon"], [S.linkOff, "anon"], ["none", "anon"]]) add(r, "GET", `/share/${t}`);
for (const r of ["share", "shareCd", "shareOff"]) for (const p of ["/collection", "/collection?type=books", "/wishlist", "/search?q=fixture", "/", "/admin", `/album/${ALBUM}`, `/album/${S.cd}`, `/book/${own.books}`, `/album/${S.hidden}`]) add(r, "GET", p);
add("cadmin", "POST", "/admin/share/create", { form: { label: " Shelf ", scopeType: ["music", "books", "nope"], scopeTypes: ["music", "books", "nope"], scopePlugins: ["music", "books", "nope"], scopeFormats_music: ["cd", "nope"] } });
for (const t of [S.linkAll, S.linkOff, S.linkOther]) {
  for (const a of ["toggle", "regenerate", "delete"]) add("cadmin", "POST", `/admin/share/${t}/${a}`, { body: {} });
  add("cadmin", "POST", `/admin/share/${t}/scope`, { form: { label: "L", scopeTypes: ["music"], scopePlugins: ["music"], scopeFormats_music: "cd" } });
  add("cadmin", "GET", `/admin/share/${t}/qr.png`);
}

// settings of a collection
add("cadmin", "POST", "/admin/modules/save", { form: { musicActive: "on", booksActive: "on", mergeDuplicates: "on", pluginSetting_music_advancedCD: "on" } });
add("cadmin", "POST", "/admin/modules/save", { form: { nothing: "1" } });
add("cadmin", "POST", "/admin/personnalisation/save", { form: { homePreset: "ocean", musicPreset: "ocean", aspectRatioClass: "aspect-[2/3]", navbarShortcuts: "global_home", statsWidgets: ["total", "cd"], fastAdd: "vinyl" } });
add("cadmin", "POST", "/admin/personnalisation/save", { form: { homePreset: "default", aspectRatioClass: "bad class", fastAdd: "bad" } });
add("cadmin", "POST", "/admin/visibility/save", { form: { applyToAdmin: "true", hiddenItems: JSON.stringify([ALBUM]), hiddenGenres: "Rock", hiddenTypes: ["books"] } });
add("cadmin", "POST", "/admin/visibility/save", { form: { hiddenItems: "{bad" } });
for (const q of ["", "fixture", "qa ensemble", "(", ALBUM, "0601234567", "Opening"]) add("cadmin", "GET", `/admin/api/search-collection?q=${encodeURIComponent(q)}`);
add("editor", "GET", "/admin/api/search-image-universal?q=x&type=music");
for (const [p, b] of [["nope", {}], ["music", { mode: "missing" }], ["lego", {}]]) add("cadmin", "POST", `/admin/refresh-all/${p}`, { body: b });
for (const b of [{ icon: "fa-star" }, { icon: "<b>" }, { formatColors: { vinyl: "bg-red-600/90", cd: "bad" } }, { sortFormats: true }, { cornerField: "year", cornerPosition: "nowhere" }, { cornerField: "nope" }, { cardFields: ["year", "artist", "label", "nope"] }, { extraFields: [{ name: "extra_x", label: "X", type: "text" }] }, { extraFields: [] }, {}]) add("cadmin", "POST", "/create-plugin/customize/music", { body: b });
add("admin", "POST", "/create-plugin/customize/music", { body: { icon: "fa-star", extraFields: [{ label: "Shelf mark", type: "text" }] } }); add("admin", "POST", "/create-plugin/customize/nope", { body: {} });
for (const c of [{ allowMemberCollectionCreation: "true", maxCollectionsPerUser: "500" }, { maxCollectionsPerUser: "0" }, { maxCollectionsPerUser: "x", allowMemberCollectionCreation: "on" }]) add("admin", "POST", "/admin/instance/settings", { body: c });
add("editor", "POST", "/collection/create", { body: { name: "Quota one" } });
// the setting is also held in memory: put the seed's value back
add("admin", "POST", "/admin/instance/settings", { body: { allowMemberCollectionCreation: "on", maxCollectionsPerUser: "2" } });
add("editor", "POST", "/collection/create", { body: { name: "Quota two" } });

// import and export
const csv = "Title;Artist;Year;Format;Genre\nFixture Album One;QA Ensemble;1999;vinyl;Rock\nCsv Album;Csv Band;2003;cd;Jazz\n;No title;2000;cd;\n";
for (const b of [{ csv }, { csv, delimiter: "," }, { csv: "" }, { csv: "a,a\n1,2\n" }, { csv: "\n" }]) add("cadmin", "POST", "/import/csv/preview", { body: b });
const mapping = { title: { column: "Title" }, artist: { column: "Artist" }, year: { column: "Year" } };
for (const b of [{ csv, plugin: "music", mapping }, { csv, plugin: "music", mapping: { title: "Title", artist: "Artist", year: "Year", media_type: "Format", genres: "Genre" } }, { csv, plugin: "nope", mapping }, { csv, plugin: "music", mapping: {} }, { csv: "", plugin: "music" }]) add("cadmin", "POST", "/import/csv", { body: b });
add("cadmin", "POST", "/backup/collection/import", { body: { backupData: JSON.stringify({ collectionName: "X", albums: [{ _id: "6af0e68a5398e20de3847777", title: "Restored", artist: "R", kind: "Music", added_at: "2021-01-01T00:00:00.000Z", in_wishlist: false }], settings: { siteName: "Restored" }, metadata: { type: "collection" } }) } });
add("cadmin", "POST", "/backup/collection/import", { body: { backupData: "{bad" } }); add("cadmin", "POST", "/backup/collection/import", { body: {} }); add("editor", "POST", "/backup/collection/import", { body: {} });
add("admin", "POST", "/backup/import", { body: { backupData: "{bad" } }); add("admin", "POST", "/backup/import", { body: {} }); add("cadmin", "POST", "/backup/import", { body: { users: [] } });
add("admin", "GET", "/backup/export-archive", { statusOnly: true }); add("cadmin", "GET", "/backup/collection/export-archive", { statusOnly: true }); add("editor", "GET", "/backup/collection/export-archive", { statusOnly: true });
add("anon", "GET", "/plugin-assets/music/index.ts"); add("anon", "GET", "/plugin-assets/..%2f/x");

// a module made by the user: last, because it is also held in memory
const custom = { name: "Comics", id: "comics", creatorLabel: "Author", icon: "fa-star", formats: [{ value: "single", label: "Single" }], fields: [] };
add("admin", "POST", "/create-plugin/save", { body: {} }); add("admin", "POST", "/create-plugin/save", { body: { editId: "nope" } }); add("editor", "POST", "/create-plugin/save", { body: custom });
add("admin", "POST", "/create-plugin/delete/music", { body: {} }); add("admin", "POST", "/create-plugin/delete/nope", { body: {} });

export const total = cases.length;
await reset();
const jar = { anon: "" };
for (const [name, email] of Object.entries(S.logins)) {
  const r = await send("POST", "/login", { body: { email, password } });
  jar[name] = (r.headers["set-cookie"] ?? []).map((c) => c.split(";")[0]).join("; ");
}
jar.share = `dv_share=${S.linkAll}`;
jar.shareCd = `dv_share=${S.linkCd}`;
jar.shareOff = `dv_share=${S.linkOff}`;
for (const p of ["/login", "/collection"]) await send("GET", p); // compile the first templates

const seedLines = (await reset(), lines(await dump()));
const only = process.argv[3] ? new Set(process.argv[3].split(",").map(Number)) : undefined;
for (const run of [1, 2]) {
  let n = 0;
  let silent = 0;
  for (const c of cases) {
    // the bug stopped the whole app: that is shown well enough, waiting for every timeout adds nothing
    if (silent >= 5) break;
    const id = `${String(++n).padStart(3, "0")} ${c.as} ${c.method} ${c.path}`.slice(0, 140);
    if (only && !only.has(n)) continue;
    const t0 = Date.now();
    await reset();
    const t1 = Date.now();
    if (c.empty) for (const t of ["users", "collections", "settings"]) await db.collection(t).deleteMany({});
    const before = c.empty ? lines(await dump()) : seedLines;
    const swap = (x) => (x === undefined ? x : JSON.parse(JSON.stringify(x).replaceAll("{{run}}", String(run))));
    const r = await send(c.method, c.path, { body: swap(c.body), form: c.form, raw: c.raw, headers: { ...c.headers }, cookie: [jar[c.as], c.cookies].filter(Boolean).join("; ") });
    const t2 = Date.now();
    silent = r.status ? 0 : silent + 1;
    if (/refresh-all/.test(c.path)) await new Promise((x) => setTimeout(x, 100));
    const type = r.headers["content-type"] ?? "";
    const text = /image|zip|octet/.test(type) || c.statusOnly ? [c.statusOnly ? "(file)" : `sha ${createHash("sha256").update(r.body).digest("hex").slice(0, 16)}`] : norm(r.body.toString()).split("\n").flatMap((l) => (l.length > 2000 && l.startsWith("{") ? l.split(/(?<=,)/) : [l])).map((l) => l.trim()).filter(Boolean);
    const cookies = (r.headers["set-cookie"] ?? []).filter((x) => !x.startsWith("connect.sid")).map((x) => norm(x).replace(/Expires=[^;]+/, "Expires=<t>")).sort();
    const head = [`status ${r.status}`, ...(r.headers.location ? [`location ${norm(r.headers.location)}`] : []), `type ${type}`, ...cookies.map((x) => `cookie ${x}`), ...(r.headers["content-disposition"] ? [`file ${r.headers["content-disposition"].replace(/\d{4}-\d\d-\d\d/, "<day>")}`] : [])];
    process.stdout.write(JSON.stringify({ run, id, ms: [t1 - t0, t2 - t1], head, body: text, db: dbDiff(before, lines(await dump())) }) + "\n");
  }
}
await mongoose.disconnect();
