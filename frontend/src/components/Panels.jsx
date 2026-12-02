import { useState } from "react";
import LineChart from "./LineChart";
import { METRIC_LABELS, SERIES, api, confirmAction, fmt, formatMetric, post, toast, useDarkMode, usePolling } from "../lib";
import { Sparkline } from "./Shell";

/* ------------------------------------------------------------ severity */
const SEV_LABEL = { critical: "Critical", warning: "Warning", info: "Info", high: "High", medium: "Medium", low: "Low" };
export function Severity({ level }) {
  const icon = {
    critical: <path d="M5 1h6l4 4v6l-4 4H5l-4-4V5z" />,
    high: <path d="M8 1l7 14H1z" />,
    warning: <path d="M8 1l7 14H1z" />,
  }[level] ?? <circle cx="8" cy="8" r="7" />;
  return (
    <span className={`sev sev-${level}`}>
      <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">{icon}</svg>
      {SEV_LABEL[level] ?? level}
    </span>
  );
}

const MlTag = ({ alert }) => (alert.kind === "ml_anomaly" ? <span className="tag" title="Found by the IsolationForest model">ML</span> : null);

/* ---------------------------------------------------------------- KPIs */
function Delta({ series, unit = "", digits = 0 }) {
  const v = series.filter((x) => typeof x === "number");
  if (v.length < 3) return <span className="kpi-delta muted">collecting trend…</span>;
  const d = v[v.length - 1] - v[0];
  const mins = Math.max(1, Math.round((v.length - 1) * 5 / 60));
  const shown = Math.abs(d).toFixed(digits);
  if (Number(shown) === 0) return <span className="kpi-delta muted">steady · {mins} min</span>;
  return <span className="kpi-delta muted">{d > 0 ? "▲" : "▼"} {shown}{unit} in {mins} min</span>;
}

/** Summary tiles: live value, a 10-minute trend line, the change, and a click-through to Explore. */
export function KpiBar({ summary, alerts, trend = [], onExplore }) {
  const s = summary;
  const minWater = s && Object.values(s.water_level_pct).length ? Math.min(...Object.values(s.water_level_pct)) : null;
  const crit = alerts.filter((a) => a.severity === "critical").length;
  const col = (k) => trend.map((p) => p[k]);
  const tiles = [
    { label: "People on campus", value: s ? fmt.int(s.people_total) : "–", key: "people", go: { status: "occupied" }, hint: "occupied rooms" },
    { label: "Classrooms in use", value: s ? `${s.classrooms.occupied} / ${s.classrooms.total}` : "–", key: "classrooms", go: { type: "classroom" }, hint: "classrooms" },
    { label: "Labs active", value: s ? `${s.labs.active} / ${s.labs.total}` : "–", key: "labs", go: { type: "lab" }, hint: "labs",
      sub: s ? `${s.labs.equipment_in_use} machines running` : "" },
    { label: "Campus power", value: s ? fmt.kw(s.power_kw_total) : "–", key: "power", unit: " kW", digits: 1, go: { type: "energy_meter" }, hint: "energy meters" },
    { label: "Free parking", value: s ? `${s.parking.free} / ${s.parking.total}` : "–", key: "parking", go: { type: "parking" }, hint: "parking lots" },
    { label: "Lowest water tank", value: fmt.pct(minWater), key: "water", unit: "%", go: { type: "water_tank" }, hint: "water tanks" },
    { label: "Open alerts", value: alerts.length, key: "alerts", go: { status: "alert" }, hint: "assets with alerts",
      sub: crit ? <Severity level="critical" /> : null },
  ];
  return (
    <section className="kpis" aria-label="Campus summary">
      {tiles.map((t) => (
        <button className="kpi kpi-btn" key={t.label} onClick={() => onExplore?.(t.go)} title={`Explore ${t.hint}`}>
          <div className="kpi-label">{t.label}</div>
          <div className="kpi-value">{t.value}</div>
          <div className="kpi-foot">
            <div className="kpi-sub">{t.sub ?? <Delta series={col(t.key)} unit={t.unit} digits={t.digits} />}</div>
            <Sparkline values={col(t.key)} width={64} height={22} />
          </div>
        </button>
      ))}
    </section>
  );
}

/* --------------------------------------------------------- asset panel */
const COMMANDS = {
  classroom: [["lights_off", "Lights off"], ["hvac_off", "AC off"], ["all_off", "All off"], ["reset", "Reset AC fault"]],
  lab: [["all_off", "All off"], ["reset", "Reset equipment/AC fault"]],
  water_tank: [["pump:on", "Pump on"], ["pump:off", "Pump off"], ["pump:auto", "Pump auto"]],
};
const CHART_METRICS = ["power_kw", "people", "temperature", "humidity", "free_slots", "level_pct", "motion_events_per_min", "equipment_in_use", "voltage"];

export function AssetPanel({ assetId, campus, assets, alerts, onClose }) {
  const spec = campus?.assets.find((a) => a.id === assetId);
  const st = assets[assetId];
  const [msg, setMsg] = useState(null);
  const numeric = CHART_METRICS.filter((k) => typeof st?.metrics?.[k] === "number");
  const [metric, setMetric] = useState(null);
  const shown = numeric.includes(metric) ? metric : numeric[0];
  const dark = useDarkMode();
  const hist = usePolling(() => api(`/api/assets/${assetId}/history?minutes=20`), assetId, 10000);
  if (!spec) return null;

  const points = (hist || []).map((h) => ({ x: Date.parse(h.ts), label: h.sim_time?.slice(11) ?? fmt.time(h.ts), v: h.metrics[shown] }));
  const mine = alerts.filter((a) => a.asset_id === assetId);

  const send = async (cmd, label) => {
    const [action, state] = cmd.split(":");
    const people = st?.metrics?.people ?? 0;
    if (["lights_off", "hvac_off", "all_off"].includes(action) && people > 0) {
      const ok = await confirmAction({
        title: `${label} in ${spec.name}?`,
        body: `${people} people are in this room right now. The command goes to the room's controller over MQTT.`,
        confirm: label, danger: true,
      });
      if (!ok) return;
    }
    setMsg({ kind: "pending", text: "Sending…" });
    try {
      await post(`/api/commands/${assetId}`, state ? { action, state } : { action });
      setMsg(null);
      toast({ kind: "ok", title: `${label}: sent to ${spec.id}`, body: "The twin updates when the device reports back.", ttl: 4500 });
    } catch (e) {
      setMsg({ kind: "err", text: e.message });
    }
  };

  return (
    <div className="card asset-panel">
      <div className="card-head">
        <div>
          <h2>{spec.name}</h2>
          <div className="muted">
            {spec.type.replace("_", " ")} · building {spec.building}
            {st?.device_id ? ` · ${st.device_id}` : ""}
          </div>
        </div>
        <button className="icon-btn" onClick={onClose} aria-label="Close details">✕</button>
      </div>
      <div className="status-line">
        <span className={`pill ${st?.online ? "pill-ok" : "pill-off"}`}>{st?.status ?? "no data"}</span>
        {st?.last_seen && <span className="muted">updated {fmt.time(st.last_seen)}</span>}
      </div>
      {mine.length > 0 && (
        <ul className="alert-list compact">
          {mine.map((a) => (
            <li key={a.id}><Severity level={a.severity} /><MlTag alert={a} /> {a.message}{a.action_taken && <div className="muted">↳ {a.action_taken}</div>}</li>
          ))}
        </ul>
      )}
      <dl className="metrics">
        {Object.entries(st?.metrics || {}).map(([k, v]) => (
          <div key={k}><dt>{METRIC_LABELS[k] ?? k}</dt><dd>{formatMetric(k, v)}</dd></div>
        ))}
      </dl>
      {numeric.length > 0 && (
        <>
          <div className="card-head sub">
            <h3>Last 20 minutes</h3>
            <select value={shown} onChange={(e) => setMetric(e.target.value)} aria-label="Metric to chart">
              {numeric.map((k) => <option key={k} value={k}>{METRIC_LABELS[k] ?? k}</option>)}
            </select>
          </div>
          <LineChart points={points} series={[{ key: "v", label: METRIC_LABELS[shown], color: (dark ? SERIES.dark : SERIES.light)[0] }]}
                     height={170} empty="Collecting history (stored every 10 s)…" />
        </>
      )}
      {COMMANDS[spec.type] && (
        <div className="commands">
          <h3>Remote control</h3>
          <div className="btn-row">
            {COMMANDS[spec.type].map(([c, label]) => <button key={c} onClick={() => send(c, label)}>{label}</button>)}
          </div>
          {msg && <div className={`note note-${msg.kind}`}>{msg.text}</div>}
        </div>
      )}
    </div>
  );
}

/* -------------------------------------------------------------- alerts */
function AnomalyModelNote() {
  const info = usePolling(() => api("/api/anomaly/model"), "anomaly", 60000);
  if (!info) return null;
  const m = info.metrics || {};
  return (
    <p className="muted model-note">
      <span className="tag">ML</span>{" "}
      {info.status !== "ready"
        ? "Anomaly model is learning normal room behaviour from stored telemetry…"
        : <>IsolationForest trained on {fmt.int(m.train_rows + m.test_rows)} room readings. On held-out data it flags{" "}
            {(m.flag_rate * 100).toFixed(m.flag_rate < 0.01 ? 2 : 1)}% of readings ({m.alerts_per_room_day ?? "–"} alerts per
            room-day). It stays quiet while a rule already explains a room.</>}
    </p>
  );
}

export function AlertsPanel({ alerts, events, onSelect }) {
  return (
    <div className="card">
      <div className="card-head"><h2>Alerts</h2><span className="muted">{alerts.length} open</span></div>
      {alerts.length === 0 ? (
        <p className="muted">All systems normal.</p>
      ) : (
        <ul className="alert-list">
          {alerts.map((a) => (
            <li key={a.id}>
              <button className="link" onClick={() => onSelect(a.asset_id)}>
                <Severity level={a.severity} /><MlTag alert={a} /> <b>{a.asset_id}</b> {a.message}
              </button>
              <div className="muted">since {fmt.time(a.started_at)}{a.action_taken ? ` · ${a.action_taken}` : ""}</div>
            </li>
          ))}
        </ul>
      )}
      <h3>Activity</h3>
      {events.length === 0 ? <p className="muted">No events yet.</p> : (
        <ul className="events">
          {events.slice(0, 12).map((e, i) => (
            <li key={i}>
              <span className="muted">{fmt.ago(e.at)}</span> {e.event === "resolved" ? "✓ resolved" : e.event === "opened" ? "● opened" : "↻ updated"}{" "}
              <b>{e.alert.asset_id}</b> {e.alert.kind === "ml_anomaly" ? "ML anomaly" : e.alert.kind.replace("_", " ")}
            </li>
          ))}
        </ul>
      )}
      <AnomalyModelNote />
    </div>
  );
}

/* -------------------------------------------------------- energy chart */
export function EnergyChart({ campus }) {
  const [view, setView] = useState("chart");
  const dark = useDarkMode();
  const data = usePolling(() => api("/api/energy/history?minutes=30&bucket=20"), "energy", 10000);
  const palette = dark ? SERIES.dark : SERIES.light;
  const short = { A: "Block A", B: "Block B", LAB: "Labs", LIB: "Library" };
  // colour follows the building (fixed slot per building id), never its rank
  const series = (data?.buildings || []).map((b, i) => ({ key: b, label: short[b] ?? b, color: palette[i] }));
  const points = (data?.points || []).map((p) => ({ ...p, x: Date.parse(p.ts), label: p.sim_time?.slice(11) ?? fmt.time(p.ts) }));
  return (
    <div className="card">
      <div className="card-head">
        <div>
          <h2>Power by building</h2>
          <div className="muted">kW, energy meters, last 30 min · campus clock on the axis</div>
        </div>
        <div className="segmented">
          <button className={view === "chart" ? "on" : ""} onClick={() => setView("chart")}>Chart</button>
          <button className={view === "table" ? "on" : ""} onClick={() => setView("table")}>Table</button>
        </div>
      </div>
      {view === "chart" ? (
        <LineChart points={points} series={series} unit="kW" height={240} />
      ) : (
        <div className="table-wrap">
          <table>
            <thead><tr><th>Campus time</th>{series.map((s) => <th key={s.key}>{s.label}</th>)}</tr></thead>
            <tbody>
              {points.slice(-20).reverse().map((p) => (
                <tr key={p.x}><td>{p.label}</td>{series.map((s) => <td key={s.key}>{p[s.key]?.toFixed(1) ?? "–"}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------ what-if outage */
export function OutagePanel({ campus }) {
  const blds = campus?.buildings || [];
  const [chosen, setChosen] = useState(["LAB", "UTIL"]);
  const [duration, setDuration] = useState(120);
  const [result, setResult] = useState(null);
  const [err, setErr] = useState(null);
  const [drill, setDrill] = useState(null);

  const toggle = (id) => setChosen((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));
  const run = async () => {
    setErr(null);
    try {
      setResult(await post("/api/simulate/outage", { buildings: chosen.length ? chosen : null, duration_min: duration }));
    } catch (e) { setErr(e.message); }
  };
  const sendDrill = async (action) => {
    if (action === "outage") {
      const where = chosen.length ? blds.filter((b) => chosen.includes(b.id)).map((b) => b.name).join(", ") : "every building";
      const ok = await confirmAction({
        title: "Cut power in the simulation?",
        body: `${where} will lose power in the simulated campus until you restore it. The twin should raise "grid down" within seconds.`,
        confirm: "Cut power", danger: true,
      });
      if (!ok) return;
    }
    try {
      await post("/api/commands/campus", { action, buildings: chosen.length ? chosen : null });
      setDrill(action === "outage" ? `Outage drill started in ${chosen.join(", ") || "all buildings"}. Watch the map.` : "Power restored.");
    } catch (e) { setDrill(e.message); }
  };

  return (
    <div className="card">
      <div className="card-head">
        <div>
          <h2>What-if: power outage</h2>
          <div className="muted">Predicts impact from the live twin state. Doesn't touch the campus.</div>
        </div>
      </div>
      <fieldset className="chips">
        <legend className="muted">Buildings without power</legend>
        {blds.map((b) => (
          <label key={b.id} className={`chip ${chosen.includes(b.id) ? "on" : ""}`}>
            <input type="checkbox" checked={chosen.includes(b.id)} onChange={() => toggle(b.id)} />
            {b.name}
          </label>
        ))}
      </fieldset>
      <div className="btn-row">
        <label className="muted">Duration&nbsp;
          <select value={duration} onChange={(e) => setDuration(+e.target.value)}>
            {[30, 60, 120, 240, 480].map((d) => <option key={d} value={d}>{d >= 60 ? `${d / 60} h` : `${d} min`}</option>)}
          </select>
        </label>
        <button className="primary" onClick={run}>Run simulation</button>
      </div>
      {err && <div className="note note-err">{err}</div>}
      {result && (
        <div className="whatif">
          <div className="whatif-head">
            <Severity level={result.severity} />
            <span><b>{result.totals.people_affected}</b> people affected</span>
            <span><b>{fmt.kw(result.totals.load_lost_kw)}</b> load lost</span>
            <span><b>{result.totals.energy_unserved_kwh} kWh</b> unserved after backup</span>
          </div>
          <div className="table-wrap">
            <table>
              <thead><tr><th>Building</th><th>Load</th><th>Backup</th><th>Critical load covered</th><th>People</th><th>Lab machines</th></tr></thead>
              <tbody>
                {result.buildings.map((b) => (
                  <tr key={b.building}>
                    <td>{b.name}</td><td>{fmt.kw(b.load_kw)}</td><td>{fmt.kw(b.backup_kw)}</td>
                    <td>{b.critical_load_covered ? "✓ yes" : "✕ no"}</td><td>{b.people_affected}</td><td>{b.lab_equipment_interrupted}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {result.water.length > 0 && (
            <ul className="plain">
              {result.water.map((w) => (
                <li key={w.tank}>
                  💧 {w.tank}: {fmt.pct(w.level_pct)}, empty in {w.minutes_until_empty != null ? `${Math.round(w.minutes_until_empty)} min` : "–"}
                  {w.runs_dry_during_outage && <> · <Severity level="critical" /> runs dry during outage</>}
                </li>
              ))}
            </ul>
          )}
          {result.recommendations.length > 0 && (
            <>
              <h3>Recommended response</h3>
              <ol className="recs">{result.recommendations.map((r, i) => <li key={i}>{r}</li>)}</ol>
            </>
          )}
        </div>
      )}
      <details className="drill">
        <summary>Run a live drill on the simulated campus</summary>
        <p className="muted">Sends an MQTT command to the sensor simulator. The selected buildings really lose power in the simulation, and the twin should detect it.</p>
        <div className="btn-row">
          <button className="danger" onClick={() => sendDrill("outage")}>Cut power</button>
          <button onClick={() => sendDrill("restore")}>Restore power</button>
        </div>
        {drill && <div className="note">{drill}</div>}
      </details>
    </div>
  );
}
