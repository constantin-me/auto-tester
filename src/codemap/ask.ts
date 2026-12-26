import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod/v4";
import { maskSecrets } from "./secrets.js";

/** One question to a Claude model with a typed answer. Injectable, so tests never use the network. */
export interface Question<T> {
  model: string;
  effort: "low" | "medium" | "high";
  /** the same text for every question of a run, so the API can cache it */
  system: string;
  user: string;
  schema: z.ZodType<T>;
}
export interface Answer<T> {
  value: T;
  inputTokens: number;
  outputTokens: number;
}
export type Ask = <T>(q: Question<T>) => Promise<Answer<T>>;

/** The API when a key is set (CI), else the local Claude Code login. */
export function defaultAsk(): { ask: Ask; via: string } {
  const [ask, via] = process.env.ANTHROPIC_API_KEY ? [askApi(), "Anthropic API"] : [askCli(), "local Claude Code login"];
  // the one door to the model: every prompt passes the mask
  return { ask: (q) => ask({ ...q, user: maskSecrets(q.user) }), via };
}

/** Sent as it is: the SDK's zod helper turns `enum` into a hint in the description, and then a model may answer another word. */
function jsonSchema(type: z.ZodType): Record<string, unknown> {
  const { $schema: _unused, ...schema } = z.toJSONSchema(type);
  return schema;
}

export function askApi(client: Anthropic = new Anthropic({ maxRetries: 12 })): Ask {
  return async (q) => {
    const msg = await client.messages
      .stream({
        model: q.model,
        max_tokens: 64_000,
        system: [{ type: "text", text: q.system, cache_control: { type: "ephemeral" } }],
        output_config: { format: { type: "json_schema", schema: jsonSchema(q.schema) }, effort: q.effort },
        messages: [{ role: "user", content: q.user }],
      })
      .finalMessage();
    // read why it stopped first: a refused or cut-off answer must not be used
    if (msg.stop_reason !== "end_turn") throw new Error(`no usable answer: ${msg.stop_reason}`);
    const text = msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    const u = msg.usage;
    return {
      value: q.schema.parse(JSON.parse(text)),
      inputTokens: u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
      outputTokens: u.output_tokens,
    };
  };
}

const TIMEOUT_MS = 300_000;

/** `claude -p` with no tools, settings or project files: it sees only the question. */
export function askCli(bin = "claude"): Ask {
  return async (q) => {
    const args = ["-p", "--model", q.model, "--effort", q.effort, "--system-prompt", q.system, "--json-schema", JSON.stringify(jsonSchema(q.schema))];
    args.push("--output-format", "json", "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands", "--no-session-persistence");
    const cwd = mkdtempSync(join(tmpdir(), "autotester-ask-"));
    try {
      const events: unknown = JSON.parse(await run(bin, args, q.user, cwd));
      const result = (Array.isArray(events) ? events : [events]).find((e) => e?.type === "result");
      if (!result) throw new Error("the claude CLI returned no result");
      if (result.is_error || result.subtype !== "success") throw new Error(`the claude CLI failed: ${String(result.result ?? result.subtype).slice(0, 300)}`);
      const u = result.usage ?? {};
      return {
        value: q.schema.parse(result.structured_output),
        inputTokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
        outputTokens: u.output_tokens ?? 0,
      };
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };
}

function run(bin: string, args: string[], input: string, cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), TIMEOUT_MS);
    child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (err += d));
    child.stdin.on("error", () => {}); // a CLI that exits early closes the pipe; `close` reports why
    child.on("error", (e) => (clearTimeout(timer), reject(e)));
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (out.trim()) resolve(out);
      else reject(new Error(`the claude CLI stopped (${signal ?? code}): ${err.trim().slice(0, 300)}`));
    });
    child.stdin.end(input);
  });
}

/** Run `fn` over items, at most `limit` at a time, results in order. */
export async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}
