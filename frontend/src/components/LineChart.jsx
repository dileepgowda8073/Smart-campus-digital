import { useMemo, useState } from "react";
import { useWidth } from "../lib";

function niceMax(max) {
  if (!(max > 0)) return 1;
  const step = 10 ** Math.floor(Math.log10(max / 4));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * step * 4 >= max) return m * step * 4;
  return max;
}

/**
 * Single-axis line chart with crosshair tooltip, legend (>= 2 series) and direct end labels (<= 4 series).
 * points: [{ x: ms, label: "HH:MM", [series.key]: number }]
 * series: [{ key, label, color }]
 */
export default function LineChart({ points, series, unit = "", height = 220, format = (v) => v.toFixed(1), empty = "Waiting for data…" }) {
  const [ref, width] = useWidth();
  const [hover, setHover] = useState(null);
  const direct = series.length > 1 && series.length <= 4;
  const longest = Math.max(0, ...series.map((s) => s.label.length));
  const m = { l: 44, r: direct ? 14 + longest * 6.5 : 12, t: unit ? 22 : 10, b: 24 };
  const iw = Math.max(10, width - m.l - m.r);
  const ih = height - m.t - m.b;

  const geo = useMemo(() => {
    if (!points?.length) return null;
    const x0 = points[0].x, x1 = points[points.length - 1].x || x0 + 1;
    const ymax = niceMax(Math.max(...points.flatMap((p) => series.map((s) => p[s.key] ?? 0))));
    const sx = (x) => m.l + (x1 === x0 ? iw / 2 : ((x - x0) / (x1 - x0)) * iw);
    const sy = (y) => m.t + ih - (y / ymax) * ih;
    const paths = series.map((s) => {
      let d = "";
      let pen = false;
      for (const p of points) {
        const v = p[s.key];
        if (v == null) { pen = false; continue; }
        d += `${pen ? "L" : "M"}${sx(p.x).toFixed(1)},${sy(v).toFixed(1)}`;
        pen = true;
      }
      return d;
    });
    // direct labels at line ends, nudged apart so they never collide
    const ends = series
      .map((s, i) => {
        const last = [...points].reverse().find((p) => p[s.key] != null);
        return last ? { i, y: sy(last[s.key]) } : null;
      })
      .filter(Boolean)
      .sort((a, b) => a.y - b.y);
    for (let k = 1; k < ends.length; k++) ends[k].y = Math.max(ends[k].y, ends[k - 1].y + 13);
    const yt = [0, 0.25, 0.5, 0.75, 1].map((f) => f * ymax);
    const n = Math.min(5, points.length);
    const xt = Array.from({ length: n }, (_, k) => points[Math.round((k * (points.length - 1)) / Math.max(1, n - 1))]);
    return { sx, sy, paths, ends, yt, xt };
  }, [points, series, iw, ih]);

  const onMove = (e) => {
    if (!geo) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - rect.left;
    let best = 0;
    for (let k = 1; k < points.length; k++) {
      if (Math.abs(geo.sx(points[k].x) - px) < Math.abs(geo.sx(points[best].x) - px)) best = k;
    }
    setHover(best);
  };

  const hp = hover != null && points?.[hover];
  return (
    <div className="chart" ref={ref}>
      {series.length > 1 && (
        <div className="legend" role="list">
          {series.map((s) => (
            <span key={s.key} role="listitem"><i style={{ background: s.color }} />{s.label}</span>
          ))}
        </div>
      )}
      {!geo ? (
        <div className="chart-empty" style={{ height }}>{empty}</div>
      ) : (
        <div style={{ position: "relative" }}>
          <svg width={width} height={height} onMouseMove={onMove} onMouseLeave={() => setHover(null)} role="img"
               aria-label={`Line chart of ${series.map((s) => s.label).join(", ")}`}>
            {geo.yt.map((v, k) => (
              <g key={k}>
                <line x1={m.l} x2={m.l + iw} y1={geo.sy(v)} y2={geo.sy(v)} className={k === 0 ? "axis" : "grid"} />
                <text x={m.l - 6} y={geo.sy(v)} className="tick" textAnchor="end" dominantBaseline="middle">
                  {format(v)}
                </text>
              </g>
            ))}
            {geo.xt.map((p, k) => (
              <text key={k} x={geo.sx(p.x)} y={height - 6} className="tick"
                    textAnchor={k === 0 ? "start" : k === geo.xt.length - 1 ? "end" : "middle"}>{p.label}</text>
            ))}
            {unit && <text x={m.l - 6} y={0} className="tick" textAnchor="end" dominantBaseline="hanging">{unit}</text>}
            {geo.paths.map((d, i) => (
              <path key={series[i].key} d={d} fill="none" stroke={series[i].color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
            ))}
            {direct && geo.ends.map(({ i, y }) => (
              <text key={i} x={m.l + iw + 6} y={y} className="direct-label" dominantBaseline="middle">{series[i].label}</text>
            ))}
            {hp && (
              <g>
                <line x1={geo.sx(hp.x)} x2={geo.sx(hp.x)} y1={m.t} y2={m.t + ih} className="crosshair" />
                {series.map((s) => hp[s.key] != null && (
                  <circle key={s.key} cx={geo.sx(hp.x)} cy={geo.sy(hp[s.key])} r="4.5" fill={s.color} className="dot" />
                ))}
              </g>
            )}
            <rect x={m.l} y={m.t} width={iw} height={ih} fill="transparent" />
          </svg>
          {hp && (
            <div className="tooltip" style={{ left: Math.min(geo.sx(hp.x) + 12, width - 170), top: 8 }}>
              <div className="tooltip-title">{hp.label}</div>
              {series.map((s) => (
                <div key={s.key} className="tooltip-row">
                  <i style={{ background: s.color }} />
                  <span>{s.label}</span>
                  <b>{hp[s.key] == null ? "–" : `${format(hp[s.key])} ${unit}`}</b>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
