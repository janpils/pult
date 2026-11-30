// Pult: mixer stemů. Agent pošle k videu zvukové stopy (dialog, efekty, hudba…), revizor si tu namíchá
// hlasitosti a hodnoty odejdou v revizi. Video zůstává jediné hodiny: stemy jsou dekódované v paměti
// (Web Audio, přesně na vzorek) a při každém startu, skoku nebo rozjetí se k videu znovu přichytí.
// Mimo rychlost 1× a při přehrávání pozpátku hraje původní zvuk videa.
import { $, S, esc, emit, on, toast, store } from "./core.js";
import { vid, item, isVideo, media, userVolume, updateVolume, reversing } from "./player.js";
import { op } from "./notes.js";

const MIN_DB = -24, MAX_DB = 12;
const cache = new Map();          // "dávka:n" → { stems: [{ name, buf }], err, promise }
let ctx = null, master = null;
let cur = null;                   // { key, stems: [{ name, buf, gain }], sources: [], t0, off }
let mode = store.get("mixMode", "stems");   // "stems" | "orig"
const local = { mute: new Set(), solo: new Set() };   // jen pro poslech, do revize nejde
let dragging = false, sendTimer = 0;

const btn = $("#mixBtn"), panel = $("#mixPanel");
const readyStems = (it) => ((it && it.stems) || []).filter((x) => x.state === "ready" && x.file);
const keyOf = (it) => `${S.batch && S.batch.id}:${it && it.n}`;
const gainsOf = (n) => ((S.notes && S.notes.mix && S.notes.mix[n]) || {}).gains || {};
const fmtDb = (v) => (v === 0 ? "0 dB" : `${v > 0 ? "+" : "−"}${String(Math.abs(v)).replace(".", ",")} dB`);
const lin = (db) => Math.pow(10, db / 20);

function audio() {
  if (!ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    ctx = new AC({ latencyHint: "interactive" });
    master = ctx.createGain();
    master.connect(ctx.destination);
    master.gain.value = userVolume();
  }
  if (ctx.state === "suspended") ctx.resume().catch(() => {});
  return ctx;
}

function load(it) {
  const k = keyOf(it), want = readyStems(it).map((x) => x.file).join("|");
  let c = cache.get(k);
  if (c && c.want === want) return c;
  if (!audio()) return null;
  c = { want, stems: null, err: null };
  const files = readyStems(it);
  c.promise = Promise.all(files.map(async (x) => {
    const r = await fetch(media(x.file));
    if (!r.ok) throw new Error(`${x.name}: HTTP ${r.status}`);
    const data = await r.arrayBuffer();
    const buf = await new Promise((res, rej) => { const p = ctx.decodeAudioData(data, res, rej); if (p && p.then) p.then(res, rej); });
    return { name: x.name, buf };
  })).then((stems) => { c.stems = stems; }).catch((e) => { c.err = String((e && e.message) || e || "chyba"); })
    .finally(() => { if (cur && cur.key.startsWith(k + ":")) attach(); else refresh(); });
  cache.set(k, c);
  for (const old of [...cache.keys()]) if (cache.size > 6 && old !== k) cache.delete(old);   // paměť: jen pár posledních videí
  return c;
}

const active = () => !!(cur && cur.stems && mode === "stems" && S.rate === 1 && !reversing() && !S.curvesPlay);

function setStemsOn(v) {
  if (!!S.stemsOn === v) return;
  S.stemsOn = v;
  updateVolume();   // video samo ztichne, hlasitost platí pro stemy
}

function stopSources() {
  if (!cur) return;
  for (const s of cur.sources) { try { s.stop(); } catch {} try { s.disconnect(); } catch {} }
  cur.sources = [];
}

function startSources() {
  stopSources();
  if (!active() || vid.paused || vid.seeking || !audio()) return;
  const lat = (ctx.outputLatency || ctx.baseLatency || 0);
  const off = vid.currentTime + lat;   // to, co bude slyšet, až zvuk projde výstupem
  const at = ctx.currentTime + 0.01;
  for (const st of cur.stems) {
    if (off >= st.buf.duration) continue;
    const src = ctx.createBufferSource();
    src.buffer = st.buf;
    src.connect(st.gain);
    src.start(at, Math.max(0, off));
    cur.sources.push(src);
  }
  cur.t0 = at; cur.off = off;
}

function applyGains() {
  if (!cur || !cur.stems) return;
  const g = gainsOf(cur.n), solo = local.solo.size > 0;
  for (const st of cur.stems) {
    const audible = !local.mute.has(st.name) && (!solo || local.solo.has(st.name));
    st.gain.gain.setTargetAtTime(audible ? lin(g[st.name] || 0) : 0, ctx.currentTime, 0.015);
  }
}

// napojit stemy aktuální položky (po načtení nebo přepnutí položky)
function attach() {
  const it = item();
  const c = cache.get(keyOf(it));
  if (!cur || !c || !c.stems) { render(); return refreshOn(); }
  if (!cur.stems) {
    cur.stems = c.stems.map((x) => { const gain = ctx.createGain(); gain.connect(master); return { ...x, gain }; });
    applyGains();
  }
  refreshOn();
  if (!vid.paused) startSources();
  render();
}

function refreshOn() {
  setStemsOn(active());
  if (!active()) stopSources();
}

// zavolá se při každém zobrazení položky a změně stavu stemů
export function refresh() {
  const it = isVideo() ? item() : null, stems = readyStems(it);
  const k = it && stems.length ? keyOf(it) + ":" + stems.map((x) => x.file).join("|") : null;
  btn.hidden = !(it && (it.stems || []).length);
  if (!k) {
    if (cur) { stopSources(); for (const st of cur.stems || []) { try { st.gain.disconnect(); } catch {} } cur = null; }
    setStemsOn(false);
    if (!btn.hidden) render(); else panel.hidden = true;
    return;
  }
  if (!cur || cur.key !== k) {
    if (cur) { stopSources(); for (const st of cur.stems || []) { try { st.gain.disconnect(); } catch {} } }
    cur = { key: k, n: it.n, stems: null, sources: [] };
    local.mute.clear(); local.solo.clear();
    // stemy se stahují, až když je chce někdo slyšet (otevřený mixer nebo přehrávání)
    if (mode === "stems" && (ctx || !panel.hidden)) load(it);
    attach();
  } else refreshOn();
}

function ensureLoaded() {
  const it = item();
  if (cur && !cur.stems && it && mode === "stems") load(it);
}

// ---------- synchronizace s videem ----------
vid.addEventListener("play", () => { if (cur && mode === "stems") { audio(); ensureLoaded(); } });
vid.addEventListener("playing", () => { refreshOn(); startSources(); });
for (const ev of ["pause", "waiting", "seeking", "ended", "emptied"]) vid.addEventListener(ev, stopSources);
vid.addEventListener("seeked", () => { if (!vid.paused) startSources(); });
vid.addEventListener("ratechange", () => { refreshOn(); if (!vid.paused) startSources(); render(); });
setInterval(() => {
  if (!active() || vid.paused || vid.seeking) return;
  if (!cur.sources.length) return startSources();
  const lat = (ctx.outputLatency || ctx.baseLatency || 0);
  const heard = cur.off + (ctx.currentTime - cur.t0), want = vid.currentTime + lat;
  if (Math.abs(heard - want) > 0.045) startSources();   // drift, smyčka, zaseknutí videa
}, 250);
on("volume", () => { if (master) master.gain.setTargetAtTime(userVolume(), ctx.currentTime, 0.015); });
on("frame", refresh);
on("mix", () => { if (!dragging) { applyGains(); render(); } });

// ---------- panel ----------
function send() {
  clearTimeout(sendTimer);
  sendTimer = setTimeout(() => {
    if (!cur) return;
    op({ op: "mix", n: cur.n, gains: { ...gainsOf(cur.n) }, by: S.me.name });
  }, 350);
}
function setGain(name, db) {
  if (!cur || !S.notes) return;
  S.notes.mix = S.notes.mix || {};
  const g = { ...gainsOf(cur.n) };
  if (db) g[name] = db; else delete g[name];
  if (Object.keys(g).length) S.notes.mix[cur.n] = { ...(S.notes.mix[cur.n] || {}), gains: g, by: S.me.name, at: new Date().toISOString() };
  else delete S.notes.mix[cur.n];
  applyGains();
}

function render() {
  if (panel.hidden && btn.hidden) return;
  const it = item(), all = (it && it.stems) || [], g = cur ? gainsOf(cur.n) : {};
  const changed = Object.keys(g).length > 0;
  btn.classList.toggle("on", !panel.hidden);
  btn.classList.toggle("changed", changed);
  if (panel.hidden) return;
  const c = it && cache.get(keyOf(it));
  let hint = "";
  if (all.some((x) => x.state !== "ready" && x.state !== "error")) hint = "Připravuji stemy…";
  else if (mode === "stems" && c && c.err) hint = "Stemy nejdou přehrát: " + c.err;
  else if (mode === "stems" && cur && !cur.stems) hint = "Načítám stemy…";
  else if (mode === "stems" && S.rate !== 1) hint = "Při jiné rychlosti než 1× hraje původní zvuk videa.";
  const rows = all.map((x) => {
    const v = g[x.name] || 0, err = x.state === "error";
    return `<div class="mix-row${err ? " err" : ""}" data-name="${esc(x.name)}">
      <span class="nm" title="${esc(x.name)}">${esc(x.name)}</span>
      ${err ? `<span class="dim mix-err" title="${esc(x.error || "")}">nejde připravit</span>` :
        `<input type="range" min="${MIN_DB}" max="${MAX_DB}" step="0.5" value="${v}" aria-label="${esc(x.name)}" title="Dvojklik vrátí na 0 dB">
         <output>${fmtDb(v)}</output>
         <button class="ms${local.mute.has(x.name) ? " on" : ""}" data-a="mute" title="Ztlumit jen pro poslech">M</button>
         <button class="ms${local.solo.has(x.name) ? " on" : ""}" data-a="solo" title="Poslouchat jen tuhle stopu">S</button>`}
    </div>`;
  }).join("");
  panel.innerHTML = `<div class="mix-head"><b>Mix stemů</b>
      <div class="seg"><button data-m="stems" class="${mode === "stems" ? "on" : ""}">Stemy</button><button data-m="orig" class="${mode === "orig" ? "on" : ""}">Původní zvuk</button></div></div>
    <div class="mix-rows${mode === "orig" ? " off" : ""}">${rows}</div>
    ${hint ? `<div class="mix-hint dim">${esc(hint)}</div>` : ""}
    <div class="mix-foot"><span class="dim">${changed ? "Hlasitosti odejdou v revizi." : "Posuvníky mění hlasitost stop. Odejde to v revizi."}</span>
      <button class="btn sm" id="mixReset"${changed ? "" : " disabled"}>Vynulovat</button></div>`;
  place();
}
function place() {
  const r = btn.getBoundingClientRect(), w = panel.offsetWidth, h = panel.offsetHeight;
  panel.style.left = Math.max(8, Math.min(innerWidth - w - 8, r.right - w)) + "px";
  panel.style.top = Math.max(8, r.top - h - 8) + "px";
}
addEventListener("resize", () => { if (!panel.hidden) place(); });

panel.addEventListener("input", (e) => {
  const r = e.target.closest("input[type=range]");
  if (!r) return;
  dragging = true;
  const row = r.closest(".mix-row"), v = +r.value;
  $("output", row).textContent = fmtDb(v);
  setGain(row.dataset.name, v);
  send();
  btn.classList.toggle("changed", Object.keys(gainsOf(cur.n)).length > 0);
});
panel.addEventListener("change", () => { dragging = false; emit("notes"); render(); });
panel.addEventListener("dblclick", (e) => {
  const r = e.target.closest("input[type=range]");
  if (!r) return;
  setGain(r.closest(".mix-row").dataset.name, 0); send(); emit("notes"); render();
});
panel.addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.dataset.m) {
    mode = b.dataset.m; store.set("mixMode", mode);
    if (mode === "stems") { audio(); ensureLoaded(); }
    refreshOn(); if (active() && !vid.paused) startSources();
    toast(mode === "stems" ? "Hrají stemy podle mixu" : "Hraje původní zvuk videa", { ms: 1200 });
    return render();
  }
  if (b.id === "mixReset") {
    if (!cur) return;
    for (const k of Object.keys(gainsOf(cur.n))) setGain(k, 0);
    send(); emit("notes"); return render();
  }
  const name = b.closest(".mix-row") && b.closest(".mix-row").dataset.name;
  if (!name) return;
  const set = b.dataset.a === "solo" ? local.solo : local.mute;
  set.has(name) ? set.delete(name) : set.add(name);
  applyGains(); render();
});

export function togglePanel(force) {
  if (btn.hidden) return;
  panel.hidden = force == null ? !panel.hidden : !force;
  if (!panel.hidden) { audio(); ensureLoaded(); }
  render();
}
btn.onclick = (e) => { e.stopPropagation(); togglePanel(); };
// Safari pustí zvuk z Web Audio jen po gestu: kontext se probudí s každým kliknutím nebo klávesou
for (const ev of ["pointerdown", "keydown"]) document.addEventListener(ev, () => { if (ctx && ctx.state === "suspended") ctx.resume().catch(() => {}); }, true);
document.addEventListener("pointerdown", (e) => {
  if (!panel.hidden && !panel.contains(e.target) && !btn.contains(e.target)) { panel.hidden = true; render(); }
});
// ladění: (await import("/static/js/mix.js")).state()
export function state() {
  const lat = ctx ? (ctx.outputLatency || ctx.baseLatency || 0) : 0;
  return { ctx: ctx && ctx.state, mode, active: active(), stems: cur && cur.stems && cur.stems.map((x) => [x.name, +x.gain.gain.value.toFixed(3), +x.buf.duration.toFixed(2)]),
    playing: cur ? cur.sources.length : 0, drift: cur && cur.sources.length ? +((cur.off + (ctx.currentTime - cur.t0)) - (vid.currentTime + lat)).toFixed(3) : null };
}
