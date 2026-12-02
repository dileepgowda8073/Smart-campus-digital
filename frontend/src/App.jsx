import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import CampusMap from "./components/CampusMap";
import Explore from "./components/Explore";
import { ForecastPanel } from "./components/ForecastPanel";
import { AlertsPanel, AssetPanel, EnergyChart, KpiBar, OutagePanel } from "./components/Panels";
import { CommandPalette, ConfirmHost, Drawer, HelpDialog, Toasts } from "./components/Shell";
import { fmt, toast, useTheme, useTwin } from "./lib";

const THEMES = ["auto", "light", "dark"];
const THEME_LABEL = { auto: "Auto", light: "Light", dark: "Dark" };
const THEME_ICON = { auto: "◐", light: "☀", dark: "☾" };
const NOTIFY = ["important", "all", "off"];
const NOTIFY_LABEL = { important: "Important", all: "All alerts", off: "Off" };
const KIND_TITLE = {
  energy_waste: "Energy waste", power_spike: "Power spike", ml_anomaly: "ML anomaly", overheat: "Overheating",
  water_low: "Low water", grid_down: "Power outage", parking_full: "Parking full", device_offline: "Sensor offline",
};

function readNotify() {
  try { return NOTIFY.includes(localStorage.getItem("campus-notify")) ? localStorage.getItem("campus-notify") : "important"; }
  catch { return "important"; }
}
const typing = (el) => el && (el.isContentEditable || ["INPUT", "SELECT", "TEXTAREA"].includes(el.tagName));

export default function App() {
  const { campus, assets, summary, alerts, events, conn, trend } = useTwin();
  const [selected, setSelected] = useState(null);       // asset open in the live page's side panel
  const [drawer, setDrawer] = useState(null);           // asset open in the Explore drawer
  const [page, setPageState] = useState(() => (new URLSearchParams(location.search).get("page") === "explore" ? "explore" : "live"));
  const [exploreKey, setExploreKey] = useState(0);
  const [mapKey, setMapKey] = useState(0);
  const [palette, setPalette] = useState(false);
  const [help, setHelp] = useState(false);
  const [theme, setTheme] = useTheme();
  const [notify, setNotifyState] = useState(readNotify);
  const sideRef = useRef(null);

  const setNotify = (n) => {
    try { localStorage.setItem("campus-notify", n); } catch { /* not remembered */ }
    setNotifyState(n);
    toast({ kind: "info", title: `Notifications: ${NOTIFY_LABEL[n]}`, ttl: 2500 });
  };
  const cycleTheme = () => setTheme(THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length]);
  const cycleNotify = () => setNotify(NOTIFY[(NOTIFY.indexOf(notify) + 1) % NOTIFY.length]);

  const setPage = useCallback((p, filters) => {
    const url = new URL(location.href);
    if (p === "explore") {
      if (filters) { // a fresh, pre-filtered Explore view (e.g. from a summary tile)
        for (const k of ["building", "type", "status", "q", "range"]) url.searchParams.delete(k);
        for (const [k, v] of Object.entries(filters)) url.searchParams.set(k, v);
        setExploreKey((k) => k + 1);
      }
      url.searchParams.set("page", "explore");
    } else {
      for (const k of ["page", "building", "type", "status", "q", "range"]) url.searchParams.delete(k);
    }
    history.replaceState(null, "", url);
    setPageState(p);
    setDrawer(null);
    window.scrollTo({ top: 0 });
  }, []);

  const goTo = (id) => {
    setPage("live");
    setTimeout(() => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" }), 60);
  };

  const pageRef = useRef(page);
  pageRef.current = page;
  // notifications keep this function for a while, so it reads the page at click time
  const openAsset = useCallback((id) => {
    if (pageRef.current === "explore") { setDrawer(id); return; }
    setSelected(id);
    setTimeout(() => sideRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" }), 60);
  }, []);

  /* ---- pop-up notifications for new alerts */
  const seen = useRef(0);
  useEffect(() => {
    const fresh = events.filter((e) => e.at > seen.current);
    if (!fresh.length) return;
    seen.current = Math.max(...fresh.map((e) => e.at));
    if (notify === "off") return;
    const opened = fresh.filter((e) => e.event === "opened").map((e) => e.alert)
      .filter((a) => notify === "all" || a.severity === "critical" || a.kind === "ml_anomaly" || a.kind === "grid_down");
    if (opened.length > 2) {
      toast({ kind: opened.some((a) => a.severity === "critical") ? "critical" : "warning", title: `${opened.length} new alerts`,
        body: [...new Set(opened.map((a) => KIND_TITLE[a.kind] ?? a.kind))].join(", "),
        action: { label: "View all", run: () => setPage("explore", { status: "alert" }) } });
      return;
    }
    for (const a of opened) {
      toast({ kind: a.kind === "ml_anomaly" ? "ml" : a.severity === "critical" ? "critical" : "warning",
        title: `${KIND_TITLE[a.kind] ?? a.kind} · ${a.asset_id}`, body: a.message, ttl: 9000,
        action: { label: "View", run: () => openAsset(a.asset_id) } });
    }
  }, [events]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ---- keyboard shortcuts */
  useEffect(() => {
    let g = 0;
    const onKey = (e) => {
      if (palette || help || typing(document.activeElement)) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setPalette(true); return; }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "/") { e.preventDefault(); setPalette(true); }
      else if (e.key === "?") setHelp(true);
      else if (e.key === "t") cycleTheme();
      else if (e.key === "n") cycleNotify();
      else if (e.key === "g") g = Date.now();
      else if (Date.now() - g < 1200 && e.key === "l") setPage("live");
      else if (Date.now() - g < 1200 && e.key === "e") setPage("explore");
      else if (e.key === "Escape") { setSelected(null); setDrawer(null); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  const actions = useMemo(() => [
    { label: "Go to Live twin", keywords: "home map", hint: "G L", run: () => setPage("live") },
    { label: "Go to Explore", keywords: "history compare filter", hint: "G E", run: () => setPage("explore") },
    { label: "Show assets with open alerts", keywords: "problems warnings", run: () => setPage("explore", { status: "alert" }) },
    { label: "Show occupied rooms", keywords: "people busy", run: () => setPage("explore", { status: "occupied" }) },
    { label: "Compare the labs", keywords: "laboratory equipment", run: () => setPage("explore", { type: "lab" }) },
    { label: "Room usage heatmap", keywords: "occupancy hours schedule", run: () => { setPage("explore"); setTimeout(() => document.getElementById("heatmap")?.scrollIntoView({ behavior: "smooth" }), 120); } },
    { label: "Open the 3D campus", keywords: "three model view", run: () => { try { localStorage.setItem("campus-view", "3d"); } catch { /* */ } setMapKey((k) => k + 1); goTo("map"); } },
    { label: "Run a what-if power outage", keywords: "simulate drill", run: () => goTo("whatif") },
    { label: "See the load forecast", keywords: "ml prediction energy", run: () => goTo("forecast") },
    { label: "Power by building", keywords: "energy chart kw", run: () => goTo("energy") },
    { label: `Theme: switch (now ${THEME_LABEL[theme]})`, keywords: "dark light mode", hint: "T", run: cycleTheme },
    { label: `Notifications: switch (now ${NOTIFY_LABEL[notify]})`, keywords: "alerts toast mute", hint: "N", run: cycleNotify },
    { label: "Help and keyboard shortcuts", keywords: "guide", hint: "?", run: () => setHelp(true) },
  ], [theme, notify, setPage]); // eslint-disable-line react-hooks/exhaustive-deps

  const critical = alerts.filter((a) => a.severity === "critical").length;

  return (
    <div className="app">
      <a className="skip" href="#main">Skip to content</a>
      <header className="topbar">
        <div className="brand">
          <svg viewBox="0 0 32 32" width="34" height="34" aria-hidden="true"><rect width="32" height="32" rx="8" fill="var(--accent)" /><path d="M7 23V12l9-5 9 5v11" fill="none" stroke="#fff" strokeWidth="2.5" strokeLinejoin="round" /><rect x="13" y="16" width="6" height="7" fill="#fff" /></svg>
          <div>
            <h1>{campus?.name ?? "Smart Campus"} · Digital Twin</h1>
            <p className="muted">Live virtual replica: IoT sensors → MQTT → cloud → twin</p>
          </div>
        </div>
        <nav className="segmented page-nav" aria-label="Pages">
          <button className={page === "live" ? "on" : ""} aria-current={page === "live" ? "page" : undefined} onClick={() => setPage("live")}>Live twin</button>
          <button className={page === "explore" ? "on" : ""} aria-current={page === "explore" ? "page" : undefined} onClick={() => setPage("explore")}>Explore</button>
        </nav>
        <button className="search-btn" onClick={() => setPalette(true)} aria-label="Quick search">
          <span aria-hidden="true">⌕</span><span className="search-text">Search rooms, sensors, actions…</span><kbd>/</kbd>
        </button>
        <div className="topbar-right">
          <div className="clock" title="Campus clock (simulated)">
            <span className="muted">Campus time</span>
            <b>{fmt.clock(summary?.sim_time)}</b>
          </div>
          <span className={`pill ${conn === "live" ? "pill-ok" : "pill-off"}`} role="status">
            <i className="dot-live" /> {conn === "live" ? "Live" : conn === "connecting" ? "Connecting…" : "Reconnecting…"}
          </span>
          {summary && <span className="pill hide-sm" title="Sensor nodes reporting">{summary.assets_online}/{summary.assets_total} sensors</span>}
          <button className="tool-btn" onClick={() => setPage("explore", { status: "alert" })}
                  title="Open alerts" aria-label={`${alerts.length} open alerts`}>
            <span aria-hidden="true">⚑</span>
            {alerts.length > 0 && <span className={`count ${critical ? "crit" : ""}`}>{alerts.length}</span>}
          </button>
          <button className={`tool-btn ${notify === "off" ? "off" : ""}`} onClick={cycleNotify}
                  title={`Pop-up notifications: ${NOTIFY_LABEL[notify]} (click to change)`} aria-label={`Notifications: ${NOTIFY_LABEL[notify]}`}>
            <span aria-hidden="true">{notify === "off" ? "🔕" : "🔔"}</span><span className="tool-label">{NOTIFY_LABEL[notify]}</span>
          </button>
          <button className="tool-btn" onClick={cycleTheme} title={`Theme: ${THEME_LABEL[theme]} (click to change)`} aria-label={`Theme: ${THEME_LABEL[theme]}`}>
            <span aria-hidden="true">{THEME_ICON[theme]}</span><span className="tool-label">{THEME_LABEL[theme]}</span>
          </button>
          <button className="tool-btn" onClick={() => setHelp(true)} title="Help and shortcuts" aria-label="Help">?</button>
        </div>
      </header>

      {page === "explore" ? (
        <main id="main">
          <Explore key={exploreKey} campus={campus} assets={assets} alerts={alerts} onOpenAsset={openAsset} />
        </main>
      ) : (
        <>
          <KpiBar summary={summary} alerts={alerts} trend={trend} onExplore={(f) => setPage("explore", f)} />
          <main className="layout" id="main">
            <div id="map" className="anchor">
              <CampusMap key={mapKey} campus={campus} assets={assets} alerts={alerts} selected={selected} onSelect={setSelected} />
            </div>
            <aside className="side" ref={sideRef}>
              {selected ? (
                <AssetPanel key={selected} assetId={selected} campus={campus} assets={assets} alerts={alerts} onClose={() => setSelected(null)} />
              ) : (
                <AlertsPanel alerts={alerts} events={events} onSelect={setSelected} />
              )}
            </aside>
            <div id="energy" className="anchor"><EnergyChart campus={campus} /></div>
            <div id="whatif" className="anchor"><OutagePanel campus={campus} /></div>
            <div id="forecast" className="span-2 anchor"><ForecastPanel campus={campus} /></div>
          </main>
        </>
      )}

      {drawer && page === "explore" && (
        <Drawer label="Asset details" onClose={() => setDrawer(null)}>
          <AssetPanel key={drawer} assetId={drawer} campus={campus} assets={assets} alerts={alerts} onClose={() => setDrawer(null)} />
        </Drawer>
      )}
      {palette && (
        <CommandPalette campus={campus} assets={assets} alerts={alerts} actions={actions}
                        onOpenAsset={openAsset} onClose={() => setPalette(false)} />
      )}
      {help && <HelpDialog onClose={() => setHelp(false)} />}
      <ConfirmHost />
      <Toasts />
    </div>
  );
}
