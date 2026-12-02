import { useEffect, useRef, useState } from "react";

/* ---------------------------------------------------------------- API */
export async function api(path, opts = {}) {
  const r = await fetch(path, { headers: { "Content-Type": "application/json" }, ...opts });
  const body = await r.json().catch(() => null);
  if (!r.ok) throw new Error(body?.detail || r.statusText);
  return body;
}
export const post = (path, data) => api(path, { method: "POST", body: JSON.stringify(data) });

/* ---------------------------------------------------- live twin state */
export function useTwin() {
  const [campus, setCampus] = useState(null);
  const [assets, setAssets] = useState({});
  const [summary, setSummary] = useState(null);
  const [alerts, setAlerts] = useState([]);
  const [events, setEvents] = useState([]);
  const [conn, setConn] = useState("connecting");
  const [trend, setTrend] = useState([]); // campus summary sampled every 5 s, last 10 minutes
  const lastSample = useRef(0);

  useEffect(() => {
    api("/api/campus").then(setCampus).catch(() => setTimeout(() => api("/api/campus").then(setCampus), 3000));
  }, []);

  useEffect(() => {
    let ws, timer, closed = false, attempt = 0;
    const connect = () => {
      const proto = location.protocol === "https:" ? "wss" : "ws";
      ws = new WebSocket(`${proto}://${location.host}/ws`);
      ws.onopen = () => { attempt = 0; setConn("live"); };
      ws.onmessage = (e) => {
        const msg = JSON.parse(e.data);
        if (msg.type === "snapshot") {
          setAssets(Object.fromEntries(msg.assets.map((a) => [a.id, a])));
        } else if (msg.type === "delta") {
          setAssets((prev) => {
            const next = { ...prev };
            for (const a of msg.assets) next[a.id] = a;
            return next;
          });
        }
        setSummary(msg.summary);
        setAlerts(msg.alerts || []);
        const now = Date.now();
        if (msg.summary && now - lastSample.current >= 5000) {
          lastSample.current = now;
          const s = msg.summary;
          const water = Object.values(s.water_level_pct || {});
          const sample = { t: now, people: s.people_total, classrooms: s.classrooms.occupied, labs: s.labs.active,
            power: s.power_kw_total, parking: s.parking.free, water: water.length ? Math.min(...water) : null,
            alerts: (msg.alerts || []).length };
          setTrend((prev) => [...prev, sample].slice(-120));
        }
        if (msg.events?.length) {
          const stamped = msg.events.map((ev) => ({ ...ev, at: Date.now() })).reverse();
          setEvents((prev) => [...stamped, ...prev].slice(0, 40));
        }
      };
      ws.onclose = () => {
        if (closed) return;
        setConn("reconnecting");
        timer = setTimeout(connect, Math.min(10000, 500 * 2 ** attempt++));
      };
      ws.onerror = () => ws.close();
    };
    connect();
    return () => { closed = true; clearTimeout(timer); ws?.close(); };
  }, []);

  return { campus, assets, summary, alerts, events, conn, trend };
}

/** Re-runs `load` now and every `ms` while `key` is unchanged. */
export function usePolling(load, key, ms = 10000) {
  const [data, setData] = useState(null);
  const ref = useRef(load);
  ref.current = load;
  useEffect(() => {
    let live = true;
    const run = () => ref.current().then((d) => live && setData(d)).catch(() => {});
    setData(null);
    run();
    const id = setInterval(run, ms);
    return () => { live = false; clearInterval(id); };
  }, [key, ms]);
  return data;
}

/* ------------------------------------------------------------- theme */
// "auto" follows the operating system; "light"/"dark" are pinned on <html data-theme>.
const THEME_KEY = "campus-theme";
function storedTheme() {
  try { return localStorage.getItem(THEME_KEY) || "auto"; } catch { return "auto"; }
}
function applyTheme(t) {
  const root = document.documentElement;
  if (t === "light" || t === "dark") root.dataset.theme = t;
  else delete root.dataset.theme;
}
if (typeof document !== "undefined") applyTheme(storedTheme()); // before first paint, no flash

export function useTheme() {
  const [theme, setThemeState] = useState(storedTheme);
  const setTheme = (t) => {
    try { localStorage.setItem(THEME_KEY, t); } catch { /* private mode: just not remembered */ }
    applyTheme(t);
    setThemeState(t);
  };
  return [theme, setTheme];
}

function isDark() {
  const pinned = document.documentElement.dataset.theme;
  return pinned ? pinned === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches;
}

/** True when the dark palette is showing (OS setting or the in-app theme switch). */
export function useDarkMode() {
  const [dark, setDark] = useState(() => (typeof window !== "undefined" ? isDark() : false));
  useEffect(() => {
    const update = () => setDark(isDark());
    const q = window.matchMedia("(prefers-color-scheme: dark)");
    q.addEventListener("change", update);
    const mo = new MutationObserver(update);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => { q.removeEventListener("change", update); mo.disconnect(); };
  }, []);
  return dark;
}

/* ------------------------------------------------------------ toasts */
let toastSeq = 0;
let toastList = [];
const toastSubs = new Set();
const emitToasts = () => toastSubs.forEach((f) => f(toastList));

/** Show a notification. kind: info | ok | warning | critical | ml. action: { label, run }. */
export function toast({ kind = "info", title, body, action, ttl = 7000 }) {
  const id = ++toastSeq;
  toastList = [{ id, kind, title, body, action }, ...toastList].slice(0, 4);
  emitToasts();
  if (ttl) setTimeout(() => dismissToast(id), ttl);
  return id;
}
export function dismissToast(id) {
  toastList = toastList.filter((t) => t.id !== id);
  emitToasts();
}
export function useToasts() {
  const [list, setList] = useState(toastList);
  useEffect(() => {
    toastSubs.add(setList);
    return () => toastSubs.delete(setList);
  }, []);
  return list;
}

/* ------------------------------------------------------ confirmation */
let confirmSub = null;
/** Promise-based confirmation dialog: await confirmAction({ title, body, confirm: "Cut power", danger: true }). */
export function confirmAction(opts) {
  return new Promise((resolve) => (confirmSub ? confirmSub({ ...opts, resolve }) : resolve(window.confirm(opts.title))));
}
export function useConfirmHost() {
  const [req, setReq] = useState(null);
  useEffect(() => {
    confirmSub = setReq;
    return () => { confirmSub = null; };
  }, []);
  const close = (ok) => { req?.resolve(ok); setReq(null); };
  return [req, close];
}

export function useWidth(fallback = 600) {
  const ref = useRef(null);
  const [w, setW] = useState(fallback);
  useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(200, e.contentRect.width)));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

/* ------------------------------------------------------------- colour */
// Categorical series slots (fixed order, never cycled) - validated reference palette.
export const SERIES = {
  light: ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#008300", "#6250d6", "#e34948"],
  dark: ["#3987e5", "#d95926", "#199e70", "#c98500", "#d55181", "#0ca30c", "#9085e9", "#e66767"],
};
// Sequential blue: light mode goes light->dark, dark mode dark->bright (low values recede into the surface).
const SEQ = {
  light: ["#cde2fb", "#b7d3f6", "#9ec5f4", "#86b6ef", "#6da7ec", "#5598e7", "#3987e5", "#2a78d6", "#256abf", "#1c5cab", "#184f95", "#104281"],
  dark: ["#0d366b", "#104281", "#184f95", "#1c5cab", "#256abf", "#2a78d6", "#3987e5", "#5598e7", "#6da7ec", "#86b6ef", "#9ec5f4"],
};
// Diverging blue <-> red around a neutral gray midpoint (comfort temperature).
const DIV = {
  light: { cold: ["#1c5cab", "#3987e5", "#86b6ef", "#cde2fb"], mid: "#f0efec", hot: ["#f5cfcf", "#eb9a99", "#e34948", "#b83232"] },
  dark: { cold: ["#86b6ef", "#3987e5", "#1c5cab", "#184f95"], mid: "#383835", hot: ["#7a2b2b", "#b83232", "#e34948", "#f09a99"] },
};
export const SEQ_STOPS = SEQ;

/** Returns {fill, ink} for a 0..1 magnitude. */
export function seqColor(t, dark) {
  const ramp = dark ? SEQ.dark : SEQ.light;
  const i = Math.max(0, Math.min(ramp.length - 1, Math.round(t * (ramp.length - 1))));
  const strong = i >= Math.ceil(ramp.length * 0.55);
  return { fill: ramp[i], ink: dark ? (strong ? "#0b0b0b" : "#f0efec") : strong ? "#ffffff" : "#0b0b0b" };
}

/** Diverging: value relative to a midpoint, `span` = distance that saturates the arm. */
export function divColor(v, mid, span, dark) {
  const d = dark ? DIV.dark : DIV.light;
  const t = Math.max(-1, Math.min(1, (v - mid) / span));
  if (Math.abs(t) < 0.12) return { fill: d.mid, ink: dark ? "#f0efec" : "#0b0b0b" };
  const arm = t < 0 ? d.cold.slice().reverse() : d.hot; // index 0 = closest to midpoint
  const i = Math.min(arm.length - 1, Math.floor(Math.abs(t) * arm.length));
  const strong = i >= 2;
  return { fill: arm[i], ink: dark ? (strong ? "#0b0b0b" : "#f0efec") : strong ? "#ffffff" : "#0b0b0b" };
}
export const DIV_STOPS = DIV;

/* ------------------------------------------------------------ format */
export const fmt = {
  kw: (v) => (v == null ? "–" : `${v >= 10 ? v.toFixed(0) : v.toFixed(1)} kW`),
  int: (v) => (v == null ? "–" : Math.round(v).toLocaleString()),
  pct: (v) => (v == null ? "–" : `${Math.round(v)}%`),
  time: (iso) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
  ago: (ms) => {
    const s = Math.round((Date.now() - ms) / 1000);
    return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : `${Math.floor(s / 3600)}h ago`;
  },
  clock: (simTime) => (simTime ? simTime.slice(11, 16) : "–"),
};

export const METRIC_LABELS = {
  occupied: "Occupied", people: "People", temperature: "Temperature", humidity: "Humidity",
  power_kw: "Power", lights_on: "Lights", hvac_on: "Air conditioning", equipment_in_use: "Equipment in use",
  equipment_total: "Equipment total", total_slots: "Total slots", occupied_slots: "Occupied slots",
  free_slots: "Free slots", level_pct: "Water level", capacity_l: "Capacity", inflow_lpm: "Inflow",
  outflow_lpm: "Outflow", pump_on: "Pump running", pump_mode: "Pump mode", energy_kwh: "Energy today",
  voltage: "Voltage", current_a: "Current (per phase)", grid: "Grid", motion: "Motion detected",
  motion_events_per_min: "Motion events",
};
export const METRIC_UNITS = {
  temperature: "°C", humidity: "%", power_kw: "kW", level_pct: "%", capacity_l: "L", inflow_lpm: "L/min",
  outflow_lpm: "L/min", energy_kwh: "kWh", voltage: "V", current_a: "A", motion_events_per_min: "/min",
};

export function formatMetric(key, v) {
  if (typeof v === "boolean") return v ? "Yes" : "No";
  if (typeof v === "number") {
    const n = Number.isInteger(v) ? v.toLocaleString() : v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2);
    return METRIC_UNITS[key] ? `${n} ${METRIC_UNITS[key]}` : n;
  }
  return String(v ?? "–");
}

/** Rated (max) power for an asset - used to normalise the energy layer. */
export function ratedKw(spec) {
  const pm = spec.power_model;
  if (!pm) return 1;
  return pm.base_kw + pm.lights_kw + pm.hvac_kw + (pm.per_equipment_kw || 0) * (spec.equipment_total || 0);
}
