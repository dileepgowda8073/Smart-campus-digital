// Shared encoding for the 2D and 3D campus views: one source of truth for colours and labels.
import { divColor, fmt, ratedKw, seqColor } from "../lib";

export const LAYERS = [
  { id: "occupancy", label: "Occupancy" },
  { id: "energy", label: "Energy" },
  { id: "temperature", label: "Temperature" },
];
export const ROOMS = new Set(["classroom", "lab", "library"]);
export const COMFORT = 24;
export const OFFLINE = "url(#offline)";

/** Returns { fill, ink, value } for an asset under the active layer. Fill may be a CSS var or OFFLINE. */
export function layerStyle(layer, spec, st, dark) {
  const m = st?.metrics || {};
  if (!st?.online) return { fill: OFFLINE, ink: "var(--text-muted)", value: st ? "offline" : "" };
  if (spec.type === "water_tank" || spec.type === "energy_meter") return { fill: "var(--surface-2)", ink: "var(--text-primary)" };
  if (layer === "occupancy") {
    if (ROOMS.has(spec.type)) {
      const t = (m.people || 0) / (spec.capacity || 1);
      return m.people
        ? { ...seqColor(t, dark), value: `${m.people}/${spec.capacity}` }
        : { fill: "var(--surface-2)", ink: "var(--text-secondary)", value: "free" };
    }
    if (spec.type === "parking") {
      const t = (m.occupied_slots || 0) / (m.total_slots || 1);
      return { ...seqColor(t, dark), value: `${m.free_slots} free` };
    }
    if (spec.type === "corridor") {
      const t = Math.min(1, (m.motion_events_per_min || 0) / 12);
      return m.motion
        ? { ...seqColor(t, dark), value: `${m.motion_events_per_min}/min` }
        : { fill: "var(--surface-2)", ink: "var(--text-muted)", value: "quiet" };
    }
  }
  if (layer === "energy" && ROOMS.has(spec.type)) {
    const kw = m.power_kw || 0;
    return { ...seqColor(Math.min(1, kw / ratedKw(spec)), dark), value: fmt.kw(kw) };
  }
  if (layer === "temperature" && ROOMS.has(spec.type) && m.temperature != null) {
    return { ...divColor(m.temperature, COMFORT, 6, dark), value: `${m.temperature.toFixed(1)}°` };
  }
  return { fill: "var(--surface-2)", ink: "var(--text-muted)", value: "" };
}

/** Highest open-alert severity per asset. */
export function alertsByAsset(alerts) {
  const out = {};
  for (const a of alerts) {
    const cur = out[a.asset_id];
    if (!cur || (a.severity === "critical" && cur !== "critical") || (a.severity === "warning" && cur === "info")) {
      out[a.asset_id] = a.severity;
    }
  }
  return out;
}
