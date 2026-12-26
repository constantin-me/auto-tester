import { z } from "zod/v4";

/**
 * The code map: what every part of a repository does, how a person or another system reaches
 * it, and which parts depend on which. Built by agents, checked by code (verify.ts), for any
 * language, with no configuration.
 *
 * Facts are stored per file and keyed by the file's git blob, so a map update only reads the
 * files that changed. Links between files are never stored: they are derived from the facts
 * (links.ts), so a new file connects to old ones without re-reading them.
 */

export const ENTRY_KINDS = ["page", "http", "cli", "job", "event", "library"] as const;

/** What the reading agent returns for one file. Every claim carries a line, so code can check it. */
export const FileReading = z.object({
  role: z.string().describe("one sentence: what this file is for"),
  units: z.array(
    z.object({
      name: z.string().describe("the name as written in the file; for an unnamed block (a route, a template section) a short label"),
      kind: z.enum(["function", "class", "route", "template", "config", "data", "script", "style", "other"]),
      start: z.number().describe("first line"),
      end: z.number().describe("last line"),
      does: z.string().describe("one sentence: what it does, in terms of results, not implementation"),
      exposes: z.array(z.string()).describe("exact names other files use to reach it"),
      entry: z.object({ kind: z.enum(ENTRY_KINDS), name: z.string() }).nullable(),
      everywhere: z.string().nullable().describe('what it runs for, when it is installed for all of them at once ("every request"); otherwise null'),
      behaviours: z.array(z.object({ text: z.string(), line: z.number() })),
      uses: z.array(
        z.object({
          target: z.string().describe("repository path, or a glob when the path is computed"),
          name: z.string().nullable().describe("the unit used in the target, when known"),
          line: z.number(),
        }),
      ),
    }),
  ),
});
export type FileReading = z.infer<typeof FileReading>;

export const Unit = z.object({
  /** `path#name`, with `~2` for a repeated name; stable while the name is */
  id: z.string(),
  name: z.string(),
  kind: z.string(),
  start: z.number(),
  end: z.number(),
  does: z.string(),
  exposes: z.array(z.string()),
  entry: z.object({ kind: z.enum(ENTRY_KINDS), name: z.string() }).nullable(),
  /** set when it is installed for all entries at once, e.g. "every request" */
  everywhere: z.string().nullable(),
  behaviours: z.array(z.object({ text: z.string(), line: z.number() })),
  uses: z.array(z.object({ target: z.string(), name: z.string().nullable(), line: z.number() })),
});
export type Unit = z.infer<typeof Unit>;

export const FileFacts = z.object({
  blob: z.string(),
  role: z.string(),
  units: z.array(Unit),
  /** claims the agent made that the code check could not confirm; they are not in the map */
  rejected: z.array(z.string()),
});
export type FileFacts = z.infer<typeof FileFacts>;

export const CodeMap = z.object({
  schemaVersion: z.literal(2),
  commit: z.string(),
  /** changes when the prompt, model or checks change: older facts are then read again */
  reader: z.string(),
  files: z.record(z.string(), FileFacts),
  /** files not read, and why. Never silent: a change in one of these is reported as not covered */
  unread: z.record(z.string(), z.string()),
  /** unit id -> tests that ran it, from the last run with a test command, at `commit` */
  tests: z.object({ commit: z.string(), of: z.record(z.string(), z.array(z.string())) }).optional(),
});
export type CodeMap = z.infer<typeof CodeMap>;
