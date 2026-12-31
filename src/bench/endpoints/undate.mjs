/** Removes from a plan the differences that are only the date of the run: node undate.mjs <plan.json> */
import { readFileSync, writeFileSync } from "node:fs";
const f = process.argv[2];
const plan = JSON.parse(readFileSync(f, "utf8"));
const date = (l) => /^\| \d\d\/\d\d\/\d{4}$/.test(l);
for (const k of plan) k.shown = k.shown.filter((s) => s.n > 12 || ![...s.gone, ...s.came].every(date));
writeFileSync(f, JSON.stringify(plan, null, 1));
for (const t of new Set(plan.map((k) => k.tier))) console.log(t, plan.filter((k) => k.tier === t).length, "shown:", plan.filter((k) => k.tier === t && k.shown.length).length);
