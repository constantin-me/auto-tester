import { test } from "node:test";
import assert from "node:assert/strict";
import { choice, noul, score } from "@typesafe-ai/sdk";
import { Judge, type UsageRecord } from "./client.js";
import { answerSchema, claudeFetch, parseRun, toJevAnswers } from "./claude-judge.js";

const questions = {
  yes: noul("is it?"),
  level: score("how much?", ["none", "some", "all"]),
  pick: choice("which?", { a: "A", b: "B" }),
};
const good = { yes: { probability: 0.8 }, level: { score: 1.4, confidence: 0.7 }, pick: { choice: "b", confidence: 0.9 } };

test("claude judge: same questions, same answer shape and usage as Jev through the real client", async () => {
  const usage: UsageRecord[] = [];
  let prompt = "";
  const judge = new Judge({
    apiKey: "unused",
    model: "claude-haiku-5-5",
    onUsage: (u) => usage.push(u),
    fetch: claudeFetch(async (_model, _schema, p) => ((prompt = p), { output: good, inputTokens: 50, outputTokens: 9 })),
  });
  const a = await judge.ask("t", { page: "x" }, questions);
  assert.equal(a.yes.noul, 0.8);
  assert.equal(a.level.score, 1.4);
  assert.equal(a.pick.choice, "b");
  assert.deepEqual(JSON.parse(prompt).state, { page: "x" });
  assert.deepEqual(usage, [{ purpose: "t", model: "claude-haiku-5-5", inputTokens: 50, outputTokens: 9 }]);
});

test("claude judge: a sign-in failure is reported once, not retried", async () => {
  let calls = 0;
  const judge = new Judge({
    apiKey: "unused",
    model: "m",
    fetch: claudeFetch(async () => {
      calls++;
      throw new Error("Failed to authenticate: this login reached its time limit");
    }),
  });
  await assert.rejects(judge.ask("t", {}, { yes: noul("?") }));
  assert.equal(calls, 1);
});

test("claude judge: numbers are clamped; missing answers and unknown labels are errors", () => {
  const out = toJevAnswers(questions, { ...good, level: { score: 7, confidence: 2 } }) as any;
  assert.equal(out.level.score, 2);
  assert.equal(out.level.confidence, 1);
  assert.throws(() => toJevAnswers(questions, { yes: good.yes }), /no answer to level/);
  assert.throws(() => toJevAnswers(questions, { ...good, pick: { choice: "z", confidence: 1 } }), /unknown label/);
});

test("claude judge: the schema requires every question and lists choice labels", () => {
  const s = answerSchema(questions) as any;
  assert.deepEqual(s.required, ["yes", "level", "pick"]);
  assert.deepEqual(s.properties.pick.properties.choice.enum, ["a", "b"]);
});

test("claude judge: an error result is thrown even when the subtype says success", () => {
  assert.throws(() => parseRun(JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "nope" })), /nope/);
});
