import { useMemo, useState } from "react";
import { SERIES, api, fmt, useDarkMode, usePolling, useWidth } from "../lib";
import { Severity } from "./Panels";

const SHORT = { A: "Block A", B: "Block B", LAB: "Labs", LIB: "Library" };
const hhmm = (iso) => iso.slice(11, 16);

function niceMax(max) {
  if (!(max > 0)) return 1;
  const step = 10 ** Math.floor(Math.log10(max / 4));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * step * 4 >= max) return m * step * 4;
  return max;
}

/** Actual (solid) + forecast median (dashed) + 80 % band, "now" divider, optional demand limit. */
function ForecastChart({ history, forecast, color, limit, height = 250 }) {
  const [ref, width] = useWidth();
  const [hover, setHover] = useState(null);
  const m = { l: 44, r: 16, t: 16, b: 24 };
  const iw = Math.max(10, width - m.l - m.r);
  const ih = height - m.t - m.b;

  const g = useMemo(() => {
    const pts = [
      ...history.map((h) => ({ x: Date.parse(h.t), t: h.t, y: h.y })),
      ...forecast.map((f) => ({ x: Date.parse(f.t), t: f.t, p10: f.p10, p50: f.p50, p90: f.p90 })),
    ];
    if (pts.length < 2) return null;
    const x0 = pts[0].x, x1 = pts[pts.length - 1].x;
    const dataMax = Math.max(...pts.map((p) => p.p90 ?? p.y));
    const ymax = niceMax(Math.max(dataMax, limit && limit < dataMax * 1.6 ? limit : 0));
    const sx = (x) => m.l + ((x - x0) / (x1 - x0 || 1)) * iw;
    const sy = (y) => m.t + ih - (Math.min(y, ymax) / ymax) * ih;
    const line = (arr, key) => arr.map((p, i) => `${i ? "L" : "M"}${sx(p.x).toFixed(1)},${sy(p[key]).toFixed(1)}`).join("");
    const hist = pts.filter((p) => p.y != null);
    const fc = pts.filter((p) => p.p50 != null);
    const last = hist[hist.length - 1];
    // forecast path starts at the last actual so the two lines join
    const fcLine = last && fc.length ? [{ x: last.x, p50: last.y }, ...fc] : fc;
    const band = fc.length && last
      ? `M${sx(last.x)},${sy(last.y)}` + fc.map((p) => `L${sx(p.x).toFixed(1)},${sy(p.p90).toFixed(1)}`).join("") +
        [...fc].reverse().map((p) => `L${sx(p.x).toFixed(1)},${sy(p.p10).toFixed(1)}`).join("") + "Z"
      : "";
    const yt = [0, 0.25, 0.5, 0.75, 1].map((f) => f * ymax);
    const xt = [pts[0], last, pts[pts.length - 1]].filter(Boolean);
    return { pts, sx, sy, hist: line(hist, "y"), fc: line(fcLine, "p50"), band, yt, xt, nowX: last ? sx(last.x) : null, ymax };
  }, [history, forecast, limit, iw, ih]);

  // keep the same measured element mounted in every state so the width observer stays attached
  if (!g) return <div className="chart" ref={ref}><div className="chart-empty" style={{ height }}>Waiting for data…</div></div>;

  const onMove = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - r.left;
    let best = 0;
    g.pts.forEach((p, i) => { if (Math.abs(g.sx(p.x) - px) < Math.abs(g.sx(g.pts[best].x) - px)) best = i; });
    setHover(best);
  };
  const hp = hover != null ? g.pts[hover] : null;

  return (
    <div className="chart" ref={ref}>
      <div className="legend">
        <span><i className="key-line" style={{ background: color }} />Actual</span>
        <span><i className="key-dash" style={{ borderColor: color }} />Forecast (median)</span>
        <span><i className="key-band" style={{ background: color }} />80% range</span>
        {limit && g.ymax >= limit && <span><i className="key-dash limit" />Demand limit</span>}
      </div>
      <div style={{ position: "relative" }}>
        <svg width={width} height={height} onMouseMove={onMove} onMouseLeave={() => setHover(null)} role="img"
             aria-label="Load forecast chart: actual load, forecast median and 80% range">
          {g.yt.map((v, k) => (
            <g key={k}>
              <line x1={m.l} x2={m.l + iw} y1={g.sy(v)} y2={g.sy(v)} className={k === 0 ? "axis" : "grid"} />
              <text x={m.l - 6} y={g.sy(v)} className="tick" textAnchor="end" dominantBaseline="middle">{v.toFixed(0)}</text>
            </g>
          ))}
          <text x={m.l - 6} y={0} className="tick" textAnchor="end" dominantBaseline="hanging">kW</text>
          {g.xt.map((p, k) => (
            <text key={k} x={g.sx(p.x)} y={height - 6} className="tick"
                  textAnchor={k === 0 ? "start" : k === g.xt.length - 1 ? "end" : "middle"}>{hhmm(p.t)}</text>
          ))}
          {g.nowX != null && (
            <g>
              <rect x={g.nowX} y={m.t} width={m.l + iw - g.nowX} height={ih} className="future-zone" />
              <line x1={g.nowX} x2={g.nowX} y1={m.t - 4} y2={m.t + ih} className="now-line" />
              <text x={g.nowX + 4} y={m.t - 4} className="tick">now</text>
            </g>
          )}
          {limit && g.ymax >= limit && (
            <g>
              <line x1={m.l} x2={m.l + iw} y1={g.sy(limit)} y2={g.sy(limit)} className="limit-line" />
              <text x={m.l + iw - 4} y={g.sy(limit) - 4} className="tick" textAnchor="end">limit {limit} kW</text>
            </g>
          )}
          <path d={g.band} fill={color} opacity="0.16" />
          <path d={g.hist} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" />
          <path d={g.fc} fill="none" stroke={color} strokeWidth="2" strokeDasharray="5 4" strokeLinejoin="round" />
          {hp && (
            <g>
              <line x1={g.sx(hp.x)} x2={g.sx(hp.x)} y1={m.t} y2={m.t + ih} className="crosshair" />
              <circle cx={g.sx(hp.x)} cy={g.sy(hp.y ?? hp.p50)} r="4.5" fill={color} className="dot" />
            </g>
          )}
        </svg>
        {hp && (
          <div className="tooltip" style={g.sx(hp.x) > width - 190 ? { right: width - g.sx(hp.x) + 12, top: 8 } : { left: g.sx(hp.x) + 12, top: 8 }}>
            <div className="tooltip-title">{hhmm(hp.t)} campus time</div>
            {hp.y != null ? (
              <div className="tooltip-row"><span>Actual</span><b>{fmt.kw(hp.y)}</b></div>
            ) : (
              <>
                <div className="tooltip-row"><span>Forecast</span><b>{fmt.kw(hp.p50)}</b></div>
                <div className="tooltip-row"><span>80% range</span><b>{hp.p10.toFixed(1)}–{hp.p90.toFixed(1)}</b></div>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function pct(x) {
  return `${Math.round(Math.abs(x) * 100)}%`;
}

function QualityLine({ m }) {
  if (!m?.mae_kw && m?.mae_kw !== 0) return <span className="muted">Not enough history for a backtest yet.</span>;
  const vsP = 1 - m.mae_kw / m.mae_persistence_kw;
  const vsS = 1 - m.mae_kw / m.mae_seasonal_kw;
  return (
    <span>
      Typical error <b>{m.mae_kw.toFixed(2)} kW</b> ·{" "}
      {vsP >= 0 ? `${pct(vsP)} better` : `${pct(vsP)} worse`} than “no change” ·{" "}
      {vsS >= 0 ? `${pct(vsS)} better` : `${pct(vsS)} worse`} than “same as yesterday” ·{" "}
      80% range held the actual {pct(m.interval_coverage)} of the time
    </span>
  );
}

export function ForecastPanel({ campus }) {
  const [building, setBuilding] = useState("ALL");
  const dark = useDarkMode();
  const data = usePolling(() => api(`/api/forecast?building=${building}`), building, 15000);
  const metered = (campus?.buildings || []).filter((b) => b.meter).map((b) => b.id);
  const palette = dark ? SERIES.dark : SERIES.light;
  // colour follows the building (same slots as the power chart); the campus total uses primary ink
  const color = building === "ALL" ? "var(--text-primary)" : palette[metered.indexOf(building)] ?? palette[0];

  const f = data;
  const hourAhead = f?.forecast?.[11];
  const overLimit = f?.demand_limit_kw && f?.peak && f.peak.p90 > f.demand_limit_kw;
  const metrics = f?.model?.metrics || {};

  return (
    <div className="card forecast-card">
      <div className="card-head">
        <div>
          <h2>Load forecast <span className="tag">ML</span></h2>
          <div className="muted">Next 2 campus hours · gradient-boosted trees retrained every 10 min</div>
        </div>
        <div className="segmented" role="tablist" aria-label="Forecast scope">
          {["ALL", ...metered].map((b) => (
            <button key={b} role="tab" aria-selected={building === b} className={building === b ? "on" : ""} onClick={() => setBuilding(b)}>
              {b === "ALL" ? "Campus" : SHORT[b] ?? b}
            </button>
          ))}
        </div>
      </div>

      {!f ? (
        <div className="chart-empty" style={{ height: 250 }}>Loading forecast…</div>
      ) : f.status === "collecting" ? (
        <div className="collecting">
          <p>Collecting history before the first training: <b>{Math.round(f.progress * 100)}%</b> of one campus day.</p>
          <div className="progress"><i style={{ width: `${f.progress * 100}%` }} /></div>
          <p className="muted">Or backfill past days with <code>simulator/backfill.py</code> (see README).</p>
        </div>
      ) : (
        <>
          <div className="forecast-stats">
            <div><span className="muted">In 1 hour</span><b>{hourAhead ? fmt.kw(hourAhead.p50) : "–"}</b>
              {hourAhead && <span className="muted">{hourAhead.p10.toFixed(1)}–{hourAhead.p90.toFixed(1)} kW</span>}</div>
            <div><span className="muted">Peak in next 2 h</span><b>{f.peak ? fmt.kw(f.peak.p50) : "–"}</b>
              {f.peak && <span className="muted">at {hhmm(f.peak.t)}</span>}</div>
            <div><span className="muted">Energy next 2 h</span><b>{f.energy_kwh_next != null ? `${f.energy_kwh_next.toFixed(0)} kWh` : "–"}</b></div>
            {f.demand_limit_kw && (
              <div><span className="muted">Demand limit {f.demand_limit_kw} kW</span>
                {overLimit
                  ? <Severity level="warning" />
                  : <b className="ok-text">✓ within limit</b>}
                {overLimit && <span className="muted">may be exceeded around {hhmm(f.peak.t)}</span>}
              </div>
            )}
          </div>
          <ForecastChart history={f.history} forecast={f.forecast} color={color} limit={f.demand_limit_kw} />
          <div className="quality">
            {building === "ALL" ? (
              <details>
                <summary>Model quality: backtest on the last campus day, per building</summary>
                <div className="table-wrap">
                  <table>
                    <thead><tr><th>Building</th><th>Error (MAE)</th><th>“No change”</th><th>“Same as yesterday”</th><th>80% range coverage</th></tr></thead>
                    <tbody>
                      {metered.map((b) => {
                        const m = metrics[b] || {};
                        return (
                          <tr key={b}>
                            <td>{SHORT[b] ?? b}</td><td>{m.mae_kw?.toFixed(2) ?? "–"} kW</td>
                            <td>{m.mae_persistence_kw?.toFixed(2) ?? "–"} kW</td><td>{m.mae_seasonal_kw?.toFixed(2) ?? "–"} kW</td>
                            <td>{m.interval_coverage != null ? pct(m.interval_coverage) : "–"}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <p className="muted">
                  {f.model.algorithm}. Trained {f.model.trained_at ? fmt.ago(Date.parse(f.model.trained_at)) : "–"} on{" "}
                  {f.model.samples?.toLocaleString()} samples in {f.model.train_seconds}s. The campus range adds up the building ranges, so it is on the wide side.
                </p>
              </details>
            ) : (
              <p className="muted"><QualityLine m={metrics[building]} /></p>
            )}
          </div>
        </>
      )}
    </div>
  );
}
