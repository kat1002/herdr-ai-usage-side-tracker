// The week's tokens from this machine's Claude Code and pi/omp session files, for machines without Omarchy.
// Node only: never imported by main.js. Rules follow Omarchy's collectors: input + output + cache read + cache write.
import { createReadStream } from "node:fs";
import { mkdir, readdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { parseJson } from "./logic.js";
import { claudeDir, stateDir } from "./providers.mjs";

const CACHE = "tokens.json";

// The first spelling present wins; anything but a plain positive number counts as 0.
function count(usage, ...keys) {
  for (const key of keys) {
    if (usage[key] !== undefined) return Number.isFinite(usage[key]) && usage[key] > 0 ? Math.round(usage[key]) : 0;
  }
  return 0;
}

// Epoch milliseconds; null for no time at all (counts as today's), undefined for one that can't be trusted.
function moment(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" && /^\d{1,20}$/.test(value.trim())) value = Number(value.trim());
  let ms = NaN;
  if (typeof value === "number") ms = value > 1e10 ? value : value * 1000;
  else if (typeof value === "string") ms = Date.parse(value.trim());
  const year = new Date(ms).getFullYear();
  return year >= 2000 && year <= 2100 ? ms : undefined;
}

// A row is [dedup key, time, tokens, output].
function claudeRows(entry, file, line, rows) {
  if (entry.type === "user" || entry.type === "attachment") return;
  const message = entry.message ?? {};
  if (entry.type !== "assistant" && message.role !== "assistant") return;
  const usage = message.usage || entry.usage;
  if (!usage || typeof usage !== "object") return;
  const at = moment(entry.timestamp ?? message.timestamp);
  if (at === undefined) return;
  const id = message.id || entry.messageId;
  const key = id ? `c:${id}:${entry.requestId || ""}` : `c:${file}:${entry.uuid || entry.requestId || line}`;
  const add = (rowKey, counts) => {
    const output = count(counts, "output_tokens", "outputTokens");
    const total = output
      + count(counts, "input_tokens", "inputTokens")
      + count(counts, "cache_read_input_tokens", "cacheReadInputTokens")
      + count(counts, "cache_creation_input_tokens", "cacheCreationInputTokens");
    if (total > 0) rows.push([rowKey, at, total, output]);
  };
  add(key, usage);
  // An advisor the model consulted is billed apart from the reply's own usage.
  if (Array.isArray(usage.iterations)) {
    usage.iterations.forEach((iteration, index) => {
      if (iteration?.type === "advisor_message" && iteration.model) add(`${key}:advisor:${index}`, iteration);
    });
  }
}

function piRows(entry, file, line, rows) {
  const message = entry.message ?? {};
  let usage;
  if (entry.type === "message") {
    if (message.role === "assistant" || message.role === "toolResult") usage = message.usage;
  } else if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") usage = entry.usage;
  if (!usage || typeof usage !== "object") return;
  const output = count(usage, "output", "outputTokens", "output_tokens");
  const total = (output
    + count(usage, "input", "inputTokens", "input_tokens")
    + count(usage, "cacheRead", "cacheReadTokens", "cache_read", "cache_read_input_tokens")
    + count(usage, "cacheWrite", "cacheWriteTokens", "cache_write", "cache_creation_input_tokens"))
    // Some writers keep only the total.
    || count(usage, "totalTokens", "total_tokens");
  const time = entry.timestamp ?? message.timestamp;
  const at = moment(time);
  if (!total || at === undefined) return;
  // A fork copies its parent's entries: a reply is known by its response id, anything else by entry id and time.
  let key;
  if (message.role === "assistant" && message.responseId && message.timestamp != null) {
    key = JSON.stringify(["response", message.provider || "", message.responseId, message.timestamp]);
  } else if (entry.id && time) key = JSON.stringify(["entry", entry.id, time]);
  else key = JSON.stringify(["line", file, entry.id || line]);
  rows.push([key, at, total, output]);
}

async function fileRows(file, parse, since) {
  const found = [];
  let line = 0;
  for await (const text of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
    line++;
    // Most lines are tool traffic without usage: not worth parsing.
    if (!text.includes('"usage"')) continue;
    const entry = parseJson(text);
    if (entry && typeof entry === "object") parse(entry, file, line, found);
  }
  // The window only moves forward, so older rows are never needed again.
  return found.filter(([, at]) => at === null || at >= since);
}

// Every *.jsonl below `dir`; a missing or unreadable directory has none.
async function sessionFiles(dir, into) {
  for (const item of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const child = path.join(dir, item.name);
    if (item.isDirectory()) await sessionFiles(child, into);
    else if (item.isFile() && item.name.endsWith(".jsonl")) into.push(child);
  }
}

// pi's and omp's session trees, each profile's too.
async function piRoots() {
  const agents = [];
  for (const base of [".pi", ".omp"].map((name) => path.join(os.homedir(), name))) {
    agents.push(path.join(base, "agent"));
    for (const name of await readdir(path.join(base, "profiles")).catch(() => [])) agents.push(path.join(base, "profiles", name, "agent"));
  }
  const moved = process.env.PI_CODING_AGENT_DIR?.trim();
  if (moved) agents.push(moved.replace(/^~(?=$|[\\/])/, os.homedir()));
  return agents.map((dir) => path.join(dir, "sessions"));
}

// path -> [parser]; by realpath, so a root that aliases another is read once.
async function transcripts() {
  const roots = [[path.join(claudeDir(), "projects"), claudeRows], ...(await piRoots()).map((root) => [root, piRows])];
  const files = new Map();
  for (const [root, parse] of roots) {
    const real = await realpath(root).catch(() => null);
    if (!real) continue;
    const found = [];
    await sessionFiles(real, found);
    for (const file of found) files.set(file, parse);
  }
  return files;
}

// Tokens of the last 7 local days: today and the 6 before.
export async function weekTokensLocal({ now = Date.now() } = {}) {
  const day = new Date(now);
  const since = new Date(day.getFullYear(), day.getMonth(), day.getDate() - 6).getTime();
  const until = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).getTime();
  const cacheFile = path.join(stateDir(), CACHE);
  const cached = parseJson(await readFile(cacheFile, "utf8").catch(() => null))?.files ?? {};
  const files = {};
  const seen = new Map();
  let changed = false;
  for (const [file, parse] of await transcripts()) {
    const info = await stat(file).catch(() => null);
    if (!info || info.mtimeMs < since) continue;
    let kept = cached[file];
    if (kept?.size !== info.size || kept.mtime !== info.mtimeMs) {
      // A file removed or locked mid-scan is left for the next run.
      const rows = await fileRows(file, parse, since).catch(() => null);
      if (!rows) continue;
      kept = { size: info.size, mtime: info.mtimeMs, rows };
      changed = true;
    }
    files[file] = kept;
    for (const [key, at, total, output] of kept.rows) {
      if (at !== null && (at < since || at >= until)) continue;
      const held = seen.get(key);
      // Claude Code writes a reply again as it streams: the largest output is the final one.
      if (!held || output > held[1]) seen.set(key, [total, output]);
    }
  }
  if (changed || Object.keys(cached).length !== Object.keys(files).length) {
    await mkdir(stateDir(), { recursive: true });
    const temp = `${cacheFile}.${process.pid}`;
    await writeFile(temp, JSON.stringify({ files }), { mode: 0o600 });
    await rename(temp, cacheFile);
  }
  let sum = 0;
  for (const [total] of seen.values()) sum += total;
  return sum;
}
