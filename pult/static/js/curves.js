// Pult: křivky rychlosti a zoomu jako v After Effects. Revizor nad hotovým renderem nakreslí
// speed rampu (Time Remap) a zoom: klíče, dvě táhla u každého klíče (rychlost a vliv), Easy Ease (F9),
// galerie tvarů s vlastními oblíbenými, graf rychlosti i graf hodnot. Video se nepřehrává: pohyb ukazuje
// tečka ve smyčce a rámeček zoomu. Do revize jdou klíče i tabulka po snímcích, agent podle nich přerenderuje.
//
// Model klíče je stejný jako v AE: x = čas výstupu (s), y = hodnota (u rychlosti čas ve zdroji, u zoomu %),
// si/so = rychlost změny hodnoty dovnitř/ven (za sekundu), ii/io = vliv dovnitř/ven (0 až 1 délky úseku).
// Vliv ven z klíče a vliv dovnitř do dalšího klíče dají dohromady nejvýš 100 %: táhla se nikdy nepřekříží.
import { $, S, esc, toast, fmtTC, on, api } from "./core.js";
import { vid, item, isVideo, fps, wrap } from "./player.js";
import { op } from "./notes.js";

const panel = $("#curves"), cv = $("#curvesCv"), dotCv = $("#curvesDot"), btn = $("#curvesBtn"), bar = $("#curvesBar"), info = $("#curvesInfo");
const gal = $("#curvesGallery");
const zc = document.createElement("div"), zf = document.createElement("div");
zc.className = "zoom-center"; zc.hidden = true; zc.title = "Střed zoomu (táhni)";
zf.className = "zoom-frame"; zf.hidden = true;
wrap.append(zf, zc);

let tab = "speed", view = "speed";
let R = null, key = null;            // křivky aktuální položky, "dávka:n"
let sel = null, drag = null, hits = [];
let outT = 0, playing = false, raf = 0, lastTs = 0, saveTimer = 0, yLock = null;
let undo = [], redo = [];
let shapes = [];                     // oblíbené tvary (ze serveru)

// ---------- matematika ----------
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const bz = (a, b, c, d, u) => { const v = 1 - u; return v * v * v * a + 3 * v * v * u * b + 3 * v * u * u * c + u * u * u * d; };
const MAXI = 0.997;   // součet vlivů v jednom úseku
// Táhla v Pultu se nepřekříží (součet vlivů ≤ 100 %), ale čím víc se k sobě blíží, tím ostřejší je špička,
// až jako v AE při vlivu 100 % / 100 %: když se táhla potkají, rychlost uprostřed vystřelí skoro do nekonečna.
// Účinný vliv = vliv z táhla × g, kde g roste se součtem vlivů (s^8) až k mezi, kdy se křivka ještě nezlomí.
function boost(io, ii) {
  const s = io + ii;
  if (s <= 0) return 1;
  const k1 = 1 / Math.max(1e-6, 1 - Math.sqrt((io / s) * (ii / s)));
  return 1 + (k1 - 1) * Math.pow(Math.min(1, s), 8);
}
function seg(c, i) {
  const a = c.keys[i], b = c.keys[i + 1], L = b.x - a.x, g = boost(a.io, b.ii), o = a.io * g, n = b.ii * g;
  return [a.x, a.y, a.x + o * L, a.y + a.so * o * L, b.x - n * L, b.y - b.si * n * L, b.x, b.y];
}
function valueAt(c, x) {
  const k = c.keys;
  if (k.length === 1 || x <= k[0].x) return k[0].y;
  if (x >= k[k.length - 1].x) return k[k.length - 1].y;
  let i = 0;
  while (i < k.length - 2 && x > k[i + 1].x) i++;
  const s = seg(c, i);
  let lo = 0, hi = 1;
  for (let j = 0; j < 40; j++) { const m = (lo + hi) / 2; if (bz(s[0], s[2], s[4], s[6], m) < x) lo = m; else hi = m; }
  return bz(s[1], s[3], s[5], s[7], (lo + hi) / 2);
}
function slopeAt(c, x) {
  const k = c.keys, h = 1 / 480;
  if (k.length === 1) return 0;
  const a = clamp(x - h, k[0].x, k[k.length - 1].x), b = clamp(x + h, k[0].x, k[k.length - 1].x);
  return b > a ? (valueAt(c, b) - valueAt(c, a)) / (b - a) : 0;
}
// táhla v jednom úseku se nesmí překřížit (jako v AE): vliv ven + vliv dovnitř ≤ 100 %
function normalize(c) {
  const k = c.keys;
  for (const q of k) { q.ii = clamp(q.ii, 0.01, MAXI); q.io = clamp(q.io, 0.01, MAXI); }
  for (let i = 0; i < k.length - 1; i++) {
    const s = k[i].io + k[i + 1].ii;
    if (s > MAXI) { k[i].io *= MAXI / s; k[i + 1].ii *= MAXI / s; }
  }
}
const K = (x, y, s = 0, infl = 1 / 3) => ({ x, y, si: s, so: s, ii: infl, io: infl });
const srcDur = () => { const it = item(); return Math.max(0.1, (it && it.duration) || vid.duration || 1); };
const outDur = () => R.speed.keys[R.speed.keys.length - 1].x;
function fresh() {
  const D = srcDur();
  return { speed: { keys: [K(0, 0, 1, 1 / 6), K(D, D, 1, 1 / 6)] }, zoom: { keys: [K(0, 100)] }, cx: 0.5, cy: 0.5 };
}
const isDefault = () => {
  const k = R.speed.keys, D = srcDur();
  return k.length === 2 && Math.abs(k[1].x - D) < 1e-3 && Math.abs(k[1].y - D) < 1e-3 && k[0].y === 0 &&
    [k[0].so, k[1].si].every((s) => Math.abs(s - 1) < 1e-3) && R.zoom.keys.every((z) => Math.abs(z.y - 100) < 1e-3);
};
const curve = () => (tab === "speed" ? R.speed : R.zoom);
const segLen = (c, i, dir) => { const k = c.keys, j = i + dir; return j >= 0 && j < k.length ? Math.abs(k[j].x - k[i].x) : 0; };
const avgOf = (c, i) => { const a = c.keys[i], b = c.keys[i + 1]; return (b.y - a.y) / (b.x - a.x || 1); };
const segOf = (c, t) => { const k = c.keys; let i = 0; while (i < k.length - 2 && t > k[i + 1].x) i++; return k.length > 1 ? i : -1; };

// ---------- galerie tvarů ----------
// tvar úseku: o = [vliv ven, rychlost ven / průměrná rychlost úseku], i = totéž dovnitř do dalšího klíče
const BUILTIN = [
  { id: "lin", name: "Lineárně", o: [1 / 6, 1], i: [1 / 6, 1] },
  { id: "ease", name: "Easy Ease", o: [1 / 3, 0], i: [1 / 3, 0] },
  { id: "in", name: "Pozvolný rozjezd", o: [1 / 3, 0], i: [1 / 6, 1] },
  { id: "out", name: "Pozvolné dobrzdění", o: [1 / 6, 1], i: [1 / 3, 0] },
  { id: "strong", name: "Silný ease", o: [0.45, 0], i: [0.45, 0] },
  { id: "spike", name: "Ostrá špička", o: [0.497, 0], i: [0.497, 0] },
  { id: "expoin", name: "Prudký nájezd", o: [0.8, 0], i: [0.15, 2.4] },
  { id: "expoout", name: "Prudký rozjezd", o: [0.15, 2.4], i: [0.8, 0] },
  { id: "whip", name: "Šlehnutí", o: [0.9, 0], i: [0.09, 0] },
];
const allShapes = () => BUILTIN.concat(shapes);
function shapePath(sh, w, h, pad = 3) {
  const X = (u) => pad + u * (w - 2 * pad), Y = (v) => h - pad - v * (h - 2 * pad);
  const g = boost(sh.o[0], sh.i[0]), o = sh.o[0] * g, n = sh.i[0] * g;
  const p1 = [o, o * sh.o[1]], p2 = [1 - n, 1 - n * sh.i[1]];
  return `M${X(0)},${Y(0)} C${X(p1[0])},${Y(p1[1])} ${X(p2[0])},${Y(p2[1])} ${X(1)},${Y(1)}`;
}
// na které úseky tvar použít: vybraný úsek, úseky kolem vybraného klíče, jinak všechny
function targets() {
  const c = curve(), n = c.keys.length - 1;
  if (n < 1) return [];
  if (sel && sel.seg) return [sel.i];
  if (sel) return [sel.i - 1, sel.i].filter((i) => i >= 0 && i < n);
  return [...Array(n).keys()];
}
function applyShape(sh) {
  const c = curve(), ts = targets();
  if (!ts.length) return toast(tab === "zoom" ? "Nejdřív přidej klíče zoomu (dvojklik do grafu)." : "Není na co tvar použít.", { ms: 2000 });
  snap();
  for (const i of ts) {
    const a = c.keys[i], b = c.keys[i + 1], avg = avgOf(c, i);
    a.io = sh.o[0]; a.so = sh.o[1] * avg; b.ii = sh.i[0]; b.si = sh.i[1] * avg;
  }
  normalize(c);
  toast(`${sh.name}: ${ts.length === 1 ? "1 úsek" : ts.length + " úseky"}`, { ms: 1100 });
  changed();
}
function shapeOfSelection() {
  const c = curve(), ts = targets();
  if (!ts.length) return null;
  const i = ts[0], a = c.keys[i], b = c.keys[i + 1], avg = avgOf(c, i);
  const f = (s) => (Math.abs(avg) > 1e-6 ? +(s / avg).toFixed(3) : 0);
  return { o: [+a.io.toFixed(3), f(a.so)], i: [+b.ii.toFixed(3), f(b.si)] };
}
async function loadShapes() { try { shapes = (await api("GET", "/api/curve-shapes")).shapes || []; } catch { shapes = []; } }
async function saveShapes() { try { shapes = (await api("POST", "/api/curve-shapes", { shapes })).shapes || shapes; } catch (e) { toast("Tvar se nepodařilo uložit: " + e.message, { error: true }); } }
function renderGallery() {
  if (gal.hidden) return;
  const tile = (sh, n, mine) => `<button class="cg-tile" data-id="${esc(sh.id)}" title="${esc(sh.name)}${n <= 9 ? " (" + n + ")" : ""}">
      <svg viewBox="0 0 64 40"><path d="${shapePath(sh, 64, 40)}"/></svg><span>${n <= 9 ? `<i>${n}</i>` : ""}${esc(sh.name)}</span>
      ${mine ? `<b class="cg-del" data-del="${esc(sh.id)}" title="Smazat z oblíbených">×</b>` : ""}</button>`;
  const cur = shapeOfSelection();
  gal.innerHTML = `<div class="cg-head"><b>Galerie tvarů</b><span class="dim">${sel && sel.seg ? "použije se na vybraný úsek" : sel ? "použije se na úseky kolem klíče" : "použije se na všechny úseky"}</span></div>
    <div class="cg-grid">${BUILTIN.map((s, i) => tile(s, i + 1)).join("")}</div>
    <div class="cg-head"><b>Moje oblíbené</b></div>
    <div class="cg-grid">${shapes.length ? shapes.map((s, i) => tile(s, BUILTIN.length + i + 1, true)).join("") : `<span class="dim cg-empty">Zatím nic. Vytvaruj úsek a ulož ho tady dole.</span>`}</div>
    <form class="cg-save"><input id="cgName" placeholder="${cur ? "Název tvaru z výběru" : "Vyber úsek nebo klíč"}" maxlength="40" ${cur ? "" : "disabled"}><button class="btn sm" ${cur ? "" : "disabled"}>Uložit do oblíbených</button></form>`;
  const r = $("#curvesGalBtn").getBoundingClientRect();
  gal.style.left = clamp(r.left, 8, innerWidth - gal.offsetWidth - 8) + "px";
  gal.style.top = Math.max(8, r.top - gal.offsetHeight - 6) + "px";
}
function toggleGallery(force, focusSave) {
  gal.hidden = force == null ? !gal.hidden : !force;
  if (!gal.hidden) { loadShapes().then(() => { renderGallery(); if (focusSave) { const i = $("#cgName"); if (i && !i.disabled) i.focus(); } }); renderGallery(); }
}
gal.addEventListener("click", (e) => {
  const d = e.target.closest("[data-del]");
  if (d) { e.stopPropagation(); shapes = shapes.filter((s) => s.id !== d.dataset.del); saveShapes().then(renderGallery); renderGallery(); return; }
  const t = e.target.closest(".cg-tile");
  if (t) { const sh = allShapes().find((s) => s.id === t.dataset.id); if (sh) applyShape(sh); renderGallery(); }
});
gal.addEventListener("submit", (e) => {
  e.preventDefault();
  const cur = shapeOfSelection(), name = ($("#cgName").value || "").trim();
  if (!cur) return;
  shapes.push({ id: "u" + Date.now().toString(36), name: name || `Můj tvar ${shapes.length + 1}`, ...cur });
  saveShapes().then(renderGallery);
  toast("Uloženo do oblíbených", { ms: 1200 });
});
document.addEventListener("pointerdown", (e) => { if (!gal.hidden && !gal.contains(e.target) && !e.target.closest("#curvesGalBtn")) gal.hidden = true; });

// ---------- zpět / znovu ----------
function snap() { undo.push(JSON.stringify(R)); if (undo.length > 150) undo.shift(); redo = []; }
function undoRedo(back) {
  const from = back ? undo : redo, to = back ? redo : undo;
  if (!from.length) return;
  to.push(JSON.stringify(R)); R = JSON.parse(from.pop());
  if (sel && !curve().keys[sel.i]) sel = null;
  changed();
}

// ---------- kreslení ----------
const P = { l: 52, r: 16, t: 14, b: 24 };
let geo = null;
function axes() {
  const W = cv.clientWidth, H = cv.clientHeight, D = srcDur(), c = curve();
  const xr = Math.max(outDur(), D) * 1.03;
  let y0, y1, unit;
  if (tab === "speed" && view === "speed") {
    let mx = 1;
    for (let i = 0; i <= 200; i++) mx = Math.max(mx, slopeAt(c, (i / 200) * outDur()));
    for (const k of c.keys) mx = Math.max(mx, k.si, k.so);
    y0 = 0; y1 = Math.max(2, Math.ceil(Math.min(mx, 30) * 1.15 * 2) / 2); unit = "%";
  } else if (tab === "speed") { y0 = 0; y1 = Math.max(D, ...c.keys.map((k) => k.y)) * 1.04; unit = "s"; }
  else {
    let lo = 100, hi = 100;
    for (let i = 0; i <= 100; i++) { const v = valueAt(c, (i / 100) * outDur()); lo = Math.min(lo, v); hi = Math.max(hi, v); }
    y0 = Math.min(80, lo - 10); y1 = Math.max(150, hi + 20); unit = "%";
  }
  if (drag && yLock) [y0, y1] = yLock;   // při tažení se měřítko nehýbe
  return { W, H, xr, y0, y1, unit,
    X: (x) => P.l + (x / xr) * (W - P.l - P.r), Y: (y) => P.t + (1 - (y - y0) / (y1 - y0)) * (H - P.t - P.b),
    ix: (px) => ((px - P.l) / (W - P.l - P.r)) * xr, iy: (py) => y0 + (1 - (py - P.t) / (H - P.t - P.b)) * (y1 - y0) };
}
const spView = () => tab === "speed" && view === "speed";
function points(g) {
  const c = curve(), k = c.keys, out = [], sp = spView();
  k.forEach((q, i) => {
    const Lp = segLen(c, i, -1), Ln = segLen(c, i, 1);
    if (sp) {
      out.push({ t: "key", i, x: g.X(q.x), y: g.Y(i < k.length - 1 ? q.so : q.si) });
      if (i > 0) out.push({ t: "in", i, x: g.X(q.x - q.ii * Lp), y: g.Y(q.si), ax: g.X(q.x), ay: g.Y(q.si) });
      if (i < k.length - 1) out.push({ t: "out", i, x: g.X(q.x + q.io * Ln), y: g.Y(q.so), ax: g.X(q.x), ay: g.Y(q.so) });
    } else {
      out.push({ t: "key", i, x: g.X(q.x), y: g.Y(q.y) });
      if (i > 0) out.push({ t: "in", i, x: g.X(q.x - q.ii * Lp), y: g.Y(q.y - q.si * q.ii * Lp), ax: g.X(q.x), ay: g.Y(q.y) });
      if (i < k.length - 1) out.push({ t: "out", i, x: g.X(q.x + q.io * Ln), y: g.Y(q.y + q.so * q.io * Ln), ax: g.X(q.x), ay: g.Y(q.y) });
    }
  });
  return out;
}
const curveY = (g, t) => g.Y(spView() ? slopeAt(curve(), t) : valueAt(curve(), t));
function draw() {
  if (panel.hidden || !R) return;
  const dpr = devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  const x = cv.getContext("2d");
  x.setTransform(dpr, 0, 0, dpr, 0, 0);
  x.clearRect(0, 0, W, H);
  const g = geo = axes(), c = curve(), sp = spView();
  x.font = "11px -apple-system, system-ui, sans-serif"; x.textBaseline = "middle";
  x.strokeStyle = "#232323"; x.fillStyle = "#6e6e6c"; x.lineWidth = 1;
  const yStep = niceStep((g.y1 - g.y0) / 4, sp);
  for (let v = Math.ceil(g.y0 / yStep) * yStep; v <= g.y1 + 1e-9; v += yStep) {
    const py = Math.round(g.Y(v)) + 0.5;
    x.beginPath(); x.moveTo(P.l, py); x.lineTo(W - P.r, py); x.stroke();
    x.textAlign = "right";
    x.fillText(sp ? Math.round(v * 100) + " %" : g.unit === "s" ? v.toFixed(1).replace(".", ",") + " s" : Math.round(v) + " %", P.l - 6, py);
  }
  const xStep = niceStep(g.xr / 8, false);
  x.textAlign = "center";
  for (let t = 0; t <= g.xr + 1e-9; t += xStep) {
    const px = Math.round(g.X(t)) + 0.5;
    x.beginPath(); x.moveTo(px, P.t); x.lineTo(px, H - P.b); x.stroke();
    x.fillText(t.toFixed(xStep < 1 ? 1 : 0).replace(".", ",") + " s", px, H - P.b / 2);
  }
  x.setLineDash([4, 4]); x.strokeStyle = "#3a3a3a";
  x.beginPath();
  if (sp) { x.moveTo(P.l, g.Y(1)); x.lineTo(W - P.r, g.Y(1)); }
  else if (tab === "speed") { x.moveTo(g.X(0), g.Y(0)); x.lineTo(g.X(srcDur()), g.Y(srcDur())); }
  else { x.moveTo(P.l, g.Y(100)); x.lineTo(W - P.r, g.Y(100)); }
  x.stroke(); x.setLineDash([]);
  const ex = g.X(outDur());
  x.fillStyle = "rgba(255,255,255,.03)"; x.fillRect(ex, P.t, W - P.r - ex, H - P.t - P.b);
  // vybraný úsek podbarvit
  if (sel && sel.seg && c.keys[sel.i + 1]) {
    x.fillStyle = "rgba(255,255,255,.06)";
    x.fillRect(g.X(c.keys[sel.i].x), P.t, g.X(c.keys[sel.i + 1].x) - g.X(c.keys[sel.i].x), H - P.t - P.b);
  }
  // křivka
  x.strokeStyle = "#f2f2f1"; x.lineWidth = 2; x.beginPath();
  const N = Math.max(60, Math.round(W - P.l - P.r));
  for (let i = 0; i <= N; i++) {
    const t = (i / N) * outDur(), py = curveY(g, t);
    i ? x.lineTo(g.X(t), py) : x.moveTo(g.X(t), py);
  }
  if (tab === "zoom") x.lineTo(g.X(g.xr), g.Y(valueAt(c, outDur())));
  x.stroke();
  hits = points(g);
  const showH = (i) => !sel || sel.seg ? true : Math.abs(sel.i - i) <= 1;
  for (const h of hits) if (h.t !== "key" && showH(h.i)) {
    x.strokeStyle = "#8c8c8a"; x.lineWidth = 1; x.beginPath(); x.moveTo(h.ax, h.ay); x.lineTo(h.x, h.y); x.stroke();
    x.fillStyle = "#f2f2f1"; x.beginPath(); x.arc(h.x, h.y, 4, 0, 7); x.fill();
  }
  for (const h of hits) if (h.t === "key") {
    const on = sel && !sel.seg && sel.i === h.i;
    x.save(); x.translate(h.x, h.y); x.rotate(Math.PI / 4);
    x.fillStyle = on ? "#f2f2f1" : "#121212"; x.strokeStyle = "#f2f2f1"; x.lineWidth = 1.5;
    x.fillRect(-4.5, -4.5, 9, 9); x.strokeRect(-4.5, -4.5, 9, 9); x.restore();
  }
  const px = Math.round(g.X(outT)) + 0.5;
  x.strokeStyle = "#f2f2f1"; x.lineWidth = 1; x.beginPath(); x.moveTo(px, P.t - 6); x.lineTo(px, H - P.b); x.stroke();
  drawDot();
  readout();
  overlay();
}
function niceStep(raw, pct) {
  const steps = pct ? [0.25, 0.5, 1, 2, 5] : [0.1, 0.2, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60];
  if (!pct && raw > 60) return Math.ceil(raw / 60) * 60;
  return steps.find((s) => s >= raw) || steps[steps.length - 1];
}
// tečka ve smyčce: bílá jede podle křivky, šedá rovnoměrně (pro srovnání); vlevo rámeček zoomu
function drawDot() {
  const dpr = devicePixelRatio || 1, W = dotCv.clientWidth, H = dotCv.clientHeight;
  if (dotCv.width !== Math.round(W * dpr) || dotCv.height !== Math.round(H * dpr)) { dotCv.width = Math.round(W * dpr); dotCv.height = Math.round(H * dpr); }
  const x = dotCv.getContext("2d");
  x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, W, H);
  const it = item(), ar = it && it.width && it.height ? it.width / it.height : 9 / 16;
  const fh = H - 8, fw = Math.max(12, fh * ar), fx = P.l - 10 - fw, fy = 4;
  x.strokeStyle = "#6e6e6c"; x.lineWidth = 1; x.strokeRect(fx + 0.5, fy + 0.5, fw, fh);
  const z = Math.max(0.05, valueAt(R.zoom, outT) / 100), cw = fw / z, ch = fh / z;
  x.strokeStyle = "#f2f2f1"; x.lineWidth = 1.5;
  x.strokeRect(fx + R.cx * (fw - cw), fy + R.cy * (fh - ch), cw, ch);
  const l = P.l, r = W - P.r, cy = H / 2;
  x.strokeStyle = "#2f2f2f"; x.lineWidth = 2; x.beginPath(); x.moveTo(l, cy); x.lineTo(r, cy); x.stroke();
  const ghost = outDur() ? outT / outDur() : 0, real = valueAt(R.speed, outT) / srcDur();
  x.fillStyle = "#4a4a48"; x.beginPath(); x.arc(l + ghost * (r - l), cy, 5, 0, 7); x.fill();
  x.fillStyle = "#f2f2f1"; x.beginPath(); x.arc(l + clamp(real, 0, 1) * (r - l), cy, 7, 0, 7); x.fill();
}
const pct = (v) => Math.round(v * 100) + " %";
const tcs = (t) => t.toFixed(2).replace(".", ",") + " s";
function readout() {
  const c = curve(), f = fps();
  const now = `${fmtTC(outT, f)} · zdroj ${fmtTC(valueAt(R.speed, outT), f)} · rychlost ${pct(slopeAt(R.speed, outT))} · zoom ${Math.round(valueAt(R.zoom, outT))} %`;
  let s = "";
  if (sel && sel.seg && c.keys[sel.i + 1]) {
    const a = c.keys[sel.i], b = c.keys[sel.i + 1];
    s = `Úsek ${sel.i + 1}: ${tcs(a.x)} až ${tcs(b.x)} · vliv ${Math.round(a.io * 100)} % / ${Math.round(b.ii * 100)} %`;
  } else if (sel && c.keys[sel.i]) {
    const k = c.keys[sel.i], last = sel.i === c.keys.length - 1;
    s = tab === "speed"
      ? `Klíč ${sel.i + 1}: ${tcs(k.x)} → zdroj ${tcs(k.y)} · rychlost ${sel.i ? pct(k.si) : "-"} / ${last ? "-" : pct(k.so)} · vliv ${sel.i ? Math.round(k.ii * 100) + " %" : "-"} / ${last ? "-" : Math.round(k.io * 100) + " %"}`
      : `Klíč ${sel.i + 1}: ${tcs(k.x)} · zoom ${Math.round(k.y)} % · vliv ${Math.round(k.ii * 100)} % / ${Math.round(k.io * 100)} %`;
  }
  info.innerHTML = `<span>${esc(now)}</span>${s ? `<b>${esc(s)}</b>` : `<span class="dim">Dvojklik přidá klíč · klik na křivku vybere úsek · Alt rozdělí táhla · zkratky ukáže ?</span>`}`;
}
// na videu jen statický rámeček zoomu (co zůstane v záběru) a křížek středu
function overlay() {
  const on = !panel.hidden && tab === "zoom" && R;
  zc.hidden = zf.hidden = !on;
  wrap.classList.toggle("rz", !!on);
  if (!on) return;
  const z = Math.max(0.05, valueAt(R.zoom, outT) / 100), w = 100 / z;
  zc.style.left = R.cx * 100 + "%"; zc.style.top = R.cy * 100 + "%";
  zf.hidden = Math.abs(z - 1) < 1e-3;
  Object.assign(zf.style, { width: w + "%", height: w + "%", left: R.cx * (100 - w) + "%", top: R.cy * (100 - w) + "%" });
}

// ---------- úpravy ----------
function hitTest(px, py) {
  let best = null, bd = 10;
  for (const h of hits) { const d = Math.hypot(h.x - px, h.y - py); if (d < bd || (d === bd && h.t !== "key")) { bd = d; best = h; } }
  return best;
}
function addKey(t) {
  const c = curve(), k = c.keys;
  t = clamp(t, 0, outDur());
  if (k.some((q) => Math.abs(q.x - t) < 0.02)) return;
  snap();
  const nk = K(t, valueAt(c, t), slopeAt(c, t));
  k.push(nk); k.sort((a, b) => a.x - b.x);
  normalize(c);
  sel = { i: k.indexOf(nk) };
  changed();
}
function delKey() {
  const c = curve();
  if (!sel || sel.seg) return;
  if (tab === "speed" && (sel.i === 0 || sel.i === c.keys.length - 1)) return toast("První a poslední klíč rychlosti zůstává (začátek a konec záběru).", { ms: 2200 });
  if (c.keys.length <= 1) return;
  snap(); c.keys.splice(sel.i, 1); sel = null; changed();
}
// F9 / Shift+F9 / Cmd+Shift+F9 jako v AE: na vybraném klíči, jinak na všech
function ease(side) {
  const c = curve(), ks = sel && !sel.seg ? [c.keys[sel.i]] : sel && sel.seg ? [c.keys[sel.i], c.keys[sel.i + 1]] : c.keys;
  snap();
  for (const k of ks) {
    if (side !== "out") { k.si = 0; k.ii = 1 / 3; }
    if (side !== "in") { k.so = 0; k.io = 1 / 3; }
  }
  normalize(c);
  toast(side === "in" ? "Easy Ease In" : side === "out" ? "Easy Ease Out" : "Easy Ease", { ms: 900 });
  changed();
}
function linear() { applyShape(BUILTIN[0]); }
function reset() { snap(); R = fresh(); sel = null; outT = Math.min(outT, outDur()); changed(); }

function dragTo(px, py, alt, shift) {
  const g = geo, c = curve(), k = c.keys, q = k[drag.i], sp = spView();
  let t = g.ix(px), v = g.iy(py);
  if (shift) { if (drag.axis == null) drag.axis = Math.abs(px - drag.px) > Math.abs(py - drag.py) ? "x" : "y"; if (drag.axis === "x") v = drag.v0; else t = drag.t0; }
  if (drag.t === "key") {
    const first = drag.i === 0, last = drag.i === k.length - 1;
    const hiX = last ? (tab === "speed" ? srcDur() * 20 : outDur()) : k[drag.i + 1].x - 0.04;
    if (!first) q.x = clamp(t, k[drag.i - 1].x + 0.04, Math.max(k[drag.i - 1].x + 0.04, hiX));
    if (sp) { const s = clamp(v, 0, 20); q.si = q.so = s; }
    else if (tab === "speed") q.y = clamp(v, 0, srcDur());
    else q.y = clamp(v, 5, 1000);
  } else {
    const dir = drag.t === "out" ? 1 : -1, L = segLen(c, drag.i, dir);
    if (!L) return;
    const other = dir > 0 ? k[drag.i + 1].ii : k[drag.i - 1].io;      // táhlo protějšího klíče ve stejném úseku
    const dx = clamp((t - q.x) * dir, 0.01 * L, (MAXI - other) * L), infl = dx / L;
    let s = sp ? clamp(v, 0, 20) : (v - q.y) / (dx * dir);
    if (tab === "speed") s = clamp(s, 0, 20);
    if (dir > 0) { q.io = infl; q.so = s; if (!alt) q.si = s; }
    else { q.ii = infl; q.si = s; if (!alt) q.so = s; }
  }
  normalize(c);
  changed(false);
}

cv.addEventListener("pointerdown", (e) => {
  if (!R || !geo) return;
  const r = cv.getBoundingClientRect(), px = e.clientX - r.left, py = e.clientY - r.top;
  const h = hitTest(px, py);
  cv.setPointerCapture(e.pointerId);
  yLock = [geo.y0, geo.y1];
  if (h) {
    snap();
    sel = { i: h.i };
    drag = { t: h.t, i: h.i, px, py, t0: curve().keys[h.i].x, v0: geo.iy(h.y) };
  } else {
    const t = geo.ix(px), i = segOf(curve(), t);
    if (i >= 0 && t <= outDur() && Math.abs(curveY(geo, t) - py) < 9) { sel = { i, seg: true }; drag = null; yLock = null; renderGallery(); return draw(); }
    sel = null;
    drag = { t: "scrub" };
    scrub(t);
  }
  renderGallery();
  draw();
});
cv.addEventListener("pointermove", (e) => {
  const r = cv.getBoundingClientRect(), px = e.clientX - r.left, py = e.clientY - r.top;
  if (!drag) {
    const h = geo && hitTest(px, py);
    const onCurve = geo && !h && Math.abs(curveY(geo, geo.ix(px)) - py) < 9 && geo.ix(px) <= outDur();
    cv.style.cursor = h ? (h.t === "key" ? "move" : "grab") : onCurve ? "pointer" : "crosshair";
    return;
  }
  if (drag.t === "scrub") return scrub(geo.ix(px));
  dragTo(px, py, e.altKey, e.shiftKey);
});
const endDrag = () => { if (!drag) return; const was = drag.t; drag = null; yLock = null; if (was !== "scrub") changed(); else draw(); };
cv.addEventListener("pointerup", endDrag);
cv.addEventListener("pointercancel", endDrag);
cv.addEventListener("dblclick", (e) => { const r = cv.getBoundingClientRect(); addKey(geo.ix(e.clientX - r.left)); });

function changed(save = true) {
  draw();
  if (save) { clearTimeout(saveTimer); saveTimer = setTimeout(persist, 400); renderGallery(); }
}

// ---------- přehrávání tečky ve smyčce (video stojí) ----------
function seekVideo() {
  if (!R || !isVideo() || playing) return;
  const src = clamp(valueAt(R.speed, outT), 0, srcDur() - 0.5 / fps());
  if (!vid.paused) vid.pause();
  if (!vid.seeking && Math.abs(vid.currentTime - src) > 0.004) vid.currentTime = src;
}
function scrub(t) { outT = clamp(t, 0, outDur()); if (playing) stop(); seekVideo(); draw(); }
function tick(ts) {
  if (!playing) return;
  outT += Math.min(0.25, (ts - lastTs) / 1000); lastTs = ts;
  if (outT >= outDur()) outT = 0;
  draw();
  raf = requestAnimationFrame(tick);
}
function play() {
  if (!R) return;
  if (!vid.paused) vid.pause();
  if (outT >= outDur() - 1e-3) outT = 0;
  playing = true; lastTs = performance.now();
  raf = requestAnimationFrame(tick);
  $("#curvesPlay").textContent = "Zastavit";
}
function stop() {
  playing = false; cancelAnimationFrame(raf);
  $("#curvesPlay").textContent = "Přehrát pohyb";
  seekVideo();
}

// ---------- uložení (jde do revize) ----------
function table() {
  const f = fps(), n = Math.max(1, Math.ceil(outDur() * f - 1e-6)), src = [], zoom = [];
  for (let i = 0; i < n; i++) {
    const t = (i + 0.5) / f;
    src.push(+clamp(valueAt(R.speed, t), 0, srcDur()).toFixed(4));
    zoom.push(+valueAt(R.zoom, t).toFixed(2));
  }
  return { fps: f, src, zoom };
}
function persist() {
  if (!R || !S.batch) return;
  const it = item();
  if (!it) return;
  const body = isDefault() ? null : { speed: R.speed, zoom: R.zoom, cx: +R.cx.toFixed(4), cy: +R.cy.toFixed(4), out: +outDur().toFixed(4), dur: +srcDur().toFixed(4), table: table() };
  op({ op: "ramp", n: it.n, ramp: body, by: S.me.name });
  btn.classList.toggle("changed", !!body);
}

// ---------- panel ----------
function load() {
  const it = item(), k = it && S.batch ? `${S.batch.id}:${it.n}` : null;
  if (k === key) return;
  if (playing) stop();
  key = k; sel = null; outT = 0; undo = []; redo = [];
  const saved = it && S.notes && S.notes.ramp && S.notes.ramp[it.n];
  R = saved ? JSON.parse(JSON.stringify({ speed: saved.speed, zoom: saved.zoom, cx: saved.cx, cy: saved.cy })) : (it ? fresh() : null);
  if (R) { normalize(R.speed); normalize(R.zoom); }
  btn.classList.toggle("changed", !!saved);
}
function renderBar() {
  bar.querySelectorAll("[data-tab]").forEach((b) => b.classList.toggle("on", b.dataset.tab === tab));
  bar.querySelectorAll("[data-view]").forEach((b) => b.classList.toggle("on", b.dataset.view === view));
  $("#curvesView").hidden = tab !== "speed";
}
export function open(force) {
  if (!isVideo() && force !== false) return toast("Křivky jdou jen u videa.", { ms: 1500 });
  panel.hidden = force == null ? !panel.hidden : !force;
  btn.classList.toggle("on", !panel.hidden);
  if (panel.hidden) { if (playing) stop(); gal.hidden = true; overlay(); return; }
  load();
  if (!vid.paused) vid.pause();
  renderBar();
  loadShapes();
  requestAnimationFrame(() => { seekVideo(); draw(); });
}
export function refresh() {
  if (panel.hidden) { btn.hidden = !isVideo(); return; }
  if (!isVideo()) return open(false);
  const it = item(), k = it && S.batch ? `${S.batch.id}:${it.n}` : null;
  if (k !== key) { load(); renderBar(); draw(); }
}
btn.onclick = () => open();
function setTab(t) { tab = t; sel = null; renderBar(); draw(); renderGallery(); }
bar.addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.dataset.tab) return setTab(b.dataset.tab);
  if (b.dataset.view) view = b.dataset.view;
  else if (b.dataset.a === "ease") ease();
  else if (b.dataset.a === "del") delKey();
  else if (b.dataset.a === "reset") reset();
  else if (b.dataset.a === "close") return open(false);
  else if (b.id === "curvesGalBtn") return toggleGallery();
  else if (b.id === "curvesPlay") return playing ? stop() : play();
  renderBar(); draw();
});
zc.addEventListener("pointerdown", (e) => {
  e.stopPropagation(); e.preventDefault();
  zc.setPointerCapture(e.pointerId);
  snap();
  const move = (ev) => {
    const r = wrap.getBoundingClientRect();
    R.cx = clamp((ev.clientX - r.left) / r.width, 0, 1); R.cy = clamp((ev.clientY - r.top) / r.height, 0, 1);
    draw();
  };
  const up = () => { zc.removeEventListener("pointermove", move); zc.removeEventListener("pointerup", up); changed(); };
  zc.addEventListener("pointermove", move); zc.addEventListener("pointerup", up);
});

// ---------- klávesy ----------
function nudge(dx, dy) {
  const c = curve(), f = fps();
  if (!sel || sel.seg) { if (dx) scrub(outT + dx / f); return; }
  const k = c.keys, q = k[sel.i];
  snap();
  if (dx && sel.i > 0) {
    const last = sel.i === k.length - 1;
    q.x = clamp(q.x + dx / f, k[sel.i - 1].x + 0.04, last ? (tab === "speed" ? srcDur() * 20 : outDur()) : k[sel.i + 1].x - 0.04);
  }
  if (dy) {
    if (spView()) q.si = q.so = clamp(q.so + dy * 0.1, 0, 20);
    else if (tab === "speed") q.y = clamp(q.y + dy / f, 0, srcDur());
    else q.y = clamp(q.y + dy, 5, 1000);
  }
  changed();
}
function jumpKey(d) {
  const k = curve().keys;
  let i;
  if (sel && !sel.seg) i = sel.i + d;
  else if (d > 0) i = k.findIndex((q) => q.x > outT + 1e-4);
  else { i = -1; k.forEach((q, n) => { if (q.x < outT - 1e-4) i = n; }); }
  if (i < 0 || i >= k.length) return;
  sel = { i }; outT = clamp(k[i].x, 0, outDur()); seekVideo(); draw(); renderGallery();
}
// otevřít a zavřít panel: Shift+F3 jako Graph Editor v AE
addEventListener("keydown", (e) => {
  if (e.key === "F3" && e.shiftKey) { e.preventDefault(); e.stopImmediatePropagation(); open(); }
}, true);
// zkratky v otevřeném panelu (mají přednost před zkratkami přehrávače)
addEventListener("keydown", (e) => {
  if (panel.hidden) return;
  const tag = e.target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || e.target.isContentEditable) { if (e.key === "Escape") e.target.blur(); return; }
  const mod = e.metaKey || e.ctrlKey, k = e.key, n = e.shiftKey ? 10 : 1;
  let done = true;
  if (mod && k.toLowerCase() === "z") undoRedo(!e.shiftKey);
  else if (k === "F9") ease(mod && e.shiftKey ? "out" : e.shiftKey ? "in" : null);
  else if (mod) done = false;
  else if (k === " ") playing ? stop() : play();
  else if (k === "e" || k === "E") ease(e.shiftKey ? "in" : null);
  else if (k === "l" || k === "L") linear();
  else if (k === "Delete" || k === "Backspace") delKey();
  else if (k === "Escape") { if (!gal.hidden) gal.hidden = true; else if (sel) { sel = null; draw(); } else open(false); }
  else if (k === "Home") scrub(0);
  else if (k === "End") scrub(outDur());
  else if (k === "j" || k === "J") jumpKey(-1);
  else if (k === "k" || k === "K") jumpKey(1);
  else if (k === "ArrowLeft") nudge(-n, 0);
  else if (k === "ArrowRight") nudge(n, 0);
  else if (k === "ArrowUp") nudge(0, n);
  else if (k === "ArrowDown") nudge(0, -n);
  else if (k === "Tab") { if (tab === "speed") { view = view === "speed" ? "value" : "speed"; renderBar(); draw(); } }
  else if (k === "r" || k === "R") setTab("speed");
  else if (k === "z" || k === "Z") setTab("zoom");
  else if (k === "g" || k === "G") toggleGallery();
  else if (k === "s" || k === "S") toggleGallery(true, true);
  else if (/^[1-9]$/.test(k)) { const sh = allShapes()[+k - 1]; if (sh) applyShape(sh); }
  else done = false;
  if (done) { e.preventDefault(); e.stopImmediatePropagation(); }
}, true);
new ResizeObserver(() => draw()).observe(cv);
on("frame", refresh);
