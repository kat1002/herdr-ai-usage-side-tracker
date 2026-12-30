import test from "node:test";
import assert from "node:assert/strict";
import {
  ageText, applyResult, arcEnds, cpuPercent, DEFAULT_SETTINGS, elapsed, emptySource, levelColor, mergePools, otherText,
  parseAgy, parseGpu, parseJson, parseOmp, parseRecord, pickWindow, poolName, resetClock, ringGeometry, ringSize,
  sanitizeSettings, shortReset, systemLevel, systemTip, tier, tokenText, unusedPool, usageLevel, usageTip, weekTokens,
  WINDOW_MS,
} from "../mods/monitor/logic.js";

test("settings keep what is valid, clamp numbers and default the rest", () => {
  for (const none of [null, undefined, [], "x", {}]) assert.deepEqual(sanitizeSettings(none), DEFAULT_SETTINGS);
  const cfg = sanitizeSettings({
    colors: { normal: "#A0b1C2", warning: "ansi5", critical: "red" },
    wkOpacity: 3,
    thresholds: { sysWarn: -5, sysCrit: 250, usageCrit: "80", usageAhead: 25 },
    style: "bar",
    compact: "wide",
  });
  assert.deepEqual(cfg, {
    colors: { normal: "#A0b1C2", warning: "ansi5", critical: "ansi1" },
    wkOpacity: 1,
    thresholds: { ...DEFAULT_SETTINGS.thresholds, sysWarn: 0, sysCrit: 100, usageAhead: 25 },
    style: "bar",
    compact: null,
  });
  for (const bad of ["#fff", "#12345g", "constructor"]) {
    assert.equal(sanitizeSettings({ colors: { normal: bad } }).colors.normal, "accent");
  }
});

test("settings move the levels, the colors and the tier", () => {
  const cfg = sanitizeSettings({
    colors: { normal: "#010203", warning: "ansi5" },
    thresholds: { sysWarn: 50, sysCrit: 60, usageCrit: 40, usageWarnNull: 20, usageWarnMin: 10, usageAhead: 0 },
  });
  assert.deepEqual([49, 50, 60].map((p) => systemLevel(p, cfg)), ["normal", "warning", "critical"]);
  assert.deepEqual(
    [usageLevel(40, null, cfg), usageLevel(20, null, cfg), usageLevel(19, null, cfg), usageLevel(30, 0.2, cfg)],
    ["critical", "warning", "normal", "warning"]);
  const t = { accent: "A", ansi1: "R", ansi3: "Y", ansi5: "M" };
  assert.deepEqual(["normal", "warning", "critical"].map((l) => levelColor(t, l)), ["A", "Y", "R"]);
  assert.deepEqual(["normal", "warning", "critical"].map((l) => levelColor(t, l, cfg)), ["#010203", "M", "R"]);
  // A number keeps its own color while normal.
  assert.equal(levelColor(t, "normal", cfg, "text"), "text");
  assert.equal(levelColor(t, "warning", cfg, "text"), "M");
  assert.deepEqual([tier(268, "narrow"), tier(268, "rail"), tier(170, "rail"), tier(100, "narrow")],
    ["narrow", "rail", "rail", "rail"]);
});

const AGY = [
  "Gemini Models\tWeekly Limit Remaining\t49%\t2030-01-02T00:00:00Z",
  "Gemini Models\tFive Hour Limit Remaining\t94%\t2030-01-01T05:00:00Z",
  "Claude and GPT models\tWeekly Limit Remaining\t100%\t",
  "Claude and GPT models\tFive Hour Limit Remaining\t20%\t",
].join("\r\n");

test("agy remaining becomes used, and only Gemini reaches the ring", () => {
  const { pools } = parseAgy(AGY);
  assert.deepEqual(pools.map((p) => [p.name, p.h5.used, p.wk.used]), [["Gemini", 6, 51], ["Claude and GPT", 80, 0]]);
  assert.equal(pools[1].wk.resetsAt, null);
  // Claude/GPT has the higher 5h use: it still stays off the ring.
  assert.deepEqual(pickWindow(pools, "h5"), { used: 6, resetsAt: "2030-01-01T05:00:00Z" });
  assert.deepEqual(pickWindow(pools, "wk"), { used: 51, resetsAt: "2030-01-02T00:00:00Z" });
  assert.deepEqual(pools.map((p) => [poolName(p.name), unusedPool(p)]), [["Gemini", false], ["Claude/GPT", false]]);
  assert.equal(unusedPool({ h5: { used: 0, resetsAt: null }, wk: { used: 0, resetsAt: null } }), true);
  assert.equal(unusedPool({ h5: { used: 0, resetsAt: 5 }, wk: null }), false);
});

test("a nearly spent Claude/GPT week does not take the ring from Gemini", () => {
  const { pools } = parseAgy([
    "Gemini Models\tWeekly Limit Remaining\t69%\t2030-01-02T00:00:00Z",
    "Claude and GPT models\tWeekly Limit Remaining\t7%\t2030-01-03T00:00:00Z",
  ].join("\n"));
  assert.deepEqual(pools.map((p) => [p.name, p.wk.used, !!p.scoped]), [["Gemini", 31, false], ["Claude and GPT", 93, true]]);
  assert.deepEqual(pickWindow(pools, "wk"), { used: 31, resetsAt: "2030-01-02T00:00:00Z" });
});

test("other providers' pools all stay in the ring, the highest winning with its own reset", () => {
  const limit = (provider, usedFraction, resetsAt) =>
    ({ provider, limits: [{ window: { durationMs: 18000000, resetsAt }, amount: { usedFraction } }] });
  const { pools } = parseOmp(JSON.stringify({ reports: [limit("anthropic", 0.2, 1000), limit("openai-codex", 0.8)] }));
  assert.deepEqual(pools.map((p) => !!p.scoped), [false, false]);
  // The winner has no reset: the other pool's reset must not be borrowed.
  assert.deepEqual(pickWindow(pools, "h5"), { used: 80, resetsAt: null });
});

test("the omp parser keeps only windows, never account fields", () => {
  const omp = parseOmp(JSON.stringify({
    reports: [{
      provider: "anthropic", metadata: { email: "someone@example.test" },
      limits: [
        { window: { durationMs: 18000000, resetsAt: 1000 }, amount: { usedFraction: 0.18 } },
        { window: { durationMs: 604800000 }, amount: { used: 56, limit: 100 } },
        { window: { durationMs: 2592000000 }, amount: { usedFraction: 1 } },
      ],
    }],
  }));
  assert.deepEqual(omp.pools, [{ name: "anthropic", h5: { used: 18, resetsAt: 1000 }, wk: { used: 56.00000000000001, resetsAt: null } }]);
  assert.ok(!JSON.stringify(omp).includes("@"));
});

test("missing and malformed output is null, not zero", () => {
  for (const parse of [parseOmp, parseAgy, parseGpu]) {
    for (const bad of [null, "", "not json", "{}", "Error: not signed in"]) assert.equal(parse(bad), null, `${parse.name}(${bad})`);
  }
  assert.equal(parseAgy("Gemini Models\tWeekly Limit Remaining\t\t"), null);
  assert.equal(parseGpu("GPU, [N/A], 6144"), null);
  assert.equal(parseJson("3"), null);
  assert.equal(pickWindow([{ name: "a", h5: null, wk: null }], "h5"), null);
  assert.deepEqual(parseGpu("Some GPU, 1713, 6144\n"), { name: "Some GPU", used: 1713, total: 6144 });
});

const NOW = Date.parse("2030-01-01T12:00:00Z");
const record = (extra) => parseRecord(JSON.stringify({
  id: "claude", name: "Claude", accountName: "someone@example.test", ready: true, limits: [], limitsStale: false,
  limitsFetchedAt: NOW - 60000, tierLabel: "", usageStatusText: "", ...extra,
}), NOW);
const limit = (label, percent, resetsAt = "", title) => ({ label, percent, resetsAt, title });

test("record percents scale to 100, a passed reset empties the window, account fields stay out", () => {
  const out = record({
    tierLabel: "Pro", usageStatusText: "Limits paused",
    limits: [limit("Session (5-hour)", 0.035, "2030-01-01T15:00:00Z"), limit("Weekly (7-day)", 0.75, "2030-01-01T11:00:00Z")],
  });
  assert.deepEqual(out.pools, [{
    name: "Claude", known: true,
    h5: { used: 3.5000000000000004, resetsAt: "2030-01-01T15:00:00Z" }, wk: { used: 0, resetsAt: null },
  }]);
  assert.deepEqual([out.plan, out.status, out.stale, out.measuredAt], ["Pro", "Limits paused", undefined, NOW - 60000]);
  assert.ok(!JSON.stringify(out).includes("@"));
  const reset = record({ limits: [limit("Weekly (7-day)", 0.75, "2030-01-01T11:00:00Z")] });
  assert.equal(unusedPool(reset.pools[0]), false);
});

test("a record is stale when Omarchy says so or its limits are over 30 minutes old", () => {
  const limits = [limit("Weekly (7-day)", 0.5)];
  assert.equal(record({ limits, limitsStale: true }).stale, true);
  assert.equal(record({ limits, limitsFetchedAt: NOW - 31 * 60000 }).stale, true);
  assert.equal(record({ limits, limitsFetchedAt: NOW - 29 * 60000 }).stale, undefined);
});

test("records without anything to show are null", () => {
  assert.equal(record({ ready: false, limits: [limit("Weekly (7-day)", 0.5)] }), null);
  assert.equal(record({}), null);
  assert.equal(record({ limits: [limit("Monthly", -1)] }), null);
  for (const bad of [null, "", "not json"]) assert.equal(parseRecord(bad, NOW), null);
});

test("monthly and balance records carry no windows", () => {
  const monthly = record({ limits: [limit("Monthly", 0.2), limit("Spend limit", 0.4), limit("Auto Monthly", 0.9, "", "Auto Monthly")] });
  assert.deepEqual(monthly.pools, []);
  assert.deepEqual(monthly.other, { label: "Spend limit", used: 40, resetsAt: null });
  assert.deepEqual(record({ balance: { remaining: 12.4 } }).balance, 12.4);
});

test("a model-scoped window stays out of the ring and gives way to the live pool", () => {
  const { pools } = record({
    name: "Gemini",
    limits: [limit("Weekly (7-day)", 0.3), limit("Claude/GPT Weekly", 0.9, "", "Claude/GPT Weekly")],
  });
  assert.deepEqual(pools.map((p) => [p.name, p.wk.used, !!p.scoped]), [["Gemini", 30, false], ["Claude/GPT", 90, true]]);
  assert.equal(pickWindow(pools, "wk").used, 30);

  const extra = parseAgy(AGY).pools;
  const merged = mergePools(pools, extra);
  assert.deepEqual(merged.map((p) => [p.name, p.wk.used, !!p.live]), [["Gemini", 30, false], ["Claude and GPT", 0, true]]);
  assert.equal(merged[1].scoped, true);
  assert.equal(pickWindow(merged, "h5"), null);
  // The record's `scoped` survives an extra pool that lacks the flag.
  assert.equal(mergePools(pools, [{ name: "Claude and GPT", h5: null, wk: { used: 99, resetsAt: null } }])[1].scoped, true);
  assert.deepEqual(mergePools(pools.slice(0, 1), extra).map((p) => p.name), ["Gemini", "Claude and GPT"]);
  for (const none of [null, []]) assert.deepEqual(mergePools(pools, none), pools);
});

test("the week's tokens sum all records and print short", () => {
  const days = (...counts) => ({ recentDays: counts.map((messageCount) => ({ messageCount })) });
  assert.equal(weekTokens([days(1, 2), null, {}, days(3)]), 6);
  assert.deepEqual([950, 506500, 115e6, 1.2e9].map(tokenText), ["950", "506.5K", "115M", "1.2B"]);
});

test("a failed source keeps its last value and is marked stale", () => {
  assert.deepEqual(applyResult(emptySource(), null, 5), { data: null, ok: false, at: 0 });
  const good = applyResult(emptySource(), 42, 5);
  assert.deepEqual(applyResult(good, null, 9), { data: 42, ok: false, at: 5 });
});

test("CPU percent needs two samples with time between them", () => {
  assert.equal(cpuPercent(null, { busy: 1, total: 2 }), null);
  assert.equal(cpuPercent({ busy: 10, total: 100 }, { busy: 10, total: 100 }), null);
  assert.equal(cpuPercent({ busy: 10, total: 100 }, { busy: 33, total: 200 }), 23);
  assert.equal(cpuPercent({ busy: 10, total: 100 }, { busy: 10, total: 200 }), 0);
});

test("system levels change at 85 and 95", () => {
  assert.deepEqual([84, 85, 94, 95].map(systemLevel), ["normal", "warning", "warning", "critical"]);
});

test("usage is yellow only when ahead of the clock, red from 90", () => {
  assert.equal(usageLevel(49, 0), "normal");
  assert.equal(usageLevel(50, 0), "warning");
  assert.equal(usageLevel(60, 0.5), "normal");
  assert.equal(usageLevel(60.1, 0.5), "warning");
  assert.equal(usageLevel(89, 1), "normal");
  assert.equal(usageLevel(90, 1), "critical");
  assert.equal(usageLevel(69, null), "normal");
  assert.equal(usageLevel(70, null), "warning");
  assert.equal(usageLevel(90, null), "critical");
});

test("elapsed runs 0 to 1 and is null without a future reset", () => {
  const now = Date.parse("2030-01-01T00:00:00Z");
  for (const window of [WINDOW_MS.h5, WINDOW_MS.wk]) {
    assert.equal(elapsed(now + window, window, now), 0);
    assert.equal(elapsed(now + window + 60000, window, now), 0);
    assert.equal(elapsed(now + window / 4, window, now), 0.75);
    assert.ok(elapsed(now + 1, window, now) > 0.999);
    for (const none of [now, now - 1, null, undefined, "", "soon"]) assert.equal(elapsed(none, window, now), null);
  }
});

test("short reset keeps only the largest unit", () => {
  const now = Date.parse("2030-01-01T00:00:00Z");
  const after = (minutes) => shortReset(now + minutes * 60000, now);
  assert.deepEqual([0.5, 59, 60, 119, 23 * 60, 24 * 60 - 1, 24 * 60, 49 * 60].map(after), ["<1m", "59m", "1h", "1h", "23h", "23h", "1d", "2d"]);
  assert.equal(after(-1), "due");
  for (const absent of [null, undefined, "", "soon"]) {
    assert.equal(shortReset(absent, now), null);
    assert.equal(resetClock(absent, now), null);
  }
  assert.match(resetClock(now + 3 * 86400000, now), /^\w{3} \d\d:\d\d$/);
});

test("the sidebar width picks the tier", () => {
  assert.deepEqual([44, 159, 160, 199, 200].map(tier), ["rail", "rail", "narrow", "narrow", "full"]);
});

test("narrow rings fit a third of the sidebar", () => {
  for (const width of [160, 180, 199]) {
    const d = ringSize(width);
    assert.ok(d > 0 && d < width / 3, `${d} at ${width}`);
    const { mid, stroke, wk, h5 } = ringGeometry(d);
    assert.ok(Number.isInteger(wk) && Number.isInteger(h5), "fractional arc radius");
    assert.ok(mid + wk + stroke / 2 <= d, `stroke leaves the box at ${width}`);
  }
});

test("rail tooltips name the windows and drop what is missing", () => {
  const now = Date.parse("2030-01-01T00:00:00Z");
  const windows = { h5: { used: 27, resetsAt: now + 25 * 60000 }, wk: { used: 57, resetsAt: null } };
  assert.equal(usageTip("omp", windows, now), "omp: 5h 27% (25m), week 57%");
  assert.equal(usageTip("agy", { h5: null, wk: null }, now), "agy: 5h –, week –");
  assert.equal(usageTip("claude", null, now), "claude: no data");
  assert.equal(
    systemTip([{ label: "CPU", pct: 21, value: "" }, { label: "RAM", pct: 70, value: "22.2/31.8 GB" }, { label: "VRAM", pct: null, value: "" }]),
    "CPU 21%, RAM 22.2/31.8 GB, VRAM –",
  );
});

test("rail tooltips show a record's other figure and its age when stale", () => {
  const now = Date.parse("2030-01-01T00:00:00Z");
  const none = { h5: null, wk: null };
  const monthly = { other: { label: "Monthly", used: 40 } };
  assert.equal(usageTip("copilot", none, now, monthly), "copilot: mo 40%");
  assert.equal(otherText({ other: { label: "Spend limit", used: 40 } }), "use 40%");
  assert.equal(usageTip("x", none, now, { balance: 12.4 }), "x: $12.40");
  assert.equal(otherText({ pools: [] }), null);
  const windows = { h5: null, wk: { used: 0, resetsAt: null } };
  assert.equal(usageTip("claude", windows, now, { stale: true, measuredAt: now - 4 * 86400000 }), "claude: 5h –, week 0% (stale, 4d old)");
  assert.equal(usageTip("claude", windows, now, { stale: true }), "claude: 5h –, week 0% (stale)");
  assert.equal(ageText(undefined, now), null);
  assert.equal(ageText(now - 30000, now), "0m old");
});

test("arcs go clockwise from 12 o'clock; 0% draws none and 100% closes the ring", () => {
  const ends = (f) => arcEnds(10, 10, f).map((p) => p.map(Math.round));
  assert.deepEqual(ends(0), []);
  assert.deepEqual(ends(0.25), [[20, 10]]);
  assert.deepEqual(ends(0.75), [[10, 20], [0, 10]]);
  assert.deepEqual(ends(1), [[10, 20], [10, 0]]);
  assert.deepEqual(ends(1.2), ends(1));
});
