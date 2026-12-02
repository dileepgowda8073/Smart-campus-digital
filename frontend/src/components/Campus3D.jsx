/*
 * 3D campus view (three.js). Geometry is generated from config/campus.json map shapes,
 * then live twin state only updates colours, roof labels, cars, water levels and
 * alert beacons - the scene is never rebuilt on data updates.
 *
 * Encoding matches the 2D map exactly (shared mapStyle.js): each roof is an unlit
 * plane carrying the layer colour + label, so lighting never distorts the data colour.
 */
import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { CSS2DObject, CSS2DRenderer } from "three/examples/jsm/renderers/CSS2DRenderer.js";
import { fmt, seqColor } from "../lib";
import { AssetTooltip } from "./CampusMap";
import { OFFLINE, alertsByAsset, layerStyle } from "./mapStyle";

const S = 0.1; // world units per map pixel
const SLAB = 0.3; // building floor slab thickness
const HEIGHT = { classroom: 3, lab: 3.6, library: 4.6, corridor: 0.25, water_tank: 6 };
const ROOF_PX_PER_UNIT = 33;
const CAR_TONES = ["#c3c2b7", "#898781", "#52514e", "#e1e0d9", "#a8a79f"]; // neutral: cars are decoration, not data

function cssVar(value) {
  if (!value?.startsWith("var(")) return value;
  return getComputedStyle(document.documentElement).getPropertyValue(value.slice(4, -1)).trim() || "#888888";
}

function seededOrder(n, seed) {
  const idx = Array.from({ length: n }, (_, i) => i);
  let s = seed;
  for (let i = n - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    const j = s % (i + 1);
    [idx[i], idx[j]] = [idx[j], idx[i]];
  }
  return idx;
}

function makeLabel(className) {
  const el = document.createElement("div");
  el.className = className;
  const obj = new CSS2DObject(el);
  obj.center.set(0.5, 1);
  return { el, obj };
}

function drawRoof(item, style, idText) {
  const fill = style.fill === OFFLINE ? cssVar("var(--surface-2)") : cssVar(style.fill);
  const ink = cssVar(style.ink);
  const key = `${fill}|${ink}|${style.value}|${style.fill === OFFLINE}`;
  if (item.roofKey === key) return;
  item.roofKey = key;
  const { canvas, texture } = item;
  const ctx = canvas.getContext("2d");
  const w = canvas.width, h = canvas.height, base = Math.min(w, h);
  ctx.fillStyle = fill;
  ctx.fillRect(0, 0, w, h);
  if (style.fill === OFFLINE) {
    ctx.strokeStyle = cssVar("var(--baseline)");
    ctx.lineWidth = base * 0.035;
    for (let x = -h; x < w; x += base * 0.11) {
      ctx.beginPath(); ctx.moveTo(x, h); ctx.lineTo(x + h, 0); ctx.stroke();
    }
  }
  ctx.fillStyle = ink;
  ctx.textBaseline = "top";
  ctx.font = `650 ${Math.round(base * 0.14)}px system-ui, -apple-system, "Segoe UI", sans-serif`;
  ctx.fillText(idText, base * 0.08, base * 0.08);
  if (style.value) {
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = `500 ${Math.round(base * 0.19)}px system-ui, -apple-system, "Segoe UI", sans-serif`;
    ctx.fillText(style.value, w / 2, h * 0.58);
    ctx.textAlign = "start";
  }
  texture.needsUpdate = true;
}

function buildScene(el, campus) {
  const renderer = new THREE.WebGLRenderer({ antialias: true }); // throws if WebGL is unavailable
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.domElement.setAttribute("aria-label", "3D model of the campus");
  renderer.domElement.setAttribute("role", "img");
  el.appendChild(renderer.domElement);

  const labels = new CSS2DRenderer();
  labels.domElement.className = "labels3d";
  el.appendChild(labels.domElement);

  const { width: MW, height: MH } = campus.map;
  const wx = (mx) => (mx - MW / 2) * S;
  const wz = (my) => (my - MH / 2) * S;
  const center = (s) => [wx(s.x) + (s.w * S) / 2, wz(s.y) + (s.h * S) / 2];

  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0xffffff, 150, 280);
  const camera = new THREE.PerspectiveCamera(38, 1.6, 0.5, 600);

  const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(0, 0, 4);
  controls.enableDamping = !reduceMotion;
  controls.maxPolarAngle = Math.PI * 0.47;
  controls.minDistance = 20;
  controls.maxDistance = 240;

  // Frame the whole campus for the current aspect ratio (52° elevation, looking north)
  const halfW = MW * S * 0.5 + 3, halfD = MH * S * 0.5 + 3;
  const fit = () => {
    const vHalf = THREE.MathUtils.degToRad(camera.fov / 2);
    const hHalf = Math.atan(Math.tan(vHalf) * camera.aspect);
    const dist = Math.max(halfW / Math.tan(hHalf), (halfD * 0.85) / Math.tan(vHalf)) * 1.04;
    const elev = THREE.MathUtils.degToRad(52);
    controls.target.set(0, 0, 1.5);
    camera.position.set(0, Math.sin(elev) * dist, 1.5 + Math.cos(elev) * dist);
    controls.update();
  };
  let interacted = false;
  controls.addEventListener("start", () => { interacted = true; });

  scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8a80, 1.9));
  const sun = new THREE.DirectionalLight(0xffffff, 2.4);
  sun.position.set(-45, 80, 35);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  Object.assign(sun.shadow.camera, { left: -75, right: 75, top: 60, bottom: -60, near: 1, far: 220 });
  sun.shadow.bias = -0.0004;
  scene.add(sun);

  const ground = new THREE.Mesh(new THREE.PlaneGeometry(400, 300), new THREE.MeshStandardMaterial({ roughness: 1 }));
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  scene.add(ground);

  // Put a building's label on its north edge unless another building sits right behind it,
  // in which case hang it below the south edge (keeps labels from covering neighbours' roofs).
  const xOverlap = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w;
  const near = (b, dir) => campus.buildings.some((o) => o !== b && xOverlap(o.shape, b.shape) &&
    (dir === "north" ? b.shape.y - (o.shape.y + o.shape.h) : o.shape.y - (b.shape.y + b.shape.h)) >= 0 &&
    (dir === "north" ? b.shape.y - (o.shape.y + o.shape.h) : o.shape.y - (b.shape.y + b.shape.h)) < 60);
  const tallest = (bid) => Math.max(0.5, ...campus.assets.filter((a) => a.building === bid && a.shape).map((a) => HEIGHT[a.type] ?? 0.5));

  const buildings = {};
  for (const b of campus.buildings) {
    const s = b.shape;
    const [cx, cz] = center(s);
    const slab = new THREE.Mesh(new THREE.BoxGeometry(s.w * S, SLAB, s.h * S), new THREE.MeshStandardMaterial({ roughness: 0.95 }));
    slab.position.set(cx, SLAB / 2, cz);
    slab.receiveShadow = true;
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(slab.geometry), new THREE.LineBasicMaterial());
    slab.add(edges);
    scene.add(slab);
    let label = null;
    if (b.meter) { // parking lots and water tanks carry their own labels
      label = makeLabel("label3d building3d");
      if (near(b, "north") && !near(b, "south")) {
        label.obj.position.set(wx(s.x) + 0.5, 0, wz(s.y + s.h) + 0.4);
        label.obj.center.set(0, 0);
      } else {
        label.obj.position.set(wx(s.x) + 0.5, SLAB + tallest(b.id) + 0.3, wz(s.y) + 0.6);
        label.obj.center.set(0, 1);
      }
      scene.add(label.obj);
    }
    buildings[b.id] = { slab, edges, label, spec: b };
  }

  const items = {};
  const pickables = [];
  for (const a of campus.assets) {
    if (!a.shape) continue;
    const s = a.shape;
    const [cx, cz] = center(s);
    const w = s.w * S, d = s.h * S;
    const group = new THREE.Group();
    group.position.set(cx, SLAB, cz);
    scene.add(group);
    const item = { spec: a, group, lift: 0 };

    if (a.type === "classroom" || a.type === "lab" || a.type === "library" || a.type === "corridor") {
      const h = HEIGHT[a.type];
      const body = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshStandardMaterial({ roughness: 0.8 }));
      body.position.y = h / 2;
      body.castShadow = a.type !== "corridor";
      body.receiveShadow = true;
      body.userData.assetId = a.id;
      group.add(body);
      pickables.push(body);
      const edges = new THREE.LineSegments(new THREE.EdgesGeometry(body.geometry), new THREE.LineBasicMaterial());
      body.add(edges);
      Object.assign(item, { body, edges, height: h });
      if (a.type !== "corridor") {
        const canvas = document.createElement("canvas");
        canvas.width = Math.min(512, Math.round(w * ROOF_PX_PER_UNIT));
        canvas.height = Math.round((canvas.width * d) / w);
        const texture = new THREE.CanvasTexture(canvas);
        texture.colorSpace = THREE.SRGBColorSpace;
        texture.anisotropy = 4;
        const roof = new THREE.Mesh(new THREE.PlaneGeometry(w, d), new THREE.MeshBasicMaterial({ map: texture }));
        roof.rotation.x = -Math.PI / 2;
        roof.position.y = h + 0.01;
        roof.userData.assetId = a.id;
        group.add(roof);
        pickables.push(roof);
        Object.assign(item, { canvas, texture, roof });
      }
    } else if (a.type === "parking") {
      const lot = new THREE.Mesh(new THREE.BoxGeometry(w, 0.08, d), new THREE.MeshStandardMaterial({ roughness: 1 }));
      lot.position.y = 0.04;
      lot.receiveShadow = true;
      lot.userData.assetId = a.id;
      group.add(lot);
      pickables.push(lot);
      const cap = a.capacity;
      const cols = Math.max(1, Math.round(Math.sqrt((cap * w) / d)));
      const rows = Math.ceil(cap / cols);
      const cw = (w - 1) / cols, cd = (d - 1) / rows;
      const pts = [];
      for (let c = 0; c <= cols; c++) {
        const x = -w / 2 + 0.5 + c * cw;
        pts.push(x, 0.1, -d / 2 + 0.5, x, 0.1, d / 2 - 0.5);
      }
      const lineGeo = new THREE.BufferGeometry();
      lineGeo.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
      const lines = new THREE.LineSegments(lineGeo, new THREE.LineBasicMaterial());
      group.add(lines);
      const cars = new THREE.InstancedMesh(new THREE.BoxGeometry(cw * 0.62, 0.8, cd * 0.74), new THREE.MeshStandardMaterial({ roughness: 0.5 }), cap);
      cars.castShadow = true;
      const order = seededOrder(cap, a.id.charCodeAt(1) * 7919);
      const m4 = new THREE.Matrix4();
      const col = new THREE.Color();
      order.forEach((slot, k) => {
        const c = slot % cols, r = Math.floor(slot / cols);
        m4.makeTranslation(-w / 2 + 0.5 + (c + 0.5) * cw, 0.5, -d / 2 + 0.5 + (r + 0.5) * cd);
        cars.setMatrixAt(k, m4);
        cars.setColorAt(k, col.set(CAR_TONES[(slot * 7) % CAR_TONES.length]));
      });
      cars.count = 0;
      group.add(cars);
      const label = makeLabel("label3d");
      label.obj.position.set(0, 2.2, -d / 2 + 1);
      group.add(label.obj);
      Object.assign(item, { lot, lines, cars, label });
    } else if (a.type === "water_tank") {
      const r = (Math.min(w, d) / 2) * 0.78, H = HEIGHT.water_tank;
      const shell = new THREE.Mesh(
        new THREE.CylinderGeometry(r, r, H, 48, 1, true),
        new THREE.MeshStandardMaterial({ transparent: true, opacity: 0.22, side: THREE.DoubleSide, depthWrite: false, roughness: 0.2 }),
      );
      shell.position.y = H / 2;
      shell.userData.assetId = a.id;
      const rim = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.CylinderGeometry(r, r, H, 48, 1, true), 30), new THREE.LineBasicMaterial());
      rim.position.y = H / 2;
      const water = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.93, r * 0.93, 1, 48), new THREE.MeshStandardMaterial({ roughness: 0.25 }));
      water.castShadow = true;
      group.add(water, shell, rim);
      pickables.push(shell);
      const label = makeLabel("label3d");
      label.obj.position.set(0, H + 0.8, 0);
      group.add(label.obj);
      Object.assign(item, { shell, rim, water, label, height: H });
    }

    const beacon = makeLabel("beacon3d");
    beacon.el.textContent = "!";
    // sits on the camera-facing (south-east) corner of the asset's own roof, so it never drifts onto neighbours' labels
    beacon.obj.position.set(w / 2 - 0.9, (item.height ?? 0.3) + 0.05, d / 2 - 0.9);
    beacon.obj.center.set(0.5, 0.5);
    beacon.obj.visible = false;
    group.add(beacon.obj);
    item.beacon = beacon;
    items[a.id] = item;
  }

  const autoFit = () => { if (!interacted) fit(); };
  const resetView = () => { interacted = false; fit(); };
  return { renderer, labels, scene, camera, controls, ground, sun, buildings, items, pickables, reduceMotion, autoFit, resetView };
}

export default function Campus3D({ campus, assets, alerts, selected, onSelect, layer, dark, onUnsupported }) {
  const mountRef = useRef(null);
  const ctxRef = useRef(null);
  const [hover, setHover] = useState(null); // { id, x, y, w }
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;

  // ------------------------------------------------------------ build once per campus model
  useEffect(() => {
    const el = mountRef.current;
    let ctx;
    try {
      ctx = buildScene(el, campus);
    } catch (e) {
      console.warn("3D view unavailable:", e);
      onUnsupported?.();
      return undefined;
    }
    ctxRef.current = ctx;
    const { renderer, labels, scene, camera, controls, items, pickables } = ctx;

    const resize = () => {
      const w = Math.max(200, el.clientWidth);
      const h = Math.round(Math.max(300, Math.min(680, w * (w < 640 ? 0.78 : 0.62))));
      renderer.setSize(w, h, false); // CSS sizes the canvas, so it never forces the card wider
      renderer.domElement.style.height = `${h}px`;
      el.classList.toggle("compact", w < 640);
      labels.setSize(w, h);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      ctx.autoFit();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(el);
    resize();

    // picking
    const ray = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    let hovered = null;
    let down = null;
    const pick = (e) => {
      const r = renderer.domElement.getBoundingClientRect();
      ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
      ray.setFromCamera(ndc, camera);
      const hit = ray.intersectObjects(pickables, false)[0];
      return { id: hit?.object.userData.assetId ?? null, x: e.clientX - r.left, y: e.clientY - r.top, w: r.width };
    };
    const setEmissive = (id, on) => {
      const it = id && items[id];
      const mat = it?.body?.material ?? it?.lot?.material ?? it?.shell?.material;
      mat?.emissive?.set(on ? 0x1d1d1d : 0x000000);
    };
    const onMove = (e) => {
      if (e.buttons) return; // dragging the camera
      const p = pick(e);
      if (p.id !== hovered) { setEmissive(hovered, false); setEmissive(p.id, true); hovered = p.id; }
      renderer.domElement.style.cursor = p.id ? "pointer" : "grab";
      setHover(p.id ? p : null);
    };
    const onLeave = () => { setEmissive(hovered, false); hovered = null; setHover(null); };
    const onDown = (e) => { down = { x: e.clientX, y: e.clientY }; setHover(null); };
    const onUp = (e) => {
      if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5) return;
      const p = pick(e);
      if (p.id) onSelectRef.current(p.id);
    };
    const canvas = renderer.domElement;
    canvas.addEventListener("pointermove", onMove);
    canvas.addEventListener("pointerleave", onLeave);
    canvas.addEventListener("pointerdown", onDown);
    canvas.addEventListener("pointerup", onUp);

    let raf = 0;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      controls.update();
      for (const it of Object.values(items)) {
        const target = it.lift;
        const y = it.group.position.y;
        if (Math.abs(target + SLAB - y) > 0.001) it.group.position.y = ctx.reduceMotion ? target + SLAB : y + (target + SLAB - y) * 0.15;
      }
      renderer.render(scene, camera);
      labels.render(scene, camera);
    };
    tick();

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      controls.dispose();
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerleave", onLeave);
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointerup", onUp);
      scene.traverse((o) => {
        o.geometry?.dispose();
        const mats = Array.isArray(o.material) ? o.material : o.material ? [o.material] : [];
        mats.forEach((m) => { m.map?.dispose(); m.dispose(); });
      });
      renderer.dispose();
      el.replaceChildren();
      ctxRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [campus]);

  // ------------------------------------------------------------ sync live twin state into the scene
  useEffect(() => {
    const ctx = ctxRef.current;
    if (!ctx) return;
    const page = cssVar("var(--page)"), surface1 = cssVar("var(--surface-1)"), surface2 = cssVar("var(--surface-2)");
    const grid = cssVar("var(--grid)"), baseline = cssVar("var(--baseline)"), muted = cssVar("var(--text-muted)");
    const critical = cssVar("var(--critical)"), accent = cssVar("var(--accent)");

    ctx.scene.background = new THREE.Color(surface1);
    ctx.scene.fog.color.set(surface1);
    ctx.ground.material.color.set(page);

    for (const b of Object.values(ctx.buildings)) {
      const meter = assets[b.spec.meter];
      const downGrid = meter?.metrics?.grid === "down";
      b.slab.material.color.set(grid);
      b.edges.material.color.set(downGrid ? critical : baseline);
      if (!b.label) continue;
      b.label.el.classList.toggle("down", downGrid);
      b.label.el.textContent = downGrid
        ? `${b.spec.name} · ⚡ grid down`
        : meter?.online ? `${b.spec.name} · ${fmt.kw(meter.metrics.power_kw)}` : b.spec.name;
    }

    const sevBy = alertsByAsset(alerts);
    for (const it of Object.values(ctx.items)) {
      const { spec } = it;
      const st = assets[spec.id];
      const m = st?.metrics || {};
      const style = layerStyle(layer, spec, st, dark);
      const isSel = selected === spec.id;
      it.lift = isSel ? 0.9 : 0;

      if (it.body) {
        const fill = style.fill === OFFLINE ? surface2 : cssVar(style.fill);
        it.body.material.color.set(fill);
        it.body.material.transparent = style.fill === OFFLINE;
        it.body.material.opacity = style.fill === OFFLINE ? 0.55 : 1;
        it.edges.material.color.set(isSel ? accent : sevBy[spec.id] === "critical" ? critical : baseline);
        if (it.roof) drawRoof(it, style, spec.id);
      } else if (it.cars) {
        it.lot.material.color.set(baseline);
        it.lines.material.color.set(surface1);
        it.cars.count = st?.online ? Math.min(spec.capacity, m.occupied_slots ?? 0) : 0;
        it.label.el.textContent = st?.online ? `${spec.name} · ${m.free_slots} free` : `${spec.name} · offline`;
        it.label.el.classList.toggle("selected", isSel);
      } else if (it.water) {
        const lvl = st?.online ? Math.max(0, Math.min(100, m.level_pct ?? 0)) / 100 : 0;
        const H = it.height;
        it.water.scale.y = Math.max(0.01, lvl * H);
        it.water.position.y = (lvl * H) / 2;
        it.water.visible = lvl > 0;
        it.water.material.color.set(seqColor(0.6, dark).fill);
        it.shell.material.color.set(isSel ? accent : muted);
        it.rim.material.color.set(isSel ? accent : baseline);
        it.label.el.textContent = `${spec.name.replace("Water ", "")} · ${st?.online ? fmt.pct(m.level_pct) : "offline"}`;
        it.label.el.classList.toggle("selected", isSel);
      }

      const sev = sevBy[spec.id];
      it.beacon.obj.visible = Boolean(sev);
      it.beacon.el.className = `beacon3d sev-${sev ?? "none"}`;
      it.beacon.el.title = sev ? `${sev} alert` : "";
    }
  }, [assets, alerts, layer, selected, dark]);

  const tipSpec = hover && campus.assets.find((a) => a.id === hover.id);
  return (
    <div className="scene3d-wrap" onMouseLeave={() => setHover(null)}>
      <div ref={mountRef} className="scene3d" />
      <button className="reset3d" onClick={() => ctxRef.current?.resetView()}>Reset view</button>
      {tipSpec && <AssetTooltip tip={{ ...hover, spec: tipSpec, st: assets[hover.id] }} />}
    </div>
  );
}
