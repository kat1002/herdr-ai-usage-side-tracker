import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { weekTokensLocal } from "../mods/monitor/tokens.mjs";

const NOW = new Date(2026, 5, 15, 12).getTime();
const daysAgo = (n) => new Date(2026, 5, 15 - n, 12).toISOString();

async function sandbox(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "monitor-tokens-"));
  const env = {
    HOME: dir, USERPROFILE: dir, XDG_STATE_HOME: path.join(dir, "state"),
    CLAUDE_CONFIG_DIR: path.join(dir, "claude"), PI_CODING_AGENT_DIR: path.join(dir, ".omp/agent"),
  };
  const before = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(async () => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

async function session(file, lines, modified = NOW) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") + "\n");
  await utimes(file, modified / 1000, modified / 1000);
}

const claude = (id, output, at = daysAgo(0)) => ({
  type: "assistant", timestamp: at, requestId: `req-${id}`,
  message: { id, role: "assistant", usage: { input_tokens: 1, output_tokens: output, cache_read_input_tokens: 2, cache_creation_input_tokens: 3 } },
});
const reply = (id, output, at = daysAgo(0)) => ({
  type: "message", id, timestamp: at,
  message: { role: "assistant", provider: "p", usage: { input: 100, output, cacheRead: 200, cacheWrite: 300, totalTokens: 999999 } },
});

test("sums the window once per reply, from every root", async (t) => {
  const dir = await sandbox(t);
  await session(path.join(dir, "claude/projects/a/one.jsonl"), [
    claude("m1", 5),
    claude("m1", 10),
    claude("m1", 7),
    claude("first-day", 4, new Date(2026, 5, 9, 0, 0, 1).toISOString()),
    claude("too-old", 1000, new Date(2026, 5, 8, 23, 59, 59).toISOString()),
    '{"type":"assistant","message":{"usage":',
  ]);
  // A resumed session repeats the reply.
  await session(path.join(dir, "claude/projects/a/one/subagents/two.jsonl"), [claude("m1", 10)]);
  await session(path.join(dir, ".omp/agent/sessions/x/parent.jsonl"), [reply("e1", 1)]);
  await session(path.join(dir, ".omp/agent/sessions/x/fork.jsonl"), [reply("e1", 1), reply("e2", 2)]);
  await session(path.join(dir, ".pi/profiles/work/agent/sessions/p.jsonl"), [
    { type: "compaction", id: "s1", timestamp: daysAgo(1), usage: { totalTokens: 50 } },
  ]);
  // claude: m1 16 + first day 10. omp: 601 + 602. pi profile: 50.
  assert.equal(await weekTokensLocal({ now: NOW }), 16 + 10 + 601 + 602 + 50);
});

test("a second run reads the cache, a changed file is read again, an old file is skipped", async (t) => {
  const dir = await sandbox(t);
  const file = path.join(dir, "claude/projects/a/one.jsonl");
  await session(file, [claude("m1", 10)]);
  await session(path.join(dir, "claude/projects/a/stale.jsonl"), [claude("m9", 10)], new Date(2026, 5, 1).getTime());
  assert.equal(await weekTokensLocal({ now: NOW }), 16);

  // Same size and mtime: the content is not looked at again.
  const { size } = await stat(file);
  await writeFile(file, " ".repeat(size));
  await utimes(file, NOW / 1000, NOW / 1000);
  assert.equal(await weekTokensLocal({ now: NOW }), 16);
  assert.match(await readFile(path.join(dir, "state/herdr-monitor/tokens.json"), "utf8"), /c:m1:req-m1/);

  await session(file, [claude("m1", 10), claude("m2", 20)]);
  assert.equal(await weekTokensLocal({ now: NOW }), 16 + 26);
});
