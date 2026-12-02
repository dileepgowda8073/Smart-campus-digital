import { Suspense, lazy, useState } from "react";
import { DIV_STOPS, SEQ_STOPS, fmt, seqColor, useDarkMode } from "../lib";
import { COMFORT, LAYERS, alertsByAsset, layerStyle } from "./mapStyle";

// three.js is large: it is only downloaded when someone opens the 3D view
const Campus3D = lazy(() => import("./Campus3D"));

function readView() {
  const fromUrl = new URLSearchParams(window.location.search).get("view"); // e.g. /?view=3d
  if (fromUrl === "2d" || fromUrl === "3d") return fromUrl;
  try { return localStorage.getItem("campus-view") === "3d" ? "3d" : "2d"; } catch { return "2d"; }
}

function Legend({ layer, dark, view }) {
  const hint = view === "3d" ? <span className="muted legend-hint">Drag to rotate · right-drag to pan · scroll to zoom · click a room</span> : null;
  if (layer === "temperature") {
    const d = dark ? DIV_STOPS.dark : DIV_STOPS.light;
    const stops = [...d.cold, d.mid, ...d.hot];
    return (
      <div className="map-legend">
        <span>18°C</span>
        <span className="ramp">{stops.map((c) => <i key={c} style={{ background: c }} />)}</span>
        <span>30°C</span>
        <span className="muted">gray = comfortable ({COMFORT}°C)</span>
        {hint}
      </div>
    );
  }
  const ramp = dark ? SEQ_STOPS.dark : SEQ_STOPS.light;
  return (
    <div className="map-legend">
      <span>{layer === "energy" ? "0%" : "empty"}</span>
      <span className="ramp">{ramp.map((c) => <i key={c} style={{ background: c }} />)}</span>
      <span>{layer === "energy" ? "100% of rated load" : "full"}</span>
      <span className="swatch-offline" /> <span className="muted">no signal</span>
      {hint}
    </div>
  );
}

/** Hover card shared by the 2D and 3D views. tip = { x, y, w, spec, st } */
export function AssetTooltip({ tip }) {
  const m = tip.st?.metrics || {};
  const pos = tip.x > tip.w - 200 ? { right: tip.w - tip.x + 14, top: tip.y + 14 } : { left: tip.x + 14, top: tip.y + 14 };
  return (
    <div className="tooltip" style={pos}>
      <div className="tooltip-title">{tip.spec.name}</div>
      <div className="tooltip-row"><span>Status</span><b>{tip.st?.status ?? "no data"}</b></div>
      {m.people != null && <div className="tooltip-row"><span>People</span><b>{m.people}</b></div>}
      {m.power_kw != null && <div className="tooltip-row"><span>Power</span><b>{fmt.kw(m.power_kw)}</b></div>}
      {m.temperature != null && <div className="tooltip-row"><span>Temp</span><b>{m.temperature}°C</b></div>}
      {m.free_slots != null && <div className="tooltip-row"><span>Free</span><b>{m.free_slots}</b></div>}
      {m.level_pct != null && <div className="tooltip-row"><span>Level</span><b>{fmt.pct(m.level_pct)}</b></div>}
      <div className="tooltip-hint">Click for details</div>
    </div>
  );
}

function Map2D({ campus, assets, alerts, selected, onSelect, layer, dark }) {
  const [tip, setTip] = useState(null);
  const { width, height } = campus.map;
  const alertBy = alertsByAsset(alerts);
  const meterOf = Object.fromEntries(campus.buildings.map((b) => [b.id, assets[b.meter]]));

  return (
    <div className="map-wrap" onMouseLeave={() => setTip(null)}>
      <svg viewBox={`0 0 ${width} ${height}`} className="map" role="img" aria-label="Campus floor plan">
        <defs>
          <pattern id="offline" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="8" height="8" fill="var(--surface-2)" />
            <line x1="0" y1="0" x2="0" y2="8" stroke="var(--baseline)" strokeWidth="3" />
          </pattern>
        </defs>

        {campus.buildings.map((b) => {
          const meter = meterOf[b.id];
          const down = meter?.metrics?.grid === "down";
          const s = b.shape;
          return (
            <g key={b.id}>
              <rect x={s.x} y={s.y} width={s.w} height={s.h} rx="10" className={`building ${down ? "down" : ""}`} />
              <text x={s.x + 2} y={s.y - 8} className="building-label">
                {b.name}
                {meter?.online && !down && <tspan className="building-kw"> · {fmt.kw(meter.metrics.power_kw)}</tspan>}
                {down && <tspan className="building-down"> · ⚡ grid down</tspan>}
              </text>
            </g>
          );
        })}

        {campus.assets.filter((a) => a.shape).map((spec) => {
          const st = assets[spec.id];
          const s = spec.shape;
          const style = layerStyle(layer, spec, st, dark);
          const sev = alertBy[spec.id];
          const isSel = selected === spec.id;
          const small = s.h < 40;
          const m = st?.metrics || {};
          return (
            <g key={spec.id} className="asset" tabIndex={0} role="button" aria-label={`${spec.name}: ${st?.status ?? "no data"}`}
               onClick={() => onSelect(spec.id)}
               onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && onSelect(spec.id)}
               onMouseMove={(e) => {
                 const r = e.currentTarget.ownerSVGElement.getBoundingClientRect();
                 setTip({ x: e.clientX - r.left, y: e.clientY - r.top, w: r.width, spec, st });
               }}>
              <rect x={s.x} y={s.y} width={s.w} height={s.h} rx="4" fill={style.fill}
                    className={`asset-rect ${sev ? `sev-${sev}` : ""} ${isSel ? "selected" : ""}`} />
              {spec.type === "water_tank" && st?.online && (
                <rect x={s.x + 4} y={s.y + s.h - 4 - (s.h - 30) * (m.level_pct / 100)} width={s.w - 8}
                      height={(s.h - 30) * (m.level_pct / 100)} rx="2" fill={seqColor(0.6, dark).fill} />
              )}
              <text x={s.x + 6} y={s.y + (small ? s.h / 2 : 14)} dominantBaseline={small ? "middle" : "auto"}
                    className="asset-id" fill={style.ink}>
                {spec.type === "parking" ? spec.name : spec.type === "water_tank" ? spec.name.replace("Water ", "") : spec.id}
              </text>
              {spec.type === "water_tank" ? (
                <text x={s.x + s.w - 6} y={s.y + 14} textAnchor="end" className="asset-id" fill={style.ink}>
                  {st?.online ? fmt.pct(m.level_pct) : "offline"}
                </text>
              ) : !small && (
                <text x={s.x + s.w / 2} y={s.y + s.h / 2 + 8} textAnchor="middle" className="asset-value" fill={style.ink}>
                  {style.value}
                </text>
              )}
              {small && style.value && (
                <text x={s.x + s.w - 6} y={s.y + s.h / 2} textAnchor="end" dominantBaseline="middle" className="asset-id" fill={style.ink}>
                  {style.value}
                </text>
              )}
              {sev && (
                <g transform={`translate(${s.x + s.w - 9},${s.y + 9})`}>
                  <circle r="8" className={`badge-dot sev-${sev}`} />
                  <text textAnchor="middle" dominantBaseline="central" className="badge-mark">!</text>
                </g>
              )}
            </g>
          );
        })}
      </svg>
      {tip && <AssetTooltip tip={tip} />}
    </div>
  );
}

export default function CampusMap({ campus, assets, alerts, selected, onSelect }) {
  const [layer, setLayer] = useState("occupancy");
  const [view, setViewState] = useState(readView);
  const [notice, setNotice] = useState(null);
  const dark = useDarkMode();
  const setView = (v) => {
    setViewState(v);
    try { localStorage.setItem("campus-view", v); } catch { /* storage unavailable: keep choice in memory */ }
  };
  if (!campus) return <div className="card map-card"><div className="chart-empty">Loading campus model…</div></div>;

  const props = { campus, assets, alerts, selected, onSelect, layer, dark };
  return (
    <div className="card map-card">
      <div className="card-head">
        <h2>Live campus</h2>
        <div className="map-controls">
          <div className="segmented" role="tablist" aria-label="Map layer">
            {LAYERS.map((l) => (
              <button key={l.id} role="tab" aria-selected={layer === l.id} className={layer === l.id ? "on" : ""} onClick={() => setLayer(l.id)}>
                {l.label}
              </button>
            ))}
          </div>
          <div className="segmented" role="tablist" aria-label="View">
            {["2d", "3d"].map((v) => (
              <button key={v} role="tab" aria-selected={view === v} className={view === v ? "on" : ""}
                      onClick={() => { setNotice(null); setView(v); }}>
                {v.toUpperCase()}
              </button>
            ))}
          </div>
        </div>
      </div>
      {notice && <div className="note">{notice}</div>}
      {view === "2d" ? (
        <Map2D {...props} />
      ) : (
        <Suspense fallback={<div className="chart-empty" style={{ height: 420 }}>Loading 3D engine…</div>}>
          <Campus3D {...props} onUnsupported={() => { setView("2d"); setNotice("3D view needs WebGL, which this browser doesn't provide. Showing the 2D map."); }} />
        </Suspense>
      )}
      <Legend layer={layer} dark={dark} view={view} />
    </div>
  );
}
