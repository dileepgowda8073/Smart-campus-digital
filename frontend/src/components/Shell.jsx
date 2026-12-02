import { useEffect, useMemo, useRef, useState } from "react";
import { dismissToast, useConfirmHost, useToasts } from "../lib";

/* ------------------------------------------------------------- modal */
// The parent re-renders every second (live data), so callbacks are read through refs:
// the dialog sets up focus and key handling once, when it opens.
function useLatest(value) {
  const ref = useRef(value);
  ref.current = value;
  return ref;
}

function Modal({ label, onClose, children, className = "" }) {
  const ref = useRef(null);
  const close = useLatest(onClose);
  useEffect(() => {
    const prev = document.activeElement;
    const first = ref.current?.querySelector("input, button, [tabindex]");
    first?.focus();
    const onKey = (e) => {
      if (e.key === "Escape") { e.stopPropagation(); close.current(); }
      if (e.key === "Tab") { // keep focus inside the dialog
        const items = [...ref.current.querySelectorAll("input, button, a[href], [tabindex]:not([tabindex='-1'])")];
        if (!items.length) return;
        const [a, z] = [items[0], items[items.length - 1]];
        if (e.shiftKey && document.activeElement === a) { e.preventDefault(); z.focus(); }
        else if (!e.shiftKey && document.activeElement === z) { e.preventDefault(); a.focus(); }
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => { document.removeEventListener("keydown", onKey, true); prev?.focus?.(); };
  }, [close]);
  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && close.current()}>
      <div className={`modal ${className}`} role="dialog" aria-modal="true" aria-label={label} ref={ref}>{children}</div>
    </div>
  );
}

/* ------------------------------------------------------------ toasts */
const TOAST_ICON = { ok: "✓", info: "i", warning: "!", critical: "!", ml: "ML" };
export function Toasts() {
  const list = useToasts();
  return (
    <div className="toasts" role="region" aria-label="Notifications" aria-live="polite">
      {list.map((t) => (
        <div key={t.id} className={`toast toast-${t.kind}`}>
          <span className="toast-icon" aria-hidden="true">{TOAST_ICON[t.kind] ?? "i"}</span>
          <div className="toast-body">
            <b>{t.title}</b>
            {t.body && <div>{t.body}</div>}
            {t.action && (
              <button className="toast-action" onClick={() => { t.action.run(); dismissToast(t.id); }}>{t.action.label}</button>
            )}
          </div>
          <button className="toast-close" onClick={() => dismissToast(t.id)} aria-label="Dismiss">✕</button>
        </div>
      ))}
    </div>
  );
}

/* ------------------------------------------------------ confirmation */
export function ConfirmHost() {
  const [req, close] = useConfirmHost();
  if (!req) return null;
  return (
    <Modal label={req.title} onClose={() => close(false)} className="confirm">
      <h2>{req.title}</h2>
      {req.body && <p className="muted">{req.body}</p>}
      <div className="btn-row end">
        <button onClick={() => close(false)}>Cancel</button>
        <button className={req.danger ? "danger solid" : "primary"} onClick={() => close(true)}>{req.confirm ?? "Confirm"}</button>
      </div>
    </Modal>
  );
}

/* ---------------------------------------------------- quick search */
const TYPE_WORD = { classroom: "Classroom", lab: "Lab", library: "Library", corridor: "Corridor", parking: "Parking",
  water_tank: "Water tank", energy_meter: "Energy meter" };

export function CommandPalette({ campus, assets, alerts, actions, onOpenAsset, onClose }) {
  const [q, setQ] = useState("");
  const [i, setI] = useState(0);
  const listRef = useRef(null);
  const open = new Set(alerts.map((a) => a.asset_id));

  const items = useMemo(() => {
    const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const match = (text) => words.every((w) => text.includes(w));
    const acts = actions.filter((a) => match(`${a.label} ${a.keywords ?? ""}`.toLowerCase()))
      .map((a) => ({ kind: "action", key: `a-${a.label}`, ...a }));
    const found = (campus?.assets || [])
      .filter((a) => match(`${a.id} ${a.name} ${TYPE_WORD[a.type]} ${a.building}`.toLowerCase()))
      .map((a) => ({ kind: "asset", key: a.id, spec: a, st: assets[a.id] }));
    return words.length ? [...found, ...acts].slice(0, 12) : [...acts, ...found.slice(0, 6)];
  }, [q, campus, assets, actions]);

  useEffect(() => { setI(0); }, [q]);
  // block bodies: newer browsers return a Promise from scrollIntoView, and an effect must not return one
  useEffect(() => { listRef.current?.querySelector(".on")?.scrollIntoView({ block: "nearest" }); }, [i]);

  const choose = (it) => {
    onClose();
    if (it.kind === "asset") onOpenAsset(it.spec.id);
    else it.run();
  };
  const onKey = (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); setI((v) => Math.min(items.length - 1, v + 1)); }
    if (e.key === "ArrowUp") { e.preventDefault(); setI((v) => Math.max(0, v - 1)); }
    if (e.key === "Enter" && items[i]) { e.preventDefault(); choose(items[i]); }
  };

  return (
    <Modal label="Quick search" onClose={onClose} className="palette">
      <div className="palette-input">
        <span aria-hidden="true">⌕</span>
        <input value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={onKey} placeholder="Search rooms, sensors or actions…"
               role="combobox" aria-expanded="true" aria-controls="palette-list" aria-activedescendant={items[i] ? `pi-${items[i].key}` : undefined} />
        <kbd>Esc</kbd>
      </div>
      <ul className="palette-list" id="palette-list" role="listbox" ref={listRef}>
        {items.length === 0 && <li className="muted empty">Nothing matches “{q}”.</li>}
        {items.map((it, k) => (
          <li key={it.key} id={`pi-${it.key}`} role="option" aria-selected={k === i} className={k === i ? "on" : ""}
              onMouseEnter={() => setI(k)} onClick={() => choose(it)}>
            {it.kind === "asset" ? (
              <>
                <span className={`pi-dot ${it.st?.online ? "ok" : ""}`} aria-hidden="true" />
                <b>{it.spec.id}</b> <span>{it.spec.name}</span>
                <span className="muted pi-meta">{TYPE_WORD[it.spec.type]} · {it.st?.status ?? "no data"}{open.has(it.spec.id) ? " · alert" : ""}</span>
              </>
            ) : (
              <>
                <span className="pi-act" aria-hidden="true">→</span><span>{it.label}</span>
                {it.hint && <kbd className="pi-meta">{it.hint}</kbd>}
              </>
            )}
          </li>
        ))}
      </ul>
      <div className="palette-foot muted"><kbd>↑</kbd><kbd>↓</kbd> move · <kbd>Enter</kbd> open · <kbd>Esc</kbd> close</div>
    </Modal>
  );
}

/* -------------------------------------------------------------- help */
export function HelpDialog({ onClose }) {
  return (
    <Modal label="How to use the dashboard" onClose={onClose} className="help">
      <div className="card-head">
        <h2>How to use the dashboard</h2>
        <button className="icon-btn" onClick={onClose} aria-label="Close">✕</button>
      </div>
      <div className="help-grid">
        <section>
          <h3>Live twin</h3>
          <ul>
            <li>Hover a room on the map for its readings, click it for details, history and remote control.</li>
            <li>Switch the map between <b>Occupancy</b>, <b>Energy</b> and <b>Temperature</b>, or open the <b>3D</b> campus.</li>
            <li>Click a summary tile to explore the assets behind it.</li>
            <li>Run a <b>what-if</b> outage, or a live drill, and see the 2-hour <b>load forecast</b>.</li>
          </ul>
          <h3>Explore</h3>
          <ul>
            <li>Filter by building, type, status and time range. The URL keeps your filters, so you can share a view.</li>
            <li>Tick assets to compare them over time. Click a row to open its details.</li>
            <li>The heatmap shows when rooms are used. Alert and command history are below it.</li>
          </ul>
        </section>
        <section>
          <h3>Keyboard</h3>
          <dl className="keys">
            <div><dt><kbd>/</kbd> or <kbd>Ctrl</kbd>+<kbd>K</kbd></dt><dd>Quick search</dd></div>
            <div><dt><kbd>G</kbd> then <kbd>L</kbd></dt><dd>Live twin</dd></div>
            <div><dt><kbd>G</kbd> then <kbd>E</kbd></dt><dd>Explore</dd></div>
            <div><dt><kbd>T</kbd></dt><dd>Switch theme</dd></div>
            <div><dt><kbd>N</kbd></dt><dd>Notifications on/off</dd></div>
            <div><dt><kbd>?</kbd></dt><dd>This help</dd></div>
            <div><dt><kbd>Esc</kbd></dt><dd>Close panel or dialog</dd></div>
          </dl>
          <h3>Alerts</h3>
          <p className="muted">Pop-up notifications show critical alerts and ML findings. Choose <b>All</b> in the bell menu to see every alert, or turn them off.</p>
        </section>
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------ drawer */
export function Drawer({ label, onClose, children }) {
  const close = useLatest(onClose);
  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && !document.querySelector(".backdrop") && close.current();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [close]);
  return (
    <>
      <div className="drawer-scrim" onClick={onClose} />
      <aside className="drawer" role="dialog" aria-label={label}>{children}</aside>
    </>
  );
}

/* --------------------------------------------------------- sparkline */
/** Tiny single-series trend line for a stat tile (no axes: the tile's number is the headline). */
export function Sparkline({ values, width = 96, height = 26 }) {
  const v = values.filter((x) => typeof x === "number");
  if (v.length < 2) return <svg width={width} height={height} aria-hidden="true" />;
  const lo = Math.min(...v), hi = Math.max(...v);
  const span = hi - lo || 1;
  const pts = v.map((x, k) => [(k / (v.length - 1)) * (width - 4) + 2, height - 3 - ((x - lo) / span) * (height - 6)]);
  const d = pts.map(([x, y], k) => `${k ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join("");
  const [lx, ly] = pts[pts.length - 1];
  return (
    <svg width={width} height={height} className="spark" aria-hidden="true">
      <path d={d} fill="none" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={lx} cy={ly} r="2.5" />
    </svg>
  );
}
