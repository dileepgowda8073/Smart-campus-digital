import { useEffect, useMemo, useRef, useState } from "react";
import LineChart from "./LineChart";
import { Severity } from "./Panels";
import { METRIC_LABELS, METRIC_UNITS, SERIES, SEQ_STOPS, api, divColor, fmt, formatMetric, seqColor, useDarkMode, usePolling } from "../lib";

/* ------------------------------------------------------------ options */
const RANGES = [[30, "30 min"], [120, "2 h"], [360, "6 h"], [1440, "24 h"], [10080, "7 days"]];
const bucketFor = (min) => (min <= 30 ? null : Math.round((min * 60) / 240)); // ~240 points per line
const TYPE_LABELS = {
  classroom: "Classrooms", lab: "Labs", library: "Library", corridor: "Corridors",
  parking: "Parking", water_tank: "Water tanks", energy_meter: "Energy meters",
};
const STATUS_OPTIONS = [["all", "Any status"], ["online", "Online"], ["offline", "Offline"], ["occupied", "Occupied"], ["alert", "With open alerts"]];
const COMPARE_METRICS = ["power_kw", "temperature", "people", "humidity", "equipment_in_use", "free_slots", "level_pct",
  "outflow_lpm", "motion_events_per_min", "current_a", "voltage"];
const MAX_COMPARE = SERIES.light.length; // 8 fixed colour slots, never cycled
const KIND_LABELS = {
  energy_waste: "Energy waste", power_spike: "Power spike", ml_anomaly: "ML anomaly", overheat: "Overheating",
  water_low: "Low water", grid_down: "Grid down", parking_full: "Parking full", device_offline: "Sensor offline",
};
const kindLabel = (k) => KIND_LABELS[k] ?? k.replaceAll("_", " ");
const ROOM_TYPES = ["classroom", "lab", "library"];

function inRange(iso, minutes) {
  return Date.now() - Date.parse(iso) <= minutes * 60000;
}
function duration(a) {
  const ms = (a.resolved_at ? Date.parse(a.resolved_at) : Date.now()) - Date.parse(a.started_at);
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`;
}
function stamp(iso) {
  const d = new Date(iso);
  const today = new Date().toDateString() === d.toDateString();
  return today ? fmt.time(iso) : d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/* ------------------------------------------------------------- page */
// Filters live in the URL (?page=explore&type=lab&status=alert...) so a view can be bookmarked or shared.
function urlFilters() {
  const p = new URLSearchParams(location.search);
  const range = Number(p.get("range"));
  return {
    building: p.get("building") || "all", type: p.get("type") || "all", status: p.get("status") || "all",
    query: p.get("q") || "", range: RANGES.some(([m]) => m === range) ? range : 120,
  };
}

export default function Explore({ campus, assets, alerts, onOpenAsset }) {
  const init = useMemo(urlFilters, []);
  const [building, setBuilding] = useState(init.building);
  const [type, setType] = useState(init.type);
  const [status, setStatus] = useState(init.status);
  const [query, setQuery] = useState(init.query);
  const [range, setRange] = useState(init.range);
  const [selected, setSelected] = useState([]); // [{ id, slot }] - a colour slot stays with its asset

  useEffect(() => {
    const url = new URL(location.href);
    const set = (k, v, dflt) => (v === dflt ? url.searchParams.delete(k) : url.searchParams.set(k, v));
    set("building", building, "all"); set("type", type, "all"); set("status", status, "all");
    set("q", query.trim(), ""); set("range", String(range), "120");
    history.replaceState(null, "", url);
  }, [building, type, status, query, range]);

  useEffect(() => {
    if (campus && !selected.length) {
      const start = ["C101", "C102", "L1"].filter((id) => campus.assets.some((a) => a.id === id));
      setSelected(start.map((id, slot) => ({ id, slot })));
    }
  }, [campus]); // eslint-disable-line react-hooks/exhaustive-deps

  const alertsBy = useMemo(() => {
    const m = {};
    for (const a of alerts) (m[a.asset_id] ||= []).push(a);
    return m;
  }, [alerts]);

  const rows = useMemo(() => {
    if (!campus) return [];
    const q = query.trim().toLowerCase();
    return campus.assets
      .map((spec) => ({ spec, st: assets[spec.id], open: alertsBy[spec.id] || [] }))
      .filter(({ spec, st, open }) => {
        if (building !== "all" && spec.building !== building) return false;
        if (type !== "all" && spec.type !== type) return false;
        if (q && !`${spec.id} ${spec.name}`.toLowerCase().includes(q)) return false;
        if (status === "online") return !!st?.online;
        if (status === "offline") return !st?.online;
        if (status === "occupied") return !!st?.metrics?.occupied;
        if (status === "alert") return open.length > 0;
        return true;
      });
  }, [campus, assets, alertsBy, building, type, status, query]);

  const toggle = (id) =>
    setSelected((cur) => {
      if (cur.some((s) => s.id === id)) return cur.filter((s) => s.id !== id);
      if (cur.length >= MAX_COMPARE) return cur;
      const used = new Set(cur.map((s) => s.slot));
      const slot = [...Array(MAX_COMPARE).keys()].find((k) => !used.has(k));
      return [...cur, { id, slot }];
    });

  const reset = () => { setBuilding("all"); setType("all"); setStatus("all"); setQuery(""); };
  const filtered = building !== "all" || type !== "all" || status !== "all" || query;

  if (!campus) return <div className="card"><p className="muted">Loading campus model…</p></div>;

  return (
    <div className="explore">
      <section className="card filters" aria-label="Filters">
        <label>Building
          <select value={building} onChange={(e) => setBuilding(e.target.value)}>
            <option value="all">All buildings</option>
            {campus.buildings.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
        </label>
        <label>Type
          <select value={type} onChange={(e) => setType(e.target.value)}>
            <option value="all">All types</option>
            {Object.entries(TYPE_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </label>
        <label>Status
          <select value={status} onChange={(e) => setStatus(e.target.value)}>
            {STATUS_OPTIONS.map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </label>
        <label className="grow">Search
          <input type="search" placeholder="Asset id or name, e.g. C105 or Chemistry" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
        <div className="range">
          <span>Time range</span>
          <div className="segmented" role="group" aria-label="Time range">
            {RANGES.map(([m, label]) => (
              <button key={m} className={range === m ? "on" : ""} onClick={() => setRange(m)}>{label}</button>
            ))}
          </div>
        </div>
        {filtered && <button className="link reset" onClick={reset}>Clear filters</button>}
      </section>

      <Summary rows={rows} />
      <AssetTable rows={rows} selected={selected} onToggle={toggle} onOpen={onOpenAsset} />
      <CompareChart campus={campus} assets={assets} selected={selected} range={range} onRemove={toggle} />
      <Heatmap campus={campus} building={building} />
      <div className="explore-pair">
        <AlertHistory campus={campus} range={range} building={building} query={query} />
        <CommandLog campus={campus} range={range} building={building} query={query} />
      </div>
    </div>
  );
}

/* ---------------------------------------------------------- summary */
function Summary({ rows }) {
  const online = rows.filter((r) => r.st?.online).length;
  const rooms = rows.filter((r) => ROOM_TYPES.includes(r.spec.type) && r.st?.online);
  const power = rooms.reduce((s, r) => s + (r.st.metrics.power_kw || 0), 0);
  const people = rooms.reduce((s, r) => s + (r.st.metrics.people || 0), 0);
  const occupied = rooms.filter((r) => r.st.metrics.occupied).length;
  const open = rows.reduce((s, r) => s + r.open.length, 0);
  const crit = rows.reduce((s, r) => s + r.open.filter((a) => a.severity === "critical").length, 0);
  const tiles = [
    { label: "Assets shown", value: rows.length, sub: `${online} reporting` },
    { label: "Rooms in use", value: rooms.length ? `${occupied} / ${rooms.length}` : "–" },
    { label: "People in these rooms", value: fmt.int(people) },
    { label: "Room power", value: fmt.kw(power), sub: "sum of room meters" },
    { label: "Open alerts", value: open, sub: crit ? <Severity level="critical" /> : "none critical" },
  ];
  return (
    <section className="kpis" aria-label="Summary of the filtered assets">
      {tiles.map((t) => (
        <div className="kpi" key={t.label}>
          <div className="kpi-label">{t.label}</div>
          <div className="kpi-value">{t.value}</div>
          {t.sub ? <div className="kpi-sub">{t.sub}</div> : null}
        </div>
      ))}
    </section>
  );
}

/* ------------------------------------------------------- asset table */
const COLUMNS = [
  ["id", "Asset", (r) => r.spec.id],
  ["type", "Type", (r) => r.spec.type],
  ["building", "Building", (r) => r.spec.building],
  ["status", "Status", (r) => r.st?.status ?? ""],
  ["people", "People", (r) => r.st?.metrics?.people ?? -1],
  ["power", "Power", (r) => r.st?.metrics?.power_kw ?? -1],
  ["temperature", "Temp.", (r) => r.st?.metrics?.temperature ?? -99],
  ["reading", "Other reading", () => 0],
  ["alerts", "Alerts", (r) => r.open.length],
];

function otherReading(spec, m) {
  if (!m) return "–";
  switch (spec.type) {
    case "parking": return `${m.free_slots ?? "–"} free of ${m.total_slots ?? "–"}`;
    case "water_tank": return `${formatMetric("level_pct", m.level_pct)} · pump ${m.pump_on ? "on" : "off"}`;
    case "energy_meter": return `${formatMetric("voltage", m.voltage)} · grid ${m.grid ?? "–"}`;
    case "corridor": return `${m.motion_events_per_min ?? 0} motion/min`;
    case "lab": return `${m.equipment_in_use ?? 0}/${m.equipment_total ?? "–"} machines · AC ${m.hvac_on ? "on" : "off"}`;
    default: return `lights ${m.lights_on ? "on" : "off"} · AC ${m.hvac_on ? "on" : "off"}`;
  }
}

function AssetTable({ rows, selected, onToggle, onOpen }) {
  const [sort, setSort] = useState(["id", 1]);
  const [showAll, setShowAll] = useState(false);
  const dark = useDarkMode();
  const palette = dark ? SERIES.dark : SERIES.light;
  const slotOf = Object.fromEntries(selected.map((s) => [s.id, s.slot]));
  const sorted = useMemo(() => {
    const get = COLUMNS.find((c) => c[0] === sort[0])[2];
    return [...rows].sort((a, b) => {
      const x = get(a), y = get(b);
      return (typeof x === "number" ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true })) * sort[1];
    });
  }, [rows, sort]);
  const shown = showAll ? sorted : sorted.slice(0, 15);
  const full = selected.length >= MAX_COMPARE;

  return (
    <div className="card">
      <div className="card-head">
        <div>
          <h2>Assets</h2>
          <div className="muted">Live values. Click a row for details and controls · tick up to {MAX_COMPARE} assets to compare them below.</div>
        </div>
        <span className="muted">{rows.length} shown · {selected.length} compared</span>
      </div>
      {rows.length === 0 ? <p className="muted">No assets match these filters.</p> : (
        <div className="table-wrap">
          <table className="asset-table">
            <thead>
              <tr>
                <th aria-label="Compare" />
                {COLUMNS.map(([key, label]) => (
                  <th key={key} aria-sort={sort[0] === key ? (sort[1] > 0 ? "ascending" : "descending") : "none"}>
                    {key === "reading" ? label : (
                      <button className="sort" onClick={() => setSort(([k, d]) => [key, k === key ? -d : 1])}>
                        {label}{sort[0] === key ? (sort[1] > 0 ? " ▲" : " ▼") : ""}
                      </button>
                    )}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map(({ spec, st, open }) => {
                const m = st?.metrics;
                const on = spec.id in slotOf;
                return (
                  <tr key={spec.id} className={`clickable ${on ? "picked" : ""}`} onClick={() => onOpen?.(spec.id)}>
                    <td onClick={(e) => e.stopPropagation()}>
                      <label className="pick">
                        <input type="checkbox" checked={on} disabled={!on && full} onChange={() => onToggle(spec.id)}
                               aria-label={`Compare ${spec.name}`} />
                        {on && <i style={{ background: palette[slotOf[spec.id]] }} />}
                      </label>
                    </td>
                    <td>
                      <button className="row-open" onClick={(e) => { e.stopPropagation(); onOpen?.(spec.id); }}
                              aria-label={`Open ${spec.name}`}><b>{spec.id}</b></button>{" "}
                      <span className="muted">{spec.name}</span>
                    </td>
                    <td>{TYPE_LABELS[spec.type]?.replace(/s$/, "") ?? spec.type}</td>
                    <td>{spec.building}</td>
                    <td><span className={`pill ${st?.online ? "pill-ok" : "pill-off"}`}>{st?.status ?? "no data"}</span></td>
                    <td>{m?.people ?? "–"}</td>
                    <td>{m?.power_kw != null ? formatMetric("power_kw", m.power_kw) : "–"}</td>
                    <td>{m?.temperature != null ? formatMetric("temperature", m.temperature) : "–"}</td>
                    <td className="muted">{otherReading(spec, m)}</td>
                    <td>
                      {open.length === 0 ? <span className="muted">–</span> : open.map((a) => (
                        <span key={a.id} className="alert-chip" title={a.message}>
                          <Severity level={a.severity} /> {kindLabel(a.kind)}
                        </span>
                      ))}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {sorted.length > 15 && (
        <button className="link more" onClick={() => setShowAll((v) => !v)}>
          {showAll ? "Show fewer" : `Show all ${sorted.length}`}
        </button>
      )}
    </div>
  );
}

/* ----------------------------------------------------- compare chart */
function CompareChart({ campus, assets, selected, range, onRemove }) {
  const dark = useDarkMode();
  const palette = dark ? SERIES.dark : SERIES.light;
  const [metric, setMetric] = useState("power_kw");
  const [view, setView] = useState("chart");
  const [data, setData] = useState({});
  const [loading, setLoading] = useState(false);
  const ids = selected.map((s) => s.id).join(",");
  const bucket = bucketFor(range);
  const reqRef = useRef(0);

  useEffect(() => {
    let live = true;
    const load = async (first) => {
      const req = ++reqRef.current;
      if (first) setLoading(true);
      const list = ids ? ids.split(",") : [];
      const res = await Promise.all(list.map((id) =>
        api(`/api/assets/${id}/history?minutes=${range}${bucket ? `&bucket=${bucket}` : ""}`).catch(() => [])));
      if (live && req === reqRef.current) {
        setData(Object.fromEntries(list.map((id, i) => [id, res[i]])));
        setLoading(false);
      }
    };
    load(true);
    const t = setInterval(() => load(false), range <= 120 ? 10000 : 30000);
    return () => { live = false; clearInterval(t); };
  }, [ids, range, bucket]);

  // metrics that at least one compared asset reports as a number
  const available = COMPARE_METRICS.filter((k) => selected.some((s) => typeof assets[s.id]?.metrics?.[k] === "number"));
  const shownMetric = available.includes(metric) ? metric : available[0];
  const series = selected
    .filter((s) => typeof assets[s.id]?.metrics?.[shownMetric] === "number" || data[s.id]?.some((r) => typeof r.metrics?.[shownMetric] === "number"))
    .map((s) => ({ key: s.id, label: s.id, color: palette[s.slot] }));

  const points = useMemo(() => {
    const step = (bucket || 10) * 1000;
    const byX = new Map();
    for (const s of series) {
      for (const r of data[s.key] || []) {
        const v = r.metrics?.[shownMetric];
        if (typeof v !== "number") continue;
        const x = Math.round(Date.parse(r.ts) / step) * step;
        const p = byX.get(x) || { x, sim: r.sim_time };
        p[s.key] = v;
        byX.set(x, p);
      }
    }
    const sorted = [...byX.values()].sort((a, b) => a.x - b.x);
    const out = [];
    const long = range > 1440;
    for (const p of sorted) {
      const prev = out[out.length - 1];
      if (prev && p.x - prev.x > step * 4) out.push({ x: prev.x + step, label: "" }); // gap: break the lines
      out.push({ ...p, label: p.sim ? (long ? p.sim.slice(5, 16) : p.sim.slice(11, 16)) : fmt.time(new Date(p.x).toISOString()) });
    }
    return out;
  }, [data, series.map((s) => s.key).join(), shownMetric, bucket, range]); // eslint-disable-line react-hooks/exhaustive-deps

  const unit = METRIC_UNITS[shownMetric] ?? "";
  const names = Object.fromEntries(campus.assets.map((a) => [a.id, a.name]));

  return (
    <div className="card">
      <div className="card-head">
        <div>
          <h2>Compare over time</h2>
          <div className="muted">
            {bucket ? `Averaged per ${bucket >= 60 ? `${Math.round(bucket / 60)} min` : `${bucket} s`} of real time` : "Every stored reading (every 10 s)"}
            {" "}· campus clock on the axis
          </div>
        </div>
        <div className="head-controls">
          <select value={shownMetric || ""} onChange={(e) => setMetric(e.target.value)} aria-label="Metric to compare" disabled={!available.length}>
            {available.map((k) => <option key={k} value={k}>{METRIC_LABELS[k] ?? k}</option>)}
          </select>
          <div className="segmented">
            <button className={view === "chart" ? "on" : ""} onClick={() => setView("chart")}>Chart</button>
            <button className={view === "table" ? "on" : ""} onClick={() => setView("table")}>Table</button>
          </div>
        </div>
      </div>
      <div className="compare-keys">
        {selected.length === 0 && <span className="muted">Tick assets in the table above to compare them.</span>}
        {selected.map((s) => (
          <button key={s.id} className="chip on" onClick={() => onRemove(s.id)} title="Remove from comparison">
            <i className="swatch" style={{ background: palette[s.slot] }} />{s.id} <span className="muted">{names[s.id]}</span> ✕
          </button>
        ))}
      </div>
      {!selected.length ? null : !shownMetric ? (
        <p className="muted">These assets have no numeric metric in common to chart.</p>
      ) : view === "chart" ? (
        <LineChart points={points} series={series} unit={unit} height={280}
                   format={(v) => (Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1))}
                   empty={loading ? "Loading history…" : "No stored readings in this time range"} />
      ) : (
        <div className="table-wrap">
          <table>
            <thead><tr><th>Campus time</th>{series.map((s) => <th key={s.key}>{s.label}</th>)}</tr></thead>
            <tbody>
              {points.filter((p) => p.label).slice(-30).reverse().map((p) => (
                <tr key={p.x}>
                  <td>{p.label}</td>
                  {series.map((s) => <td key={s.key}>{p[s.key] == null ? "–" : formatMetric(shownMetric, p[s.key])}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/* ----------------------------------------------------------- heatmap */
const HEAT_METRICS = [
  ["occupied", "Occupancy", (v) => fmt.pct(v * 100)],
  ["power_kw", "Power", (v) => formatMetric("power_kw", v)],
  ["people", "People", (v) => v.toFixed(0)],
  ["temperature", "Temperature", (v) => `${v.toFixed(1)} °C`],
];

function Heatmap({ campus, building }) {
  const dark = useDarkMode();
  const [metric, setMetric] = useState("occupied");
  const [type, setType] = useState("classroom");
  const [days, setDays] = useState(7);
  const [hover, setHover] = useState(null);
  const data = usePolling(() => api(`/api/analytics/heatmap?metric=${metric}&type=${type}&minutes=${days * 1440}`),
    `${metric}|${type}|${days}`, 60000);
  const [, label, format] = HEAT_METRICS.find((m) => m[0] === metric);
  const rows = (data?.assets || []).filter((a) => building === "all" || a.building === building);
  const values = rows.flatMap((a) => a.values.filter((v) => v != null));
  const max = metric === "occupied" ? 1 : Math.max(0.001, ...values);
  const temp = metric === "temperature";
  const color = (v) => (temp ? divColor(v, 24, 6, dark) : seqColor(v / max, dark));
  const wrapRef = useRef(null);

  const onEnter = (e, a, h, v) => {
    const box = wrapRef.current.getBoundingClientRect();
    const c = e.currentTarget.getBoundingClientRect();
    setHover({ a, h, v, left: Math.min(c.left - box.left + c.width + 6, box.width - 190), top: c.top - box.top - 4 });
  };

  return (
    <div className="card anchor" id="heatmap">
      <div className="card-head">
        <div>
          <h2>Usage by hour of the campus day</h2>
          <div className="muted">Average per room and hour over the last {days === 1 ? "day" : `${days} days`} of stored readings</div>
        </div>
        <div className="head-controls">
          <select value={type} onChange={(e) => setType(e.target.value)} aria-label="Room type">
            <option value="classroom">Classrooms</option>
            <option value="lab">Labs</option>
          </select>
          <select value={metric} onChange={(e) => setMetric(e.target.value)} aria-label="Metric">
            {HEAT_METRICS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
          <div className="segmented">
            {[1, 7].map((d) => <button key={d} className={days === d ? "on" : ""} onClick={() => setDays(d)}>{d === 1 ? "24 h" : "7 days"}</button>)}
          </div>
        </div>
      </div>
      {!data ? <div className="chart-empty" style={{ height: 200 }}>Loading…</div> : rows.length === 0 ? (
        <p className="muted">No {type === "lab" ? "labs" : "classrooms"} in this building.</p>
      ) : (
        <>
          <div className="table-wrap" ref={wrapRef} style={{ position: "relative" }} onMouseLeave={() => setHover(null)}>
            <div className="heatmap" role="table" aria-label={`${label} by room and hour`}>
              <div className="hm-row hm-head" role="row">
                <span role="columnheader" />
                {data.hours.map((h) => <span key={h} role="columnheader" className="hm-hour">{h % 3 === 0 ? String(h).padStart(2, "0") : ""}</span>)}
              </div>
              {rows.map((a) => (
                <div className="hm-row" role="row" key={a.id}>
                  <span role="rowheader" className="hm-label" title={a.name}>{a.id}</span>
                  {a.values.map((v, h) => {
                    const c = v == null ? null : color(v);
                    return (
                      <span key={h} role="cell" className={`hm-cell ${v == null ? "empty" : ""}`}
                            style={c ? { background: c.fill } : undefined}
                            aria-label={`${a.id} ${String(h).padStart(2, "0")}:00 ${v == null ? "no data" : format(v)}`}
                            onMouseEnter={(e) => onEnter(e, a, h, v)} />
                    );
                  })}
                </div>
              ))}
            </div>
            {hover && (
              <div className="tooltip" style={{ left: hover.left, top: hover.top }}>
                <div className="tooltip-title">{hover.a.id} · {hover.a.name}</div>
                <div className="tooltip-row"><span>{String(hover.h).padStart(2, "0")}:00–{String(hover.h).padStart(2, "0")}:59</span>
                  <b>{hover.v == null ? "no data" : format(hover.v)}</b></div>
                <div className="tooltip-hint">{label}{metric === "occupied" ? " (share of readings occupied)" : ", average"}</div>
              </div>
            )}
          </div>
          <div className="map-legend">
            {temp ? (
              <><span>18 °C</span><span className="ramp">{[18, 20, 22, 24, 26, 28, 30].map((t) => <i key={t} style={{ background: divColor(t, 24, 6, dark).fill }} />)}</span><span>30 °C</span></>
            ) : (
              <><span>{format(0)}</span><span className="ramp">{(dark ? SEQ_STOPS.dark : SEQ_STOPS.light).map((c) => <i key={c} style={{ background: c }} />)}</span><span>{format(max)}</span></>
            )}
            <span className="swatch-empty" /> <span>no data</span>
            <span className="legend-hint muted">{data.rows.toLocaleString()} readings</span>
          </div>
        </>
      )}
    </div>
  );
}

/* ----------------------------------------------------- alert history */
function AlertHistory({ campus, range, building, query }) {
  const data = usePolling(() => api("/api/alerts?active=false&limit=1000"), "alert-history", 15000);
  const [source, setSource] = useState("all");
  const [kind, setKind] = useState("all");
  const [severity, setSeverity] = useState("all");
  const [state, setState] = useState("all");
  const [showAll, setShowAll] = useState(false);
  const bOf = Object.fromEntries(campus.assets.map((a) => [a.id, a.building]));
  const q = query.trim().toLowerCase();

  const scoped = (data || []).filter((a) =>
    inRange(a.started_at, range) && (building === "all" || bOf[a.asset_id] === building) &&
    (!q || `${a.asset_id} ${a.message}`.toLowerCase().includes(q)));
  const counts = {};
  for (const a of scoped) counts[a.kind] = (counts[a.kind] || 0) + 1;
  const list = scoped.filter((a) =>
    (source === "all" || (source === "ml") === (a.kind === "ml_anomaly")) && (kind === "all" || a.kind === kind) &&
    (severity === "all" || a.severity === severity) && (state === "all" || (state === "open") === !a.resolved_at));
  const shown = showAll ? list : list.slice(0, 25);

  return (
    <div className="card">
      <div className="card-head">
        <div>
          <h2>Alert history</h2>
          <div className="muted">Rules and the ML detector, in the selected time range</div>
        </div>
        <span className="muted">{list.length} of {scoped.length}</span>
      </div>
      <div className="kind-chips">
        <button className={`chip ${kind === "all" ? "on" : ""}`} onClick={() => setKind("all")}>All <b>{scoped.length}</b></button>
        {Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([k, n]) => (
          <button key={k} className={`chip ${kind === k ? "on" : ""}`} onClick={() => setKind(kind === k ? "all" : k)}>
            {kindLabel(k)} <b>{n}</b>
          </button>
        ))}
      </div>
      <div className="mini-filters">
        <select value={source} onChange={(e) => setSource(e.target.value)} aria-label="Detector">
          <option value="all">Rules + ML</option><option value="rule">Rules only</option><option value="ml">ML only</option>
        </select>
        <select value={severity} onChange={(e) => setSeverity(e.target.value)} aria-label="Severity">
          <option value="all">Any severity</option><option value="critical">Critical</option><option value="warning">Warning</option><option value="info">Info</option>
        </select>
        <select value={state} onChange={(e) => setState(e.target.value)} aria-label="State">
          <option value="all">Open + resolved</option><option value="open">Open</option><option value="resolved">Resolved</option>
        </select>
      </div>
      {!data ? <p className="muted">Loading…</p> : list.length === 0 ? <p className="muted">No alerts match.</p> : (
        <div className="table-wrap">
          <table className="log-table">
            <thead><tr><th>Started</th><th>Asset</th><th>Alert</th><th>Lasted</th><th>Details</th></tr></thead>
            <tbody>
              {shown.map((a) => (
                <tr key={a.id}>
                  <td>{stamp(a.started_at)}</td>
                  <td><b>{a.asset_id}</b></td>
                  <td><Severity level={a.severity} /> {kindLabel(a.kind)}{a.kind === "ml_anomaly" && <span className="tag">ML</span>}</td>
                  <td>{duration(a)}{!a.resolved_at && <span className="muted"> · open</span>}</td>
                  <td className="wrap">{a.message}{a.action_taken && <div className="muted">↳ {a.action_taken}</div>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {list.length > 25 && <button className="link more" onClick={() => setShowAll((v) => !v)}>{showAll ? "Show fewer" : `Show all ${list.length}`}</button>}
    </div>
  );
}

/* ------------------------------------------------------- command log */
function CommandLog({ campus, range, building, query }) {
  const data = usePolling(() => api("/api/commands?limit=500"), "commands", 15000);
  const [source, setSource] = useState("all");
  const bOf = Object.fromEntries(campus.assets.map((a) => [a.id, a.building]));
  const q = query.trim().toLowerCase();
  const scoped = (data?.recent || []).filter((c) =>
    inRange(c.ts, range) && (building === "all" || bOf[c.asset_id] === building || c.asset_id === "campus") &&
    (!q || c.asset_id.toLowerCase().includes(q)));
  const list = scoped.filter((c) => source === "all" || c.source === source);
  const autoCount = scoped.filter((c) => c.source === "auto").length;
  return (
    <div className="card">
      <div className="card-head">
        <div>
          <h2>Command log</h2>
          <div className="muted">Twin → campus over MQTT. {autoCount} sent automatically in this range.</div>
        </div>
        <div className="segmented">
          {[["all", "All"], ["user", "Dashboard"], ["auto", "Automatic"]].map(([k, l]) => (
            <button key={k} className={source === k ? "on" : ""} onClick={() => setSource(k)}>{l}</button>
          ))}
        </div>
      </div>
      {!data ? <p className="muted">Loading…</p> : list.length === 0 ? <p className="muted">No commands in this range.</p> : (
        <div className="table-wrap">
          <table className="log-table">
            <thead><tr><th>Sent</th><th>Target</th><th>Action</th><th>By</th></tr></thead>
            <tbody>
              {list.slice(0, 40).map((c) => (
                <tr key={c.id}>
                  <td>{stamp(c.ts)}</td>
                  <td><b>{c.asset_id}</b></td>
                  <td>{c.action.replaceAll("_", " ")}{Object.keys(c.params || {}).length ? <span className="muted"> {JSON.stringify(c.params)}</span> : null}</td>
                  <td>{c.source === "auto" ? "auto shut-off" : "dashboard"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
