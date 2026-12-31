/** Maps of many versions of one repository; a file's facts are read once and shared by content. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { buildMap, READER } from "../../codemap/build.ts";
import { filesAt, commitOf } from "../../codemap/repo.ts";

export class Maps {
  constructor(repo, dir, ask) {
    Object.assign(this, { repo, dir, ask, facts: new Map(), file: `${dir}/facts.jsonl` });
    mkdirSync(dir, { recursive: true });
    if (existsSync(this.file)) for (const l of readFileSync(this.file, "utf8").split("\n").filter(Boolean)) { const { k, f } = JSON.parse(l); this.facts.set(k, f); }
  }
  learn(map) {
    for (const [p, f] of Object.entries(map.files)) {
      const k = `${p}\0${f.blob}`;
      if (this.facts.has(k)) continue;
      this.facts.set(k, f);
      writeFileSync(this.file, JSON.stringify({ k, f }) + "\n", { flag: "a" });
    }
  }
  /** what is already known about this version, as a map */
  known(commit) {
    const files = {};
    for (const { path, blob } of filesAt(this.repo, commitOf(this.repo, commit))) { const f = this.facts.get(`${path}\0${blob}`); if (f) files[path] = f; }
    return { schemaVersion: 2, commit, reader: READER, files, unread: {} };
  }
  async of(commit, previous, concurrency = 8) {
    const r = await buildMap(this.repo, commit, previous ?? this.known(commit), this.ask, { also: this.known(commit), concurrency });
    this.learn(r.map);
    if (r.stats.failed.length) throw new Error(`not read: ${r.stats.failed.map((f) => `${f} ${r.map.unread[f]}`).join("; ")}`);
    return r;
  }
}
