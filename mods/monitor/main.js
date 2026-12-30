// monitor: System and AI usage in the sidebar, and the detail column beside the sheet.
// One mod, three layout parts: props { part: "system" | "usage" | "panel" }.
import { View, div, Background, PathBuilder } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { appHome, checking, exec, layout, props, run, theme, window } from "herdr";
import {
  DEFAULT_SETTINGS, WINDOW_MS, ageText, agoText, applyResult, arcEnds, bytesToGb, cpuPercent, elapsed, emptySource,
  gbText, levelColor, mergePools, otherText, parseJson, percentText, pickWindow, poolName, resetClock, ringGeometry,
  ringPoint, ringSize, sanitizeSettings, shortReset, systemLevel, systemTip, tier, tokenText, unusedPool, usageLevel,
  usageTip,
} from "./logic.js";

const SYSTEM_MS = 5000;
const USAGE_MS = 300000;
// Reading Omarchy's records is cheap; running the usage commands is not.
const RECORD_MS = 60000;
const AGENTS = ["omp", "claude", "agy"];

// Rings: the weekly window outside, the 5 hour window inside. 66 px still fits a third of a 200 px sidebar.
const RING = 66, RAIL_RING = 32;
const RINGS = ["wk", "h5"];
// `window` is herdr's here; gpui's is the global one.
const paint = (path, background) => globalThis.window.paint_path(path, background).absolute().top(0).left(0).size_full();

function arcPath({ mid, stroke }, r, fraction) {
  const ends = arcEnds(mid, r, fraction);
  if (!ends.length) return null;
  const path = PathBuilder.stroke(stroke).move_to(mid, mid - r);
  for (const [x, y] of ends) path.arc_to(r, r, 0, false, true, x, y);
  return path.build();
}

function tickPath({ mid, tick, tickStroke }, r, fraction) {
  return PathBuilder.stroke(tickStroke)
    .move_to(...ringPoint(mid, r - tick, fraction)).line_to(...ringPoint(mid, r + tick, fraction)).build();
}

// Module state is shared by every copy, so whichever ticks first polls and all of them read it.
const job = (mode, interval, timeout) => ({ mode, interval, timeout, startedAt: 0, busyUntil: 0 });
const BUILTIN_MODES = new Set(["system", "omp", "claude", "agy", "agy-extra", "omarchy", "providers"]);
const JOBS = [
  job("system", SYSTEM_MS, 10000), job("omp", USAGE_MS, 60000), job("claude", RECORD_MS, 60000),
  job("agy", RECORD_MS, 60000), job("agy-extra", USAGE_MS, 60000), job("omarchy", RECORD_MS, 60000),
  job("providers", RECORD_MS, 10000),
];
const store = {
  rev: 0,
  picking: false,
  providers: [],
  settings: DEFAULT_SETTINGS,
  cpuSample: null,
  cpu: emptySource(), ram: emptySource(), vram: emptySource(),
  omp: emptySource(), claude: emptySource(), agy: emptySource(), "agy-extra": emptySource(), omarchy: emptySource(),
};

const providerInfo = (id) => store.providers.find((p) => p.id === id) ?? null;

function syncProviderJobs() {
  const added = new Set(store.providers.filter((p) => !p.builtin && p.added).map((p) => p.id));
  for (let i = JOBS.length - 1; i >= 0; i--) {
    const mode = JOBS[i].mode;
    if (!BUILTIN_MODES.has(mode) && !added.has(mode)) JOBS.splice(i, 1);
  }
  for (const id of added) {
    if (!JOBS.some((j) => j.mode === id)) JOBS.push(job(id, RECORD_MS, 60000));
    if (!store[id]) store[id] = emptySource();
  }
}

function setProviders(out) {
  if (!Array.isArray(out?.providers)) return;
  store.providers = out.providers;
  syncProviderJobs();
  store.rev++;
}

function record(mode, out) {
  const now = Date.now();
  if (mode === "providers") {
    setProviders(out);
    return;
  }
  if (mode === "system") {
    const pct = cpuPercent(store.cpuSample, out?.cpu);
    store.cpuSample = out?.cpu ?? null;
    // The first sample has nothing to compare with: still a dash, not a failure.
    store.cpu = out ? (pct === null ? { ...store.cpu, ok: true } : applyResult(store.cpu, pct, now)) : applyResult(store.cpu, null, now);
    store.ram = applyResult(store.ram, out?.ram, now);
    store.vram = applyResult(store.vram, out?.gpu, now);
    if (out) store.settings = sanitizeSettings(out.settings);
  } else {
    const usable = mode === "omarchy" ? out?.agents : out?.pools;
    store[mode] = applyResult(store[mode] ?? emptySource(), usable ? out : null, now);
  }
  store.rev++;
}

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// Studio, Routers and Monitor share the side area.
function toggleMonitor() {
  const root = layout();
  const monitor = find(root, "monitor");
  if (!monitor) return;
  if (!monitor.hidden) return run("layout.hide", { id: "monitor" });
  const others = [find(root, "routers"), find(root, "studio")].filter(Boolean);
  const from = others.find((n) => !n.hidden) ?? others.at(-1);
  for (const n of others) if (!n.hidden) run("layout.hide", { id: n.id });
  if (from?.size?.px) run("layout.resize", { id: "monitor", px: from.size.px });
  run("layout.show", { id: "monitor" });
}

export default class Monitor extends View {
  init(_props, cx) {
    this.part = props()?.part ?? "panel";
    this.rev = store.rev;
    // Track circles by ring diameter.
    this.tracks = new Map();
    if (checking()) return;
    cx.timer.every(1000, (cx) => this.tick(cx));
    this.tick(cx);
  }

  tick(cx) {
    if (window()?.visible === false) return;
    const now = Date.now();
    for (const j of JOBS) if (now - j.startedAt >= j.interval) this.collect(j, cx);
    // The panel's ages count up while it shows.
    if (this.part === "panel" && find(layout(), "monitor")?.hidden === false) cx.notify();
    else this.sync(cx);
  }

  sync(cx) {
    if (this.rev === store.rev) return;
    this.rev = store.rev;
    cx.notify();
  }

  // busyUntil expires by itself: closing the copy that runs a job cancels its task.
  collect(j, cx, flags = []) {
    const now = Date.now();
    if (j.busyUntil > now) return;
    j.startedAt = now;
    j.busyUntil = now + j.timeout + 5000;
    cx.spawn(async (cx) => {
      let out = null;
      try {
        const r = await exec("node", [`${appHome()}/mods/monitor/collect.mjs`, j.mode, ...flags], { timeout: j.timeout });
        if (r.code === 0) out = parseJson(r.stdout);
      } catch {}
      j.busyUntil = 0;
      // The command fallback of claude, agy and added providers must not run every minute.
      if ((j.mode === "claude" || j.mode === "agy" || !BUILTIN_MODES.has(j.mode)) && out?.pools) {
        j.interval = out.record ? RECORD_MS : USAGE_MS;
      } else if (j.mode === "omarchy" && out) {
        j.interval = Object.keys(out.agents ?? {}).length ? RECORD_MS : USAGE_MS;
      }
      record(j.mode, out);
      this.sync(cx);
    });
  }

  mutateProvider(action, id, cx) {
    cx.spawn(async (cx) => {
      try {
        const r = await exec("node", [`${appHome()}/mods/monitor/collect.mjs`, action, id], { timeout: 10000 });
        if (r.code === 0) {
          setProviders(parseJson(r.stdout));
          if (action === "add") {
            const j = JOBS.find((item) => item.mode === id);
            if (j) this.collect(j, cx);
          }
        }
      } catch {}
      this.sync(cx);
    });
  }

  refresh(cx) {
    for (const j of JOBS) {
      const passRefresh = j.mode === "claude" || j.mode === "agy" || !BUILTIN_MODES.has(j.mode);
      this.collect(j, cx, passRefresh ? ["--refresh"] : []);
    }
    cx.notify();
  }

  // A null percent is an empty track.
  bar(t, pct, color) {
    return div().w_full().h(4).rounded(2).overflow_hidden().bg(t.border)
      .when(pct !== null, (el) => el.child(div().h_full().w(`${pct}%`).bg(color)));
  }

  systemValues() {
    const { cpu, ram, vram } = store;
    const ramUsed = ram.data ? bytesToGb(ram.data.total - ram.data.free) : null;
    const ramTotal = ram.data ? bytesToGb(ram.data.total) : null;
    const gpu = vram.data;
    return [
      { label: "CPU", source: cpu, pct: cpu.data, value: "" },
      { label: "RAM", source: ram, pct: ram.data ? (ramUsed / ramTotal) * 100 : null,
        value: ram.data ? gbText(ramUsed, ramTotal) : "" },
      { label: "VRAM", source: vram, pct: gpu ? (gpu.used / gpu.total) * 100 : null,
        value: gpu ? gbText(gpu.used / 1024, gpu.total / 1024) : "" },
    ];
  }

  // Folding or dragging the sidebar re-renders at once, not at the next poll.
  section(id) {
    return div().id(id).size_full().min_h(0).overflow_hidden().border_t(1).border_color(theme().border)
      .cursor_pointer().on_click(toggleMonitor).on_size_change((_size, cx) => cx.notify());
  }

  renderSystem(t, size) {
    const narrow = size === "narrow";
    return this.section("monitor-system").flex().flex_row().items_center().gap(narrow ? 6 : 12).px(narrow ? 6 : 16)
      .children(this.systemValues().map((r) => {
        const pct = r.source.ok ? r.pct : null;
        const level = systemLevel(pct, store.settings);
        const color = levelColor(t, level, store.settings);
        return v_flex().flex_1().min_w(0).gap(4)
          .child(h_flex().justify_between().items_center().text_size(narrow ? 9.5 : 11.5)
            .child(div().text_color(t.dim).child(r.label))
            .child(div().text_color(pct === null ? t.dim : levelColor(t, level, store.settings, t.foreground))
              .child(pct === null ? "–" : percentText(pct))))
          .child(this.bar(t, pct, color));
      }));
  }

  // The fixed three, Omarchy's auto agents, then added providers not already shown.
  agents() {
    const auto = Object.keys(store.omarchy.data?.agents ?? {}).sort();
    const added = store.providers
      .filter((p) => !p.builtin && p.added && !AGENTS.includes(p.id) && !auto.includes(p.id))
      .map((p) => p.id);
    return [...AGENTS.filter((id) => providerInfo(id)?.installed !== false), ...auto, ...added];
  }

  source(agent) {
    if (!AGENTS.includes(agent)) {
      const { data, ok, at } = store.omarchy;
      if (data?.agents && Object.prototype.hasOwnProperty.call(data.agents, agent)) {
        return { data: data.agents[agent] ?? null, ok, at };
      }
      return store[agent] ?? emptySource();
    }
    const source = store[agent];
    if (agent !== "agy" || !source.data) return source;
    return { ...source, data: { ...source.data, pools: mergePools(source.data.pools, store["agy-extra"].data?.pools) } };
  }

  // In the rail the ring carries no ticks or number, only a dash when there is nothing to draw.
  rings(t, windows, now, d, rail = false) {
    const geo = ringGeometry(d);
    let tracks = this.tracks.get(d);
    if (!tracks) this.tracks.set(d, tracks = RINGS.map((key) => arcPath(geo, geo[key], 1)));
    const box = div().relative().w(d).h(d).flex_none().children(tracks.map((path) => paint(path, t.border)));
    for (const key of RINGS) {
      const w = windows[key];
      if (!w) continue;
      const { gone, color } = this.windowPaint(t, windows, key, now);
      const arc = arcPath(geo, geo[key], w.used / 100);
      if (arc) box.child(paint(arc, color));
      if (!rail && gone !== null) box.child(paint(tickPath(geo, geo[key], gone), t.foreground));
    }
    if (rail && (windows.h5 || windows.wk)) return box;
    return box.child(this.h5Text(t, windows, now).absolute().top(0).left(0).size_full()
      .text_size(Math.max(9, (11.5 * d) / RING)));
  }

  // The `style: "bar"` cell, as large as the ring it replaces: the 5 hour percent over both windows.
  bars(t, windows, now, d) {
    return v_flex().w(d).h(d).flex_none().justify_center().gap(4)
      .child(this.h5Text(t, windows, now).text_size(Math.max(9, (11.5 * d) / RING)))
      .children(["h5", "wk"].map((key) => {
        const w = windows[key];
        return this.bar(t, w ? w.used : null, w ? this.windowPaint(t, windows, key, now).color : t.border);
      }));
  }

  // Elapsed fraction and fill of one usage window's graphic.
  windowPaint(t, windows, key, now) {
    const w = windows[key];
    const cfg = store.settings;
    // A monthly or spend limit is not a week long: no tick, no pace warning.
    const gone = windows.other ? null : elapsed(w.resetsAt, WINDOW_MS[key], now);
    const level = usageLevel(w.used, gone, cfg);
    const stale = windows.stale[key];
    const color = Background.solid(stale ? t.dim : levelColor(t, level, cfg));
    return { gone, color: key === "wk" && level === "normal" && !stale ? color.opacity(cfg.wkOpacity) : color };
  }

  h5Text(t, windows, now) {
    const h5 = windows.h5;
    const cfg = store.settings;
    return h_flex().items_center().justify_center()
      .text_color(h5 && !windows.stale.h5
        ? levelColor(t, usageLevel(h5.used, elapsed(h5.resetsAt, WINDOW_MS.h5, now), cfg), cfg, t.foreground) : t.dim)
      .child(h5 ? percentText(h5.used) : "–");
  }

  // What the ring shows. A record without a 5 hour or weekly window puts `other` on the outer ring.
  // A window is stale with its record, unless it comes from a live pool.
  windows({ ok, data }) {
    const pools = ok ? data.pools : null;
    const other = ok ? data.other : null;
    const h5 = pickWindow(pools, "h5"), wk = other ?? pickWindow(pools, "wk");
    const old = (key, w) => Boolean(w && data?.stale && !pools?.some((p) => p.live && p[key] === w));
    return { h5, wk, other: Boolean(other), stale: { h5: old("h5", h5), wk: old("wk", wk) } };
  }

  agentCell(t, agent, now, d, narrow) {
    const source = this.source(agent);
    const windows = this.windows(source);
    // Full width: a truncated text in a centred column would shrink to nothing.
    const line = (text, color) => div().w_full().text_center().truncate().text_size(11).text_color(color).child(text);
    let second, third;
    if (source.ok) {
      const { h5, wk, stale } = windows;
      const { data } = source;
      const other = otherText(data);
      const gone = wk && !windows.other ? elapsed(wk.resetsAt, WINDOW_MS.wk, now) : null;
      // Without any window the record's own flag decides.
      const old = data.stale && (h5 || wk ? stale.h5 || stale.wk : true);
      second = line(other ?? `wk ${wk ? percentText(wk.used) : "–"}`,
        (wk ? stale.wk : data.stale || other === null) ? t.dim
          : wk ? levelColor(t, usageLevel(wk.used, gone, store.settings), store.settings, t.muted) : t.muted);
      if (!narrow) {
        third = old ? line(ageText(data.measuredAt, now) ?? "stale", t.ansi3)
          : line(other !== null ? " " : `${shortReset(h5?.resetsAt, now) ?? "–"} / ${shortReset(wk?.resetsAt, now) ?? "–"}`, t.dim);
      }
    } else {
      second = line("no data", t.dim);
      if (!narrow) third = line(source.at ? `${Math.floor((now - source.at) / 60000)}m old` : " ", t.dim);
    }
    return v_flex().id(`monitor-${agent}`).flex_1().min_w(0).items_center()
      .child(store.settings.style === "bar" ? this.bars(t, windows, now, d) : this.rings(t, windows, now, d))
      .child(line(!narrow && source.data?.plan ? `${agent} ${source.data.plan}` : agent, t.foreground).mt(2).text_size(13))
      .child(second)
      .when(!narrow, (el) => el.child(third));
  }

  renderPicker(t) {
    const items = store.providers.filter((p) => !p.builtin);
    const close = div().id("monitor-picker-close").px(4).rounded(4).text_size(13).text_color(t.foreground)
      .cursor_pointer().hover((h) => h.bg(t.hover)).tooltip("Close")
      .on_click((_e, cx) => {
        cx.stop_propagation();
        store.picking = false;
        store.rev++;
        this.sync(cx);
      })
      .child("×");
    const rows = items.map((p) => {
      const hasData = Boolean(store[p.id]?.ok || store.omarchy.data?.agents?.[p.id]);
      const action = p.omarchy
        ? div().flex_none().text_size(11).text_color(t.dim).child("shown")
        : p.added
          ? div().id(`monitor-remove-${p.id}`).flex_none().px(4).rounded(4).text_size(11).text_color(t.dim)
            .cursor_pointer().hover((h) => h.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => {
              cx.stop_propagation();
              this.mutateProvider("remove", p.id, cx);
            })
            .child("remove")
          : div().id(`monitor-add-${p.id}`).flex_none().px(4).rounded(4).text_size(11).text_color(t.accent)
            .cursor_pointer().hover((h) => h.bg(t.hover))
            .on_click((_e, cx) => {
              cx.stop_propagation();
              this.mutateProvider("add", p.id, cx);
            })
            .child("+ add");
      const showHint = p.added && !hasData;
      const argv = Array.isArray(p.argv) && p.argv.length ? p.argv : null;
      return v_flex().flex_none().gap(2).py(2)
        .child(h_flex().items_center().justify_between().gap(8).text_size(12)
          .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(p.label))
          .child(action))
        .when(showHint && Boolean(p.hint), (el) =>
          el.child(div().text_size(10).text_color(t.dim).truncate().child(p.hint)))
        .when(showHint && argv !== null, (el) =>
          el.child(div().id(`monitor-signin-${p.id}`).text_size(10.5).text_color(t.accent)
            .cursor_pointer().hover((h) => h.text_color(t.foreground))
            .on_click((_e, cx) => {
              cx.stop_propagation();
              run("terminal.open", { argv, place: "tab" });
            })
            .child(`sign in ›  ${argv.join(" ")}`)));
    });
    return this.section("monitor-usage").flex().flex_col()
      .on_click((_e, cx) => cx.stop_propagation())
      .child(h_flex().h(22).mt(4).px(16).flex_none().justify_between().items_center().text_size(11.5).text_color(t.dim)
        .child(div().min_w(0).truncate().font_medium().child("Add a provider"))
        .child(close))
      .child(v_flex().id("monitor-picker").flex_1().min_h(0).overflow_y_scrollbar().px(16).py(4).gap(4)
        .children(rows.length ? rows : [div().text_size(11).text_color(t.dim).child("No extra providers")]));
  }

  renderUsage(t, size, width) {
    if (store.picking) return this.renderPicker(t);
    const now = Date.now();
    const narrow = size === "narrow";
    const d = narrow ? ringSize(width) : RING;
    const tokens = store.omarchy.data?.tokens;
    const add = this.addButton(t);
    const cells = this.agents().map((agent) => this.agentCell(t, agent, now, d, narrow));
    let body;
    if (cells.length <= 3) {
      // Without the resets line the cells are short: centre them in what is left.
      body = h_flex().mt(4)
        .when(narrow, (el) => el.flex_1().items_center())
        .when(!narrow, (el) => el.flex_none().items_start())
        .children(cells);
    } else {
      while (cells.length % 3) cells.push(div().flex_1().min_w(0));
      const rows = [];
      for (let i = 0; i < cells.length; i += 3) {
        rows.push(h_flex().mt(4).flex_none().items_start().children(cells.slice(i, i + 3)));
      }
      body = v_flex().id("monitor-usage-rows").flex_1().min_h(0).overflow_y_scrollbar().children(rows);
    }
    return this.section("monitor-usage").flex().flex_col()
      .child(h_flex().h(22).mt(4).px(16).flex_none().justify_between().items_center().text_size(11.5).text_color(t.dim)
        .child(div().min_w(0).truncate().font_medium()
          .child(!narrow && tokens !== undefined ? `AI usage · ${tokenText(tokens)} wk` : "AI usage"))
        .child(h_flex().flex_none().gap(8).items_center()
          .when(!narrow, (el) => el.child(div().child("resets 5h / wk")))
          .child(add)))
      .child(body);
  }

  // Herdr's own picker. The section's click would toggle the Monitor column.
  addButton(t) {
    return div().id("monitor-add").px(4).rounded(4).text_size(13).text_color(t.foreground)
      .cursor_pointer().hover((h) => h.bg(t.hover)).tooltip("Add a provider")
      .on_click((_e, cx) => {
        cx.stop_propagation();
        store.picking = !store.picking;
        store.rev++;
        this.sync(cx);
      })
      .child("+");
  }

  // The folded sidebar: three slim bars, filled from the bottom.
  railSystem(t) {
    const rows = this.systemValues().map((r) => ({ ...r, pct: r.source.ok ? r.pct : null }));
    return this.section("monitor-system").flex().flex_row().items_center().justify_center().gap(3)
      .tooltip(systemTip(rows))
      .children(rows.map(({ label, pct }) => v_flex().w(9).flex_none().items_center().gap(2)
        .child(v_flex().w(5).h(24).rounded(2).overflow_hidden().justify_end().bg(t.border)
          .when(pct !== null, (el) => el.child(
            div().w_full().flex_none().h(`${pct}%`)
              .bg(levelColor(t, systemLevel(pct, store.settings), store.settings)))))
        .child(div().text_size(9).line_height("11px").text_color(t.dim).child(label[0]))));
  }

  // The folded sidebar: the rings stacked, centred like the agent icons.
  railUsage(t) {
    const now = Date.now();
    const cells = this.agents().map((agent) => {
      const source = this.source(agent);
      const windows = this.windows(source);
      return v_flex().id(`monitor-${agent}`).w_full().h(50).flex_none().items_center().justify_center()
        .tooltip(usageTip(agent, source.ok ? windows : null, now, source.data))
        .child(this.rings(t, windows, now, RAIL_RING, true))
        .child(div().w_full().text_center().truncate().text_size(9.5).line_height("12px").text_color(t.foreground).child(agent));
    });
    const section = this.section("monitor-usage").flex().flex_col().items_center();
    if (cells.length <= 3) return section.justify_center().children(cells);
    return section.child(v_flex().id("monitor-usage-rows").w_full().flex_1().min_h(0).overflow_y_scrollbar().children(cells));
  }

  heading(t, title, source, now) {
    const old = Boolean(source.data?.stale);
    const stale = old || (!source.ok && source.data !== null);
    let note;
    if (old) {
      const age = ageText(source.data.measuredAt, now);
      note = age ? `stale · limits ${age}` : "stale";
    } else note = `${stale ? "stale · " : source.ok ? "" : "failed · "}${agoText(source.at, now)}`;
    return h_flex().gap(8).items_center()
      .child(div().flex_1().min_w(0).truncate().font_semibold().text_color(t.foreground).child(title))
      .child(div().flex_none().text_size(11).text_color(stale ? t.ansi3 : t.dim).child(note));
  }

  // One limit on one line: label, bar with the elapsed tick, percent used, then a note.
  limit(t, { label, pct, color, gone = null, note, stale = false }) {
    // At the narrowest panel only the bar gives way.
    return h_flex().gap(4).h(18).items_center().text_size(11.5)
      .child(div().w(80).flex_none().truncate().text_color(t.muted).child(label))
      .child(div().relative().w(96).min_w(0).h(10).flex().items_center()
        .child(this.bar(t, pct, stale ? t.dim : color))
        .when(gone !== null, (el) => el.child(
          div().absolute().top(0).h(10).w(1.5).left(`${Math.min(gone * 100, 98)}%`).bg(t.foreground))))
      .child(div().w(30).flex_none().text_right().text_color(pct === null || stale ? t.dim : t.foreground)
        .child(pct === null ? "–" : percentText(pct)))
      .child(div().w(96).flex_none().whitespace_nowrap().text_right().text_size(10.5).text_color(t.dim).child(note));
  }

  poolRows(t, pool, alone, stale, now) {
    const name = poolName(pool.name);
    if (unusedPool(pool)) {
      return [h_flex().gap(4).h(18).items_center().text_size(11.5)
        .child(div().w(80).flex_none().truncate().text_color(t.muted).child(name))
        .child(div().text_color(t.dim).child("not used yet"))];
    }
    return [["h5", "5h", "5h"], ["wk", "week", "wk"]].filter(([key]) => pool[key]).map(([key, long, short]) => {
      const { used, resetsAt } = pool[key];
      const gone = elapsed(resetsAt, WINDOW_MS[key], now);
      const reset = shortReset(resetsAt, now);
      return this.limit(t, {
        label: alone ? long : `${name} ${short}`, pct: used, gone, stale,
        color: levelColor(t, usageLevel(used, gone, store.settings), store.settings),
        note: reset ? `${reset} · ${resetClock(resetsAt, now)}` : "",
      });
    });
  }

  button(t, id, label, onClick) {
    return div().id(id).flex_none().px(8).py(3).rounded(4).border(1).border_color(t.border).text_color(t.foreground)
      .cursor_pointer().hover((h) => h.bg(t.hover)).on_click((_e, cx) => onClick(cx)).child(label);
  }

  // A record's monthly, spend or balance figure, which no pool holds.
  otherRows(t, data, stale, now) {
    if (data?.other) {
      const { label, used, resetsAt } = data.other;
      const reset = shortReset(resetsAt, now);
      return [this.limit(t, {
        label, pct: used, stale, color: levelColor(t, usageLevel(used, null, store.settings), store.settings),
        note: reset ? `${reset} · ${resetClock(resetsAt, now)}` : "",
      })];
    }
    if (data?.balance === undefined) return [];
    return [h_flex().gap(4).h(18).items_center().text_size(11.5)
      .child(div().w(80).flex_none().truncate().text_color(t.muted).child("balance"))
      .child(div().text_color(stale ? t.dim : t.foreground).child(otherText(data)))];
  }

  renderPanel(t) {
    const now = Date.now();
    const block = () => v_flex().gap(4).py(8).flex_none().border_t(1).border_color(t.border);
    const system = block()
      .child(this.heading(t, "System", store.ram, now))
      .when(Boolean(store.vram.data), (el) => el.child(div().text_size(11).text_color(t.muted).child(store.vram.data.name)))
      .children(this.systemValues().map((r) => {
        const stale = !r.source.ok && r.pct !== null;
        return this.limit(t, {
          label: stale ? `${r.label} (stale)` : r.label, pct: r.pct, stale, note: r.value,
          color: levelColor(t, systemLevel(r.pct, store.settings), store.settings),
        });
      }));
    const agents = this.agents().map((agent) => {
      const source = this.source(agent);
      const { data } = source;
      const pools = data?.pools ?? [];
      const old = !source.ok || Boolean(data?.stale);
      const rows = pools.flatMap((pool) =>
        this.poolRows(t, pool, pools.length === 1, !source.ok || Boolean(data.stale && !pool.live), now))
        .concat(this.otherRows(t, data, old, now));
      const hint = !source.ok ? providerInfo(agent)?.hint : null;
      return block().child(this.heading(t, data?.plan ? `${agent} · ${data.plan}` : agent, source, now))
        .when(Boolean(data?.stale && data.status), (el) => el.child(div().text_size(11).text_color(t.dim).child(data.status)))
        .children(rows.length ? rows : [div().text_size(11).text_color(t.dim).child(hint || "–")]);
    });
    return v_flex().id("monitor-panel").size_full().overflow_y_scrollbar().px(8).py(10).bg(t.surface).text_size(13)
      .child(h_flex().items_center().gap(6).pb(8).flex_none()
        .child(div().flex_1().min_w(0).truncate().font_semibold().text_color(t.foreground).child("Monitor"))
        .child(this.button(t, "monitor-refresh", "Refresh", (cx) => this.refresh(cx)))
        .child(this.button(t, "monitor-close", "×", () => run("layout.hide", { id: "monitor" }))))
      .child(system)
      .children(agents);
  }

  render() {
    const t = theme();
    if (this.part === "panel") return this.renderPanel(t);
    const width = find(layout(), "sidebar")?.size?.px ?? 268;
    const size = tier(width, store.settings.compact);
    if (size === "rail") return this.part === "system" ? this.railSystem(t) : this.railUsage(t);
    return this.part === "system" ? this.renderSystem(t, size) : this.renderUsage(t, size, width);
  }
}
