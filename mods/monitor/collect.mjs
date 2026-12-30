// node collect.mjs system|settings|<provider id>|agy-extra|omarchy|providers [--refresh], or add|remove <id>:
// prints one JSON object. Never prints command output or errors as they are: they can name the signed-in account.
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseGpu, parseJson, parseRecord, sanitizeSettings, weekTokens } from "./logic.js";
import { PROVIDERS, claudeUsage, onPath, provider, readAdded, readText, setAdded, sh, stateDir } from "./providers.mjs";
import { weekTokensLocal } from "./tokens.mjs";

// Omarchy's usage records, one <id>.json per agent. Absent on machines without Omarchy.
const RECORDS = path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local/state"), "omarchy/agents/usage");
const recordFile = (id) => path.join(RECORDS, `${id}.json`);
// Older than this, Omarchy's own timer is not running.
const RECORD_MAX_AGE_MS = 20 * 60000;

// The user's settings.json over the defaults. Editors on Windows may prepend a byte order mark.
async function settings() {
  const text = await readText(path.join(stateDir(), "settings.json"));
  return sanitizeSettings(parseJson(text?.replace(/^\uFEFF/, "")));
}

// Carries the settings too, so the mod needs no second process to follow them.
async function system() {
  let busy = 0, total = 0;
  for (const { times } of os.cpus()) {
    const all = times.user + times.nice + times.sys + times.idle + times.irq;
    total += all;
    busy += all - times.idle;
  }
  const gpu = await sh("nvidia-smi --query-gpu=name,memory.used,memory.total --format=csv,noheader,nounits", 4000);
  return {
    cpu: { busy, total }, ram: { total: os.totalmem(), free: os.freemem() }, gpu: parseGpu(gpu),
    settings: await settings(),
  };
}

// A provider's record, updated first when asked or too old; null without a usable one.
async function fromRecord(id, refresh) {
  const file = recordFile(id);
  let text = await readText(file);
  if (text === null) return null;
  if (refresh || !(Date.now() - Date.parse(parseJson(text)?.updatedAt) <= RECORD_MAX_AGE_MS)) {
    const env = { ...process.env, OMARCHY_PATH: process.env.OMARCHY_PATH || "/usr/share/omarchy" };
    // Short enough to leave herdr's own reader its time within the mod's timeout.
    await sh(`"$OMARCHY_PATH"/bin/omarchy-agent-usage-update --limits-only ${id}`, 14000, env);
    text = await readText(file);
  }
  const record = parseRecord(text, Date.now());
  return record && { ...record, record: true };
}

// `agy usage` knows the Claude/GPT pool's current value, which the record does not.
async function agyExtra() {
  if (!existsSync(recordFile("agy"))) return null;
  const usage = await provider("agy").read();
  return usage && { pools: usage.pools.filter((p) => p.name !== "Gemini") };
}

// Ids switched off in the omarchy.agents bar entry of Omarchy's shell.json.
async function hiddenAgents() {
  const find = (node) => {
    if (!node || typeof node !== "object") return null;
    if (node.id === "omarchy.agents") return node;
    for (const child of Object.values(node)) {
      const found = find(child);
      if (found) return found;
    }
    return null;
  };
  const providers = find(parseJson(await readText(path.join(os.homedir(), ".config/omarchy/shell.json"))))?.providers;
  return new Set(Object.entries(providers ?? {}).filter(([, p]) => p?.enabled === false).map(([id]) => id));
}

// The registry with what this machine added and what Omarchy has a record of.
async function providers() {
  const added = await readAdded();
  const list = await Promise.all(PROVIDERS.map(async ({ id, label, hint, argv, builtin }) => ({
    id, label, hint, argv, builtin, added: added.includes(id),
    omarchy: parseRecord(await readText(recordFile(id)), Date.now()) !== null,
    // The mod hides the omp ring on a machine without omp.
    ...(id === "omp" && { installed: onPath("omp") }),
  })));
  return { providers: list };
}

// The week's tokens over all records, and the agents beyond the builtin and added providers.
// Without Omarchy there are no agents, and the tokens are counted from the session files.
async function omarchy() {
  const names = await readdir(RECORDS).catch(() => null);
  if (!names) return { tokens: await weekTokensLocal(), agents: {} };
  const hidden = await hiddenAgents();
  const own = new Set([...PROVIDERS.filter((p) => p.builtin).map((p) => p.id), ...await readAdded()]);
  const records = [], agents = {};
  for (const name of names) {
    if (name.startsWith(".") || !name.endsWith(".json")) continue;
    const id = name.slice(0, -5);
    const text = await readText(path.join(RECORDS, name));
    records.push(parseJson(text));
    if (own.has(id) || hidden.has(id)) continue;
    const record = parseRecord(text, Date.now());
    if (record) agents[id] = record;
  }
  return { tokens: weekTokens(records), agents };
}

const [mode, arg] = process.argv.slice(2);
const entry = provider(mode);
const refresh = arg === "--refresh";
const read = () => entry.read({ refresh, now: Date.now() });
let collect = null;
if (mode === "system") collect = system;
else if (mode === "settings") collect = settings;
else if (mode === "agy-extra") collect = agyExtra;
else if (mode === "omarchy") collect = omarchy;
else if (mode === "providers") collect = providers;
else if (mode === "add" || mode === "remove") {
  if (await setAdded(arg, mode === "add")) collect = providers;
}
// omp always comes from its own command.
else if (mode === "omp") collect = read;
else if (mode === "claude") {
  collect = async () => claudeUsage({ record: await fromRecord(mode, refresh), refresh, now: Date.now() });
}
else if (entry) collect = async () => (await fromRecord(mode, refresh)) ?? read();

if (collect) {
  const result = await collect();
  // A failed source exits nonzero, so the mod keeps its last good value.
  if (result) console.log(JSON.stringify(result));
  else process.exitCode = 1;
} else process.exitCode = 2;
