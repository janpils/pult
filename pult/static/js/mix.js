// Pult: mixer stemů. Agent pošle k videu zvukové stopy (dialog, efekty, hudba…), revizor si tu namíchá
// hlasitosti a hodnoty odejdou v revizi.
// Dokud mix nikdo neupravil, hraje vlastní zvuk videa: přehrávání je pak čistě věc přehrávače (jako ve Finderu)
// a nezávisí na zvukovém výstupu. Stemy (Web Audio, dekódované v paměti) se zapnou až s první úpravou
// hlasitosti, ztlumením nebo sólem. Přichytí se k videu jednou po startu a pak běží samy: video i Web Audio
// jedou podle stejných hodin zvukové karty, opravuje se jen velké a trvalé rozjetí.
// Mimo rychlost 1× a při přehrávání pozpátku hraje původní zvuk videa.
import { $, S, esc, emit, on, toast, store } from "./core.js";
import { note } from "./trace.js";
import { vid, item, isVideo, media, userVolume, updateVolume, reversing } from "./player.js";
import { op } from "./notes.js";

const MIN_DB = -24, MAX_DB = 12;
const cache = new Map();          // "dávka:n" → { stems: [{ name, buf }], err, promise }
let ctx = null, master = null;
let cur = null;                   // { key, stems: [{ name, buf, gain }], sources: [{ src, fade }], t0, off, started }
let mode = store.get("mixMode", "stems");   // "stems" | "orig"
const local = { mute: new Set(), solo: new Set() };   // jen pro poslech, do revize nejde
let dragging = false, sendTimer = 0;
let pick = 0;                     // stopa vybraná šipkami (↑ ↓), ← → mění její hlasitost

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

// neutrální mix: žádná změna hlasitosti, žádné ztlumení ani sólo → stačí vlastní zvuk videa
const neutralN = (n) => Object.keys(gainsOf(n)).length === 0;
const neutral = () => !cur || (neutralN(cur.n) && !local.mute.size && !local.solo.size);
const noAudio = () => { const it = item(); return !!it && it.audio === false; };   // video bez zvuku: stemy jsou jediný zvuk
const wanted = () => !neutral() || noAudio();
const active = () => !!(cur && cur.stems && mode === "stems" && wanted() && S.rate === 1 && !reversing() && !S.curvesPlay);
// Start s upraveným mixem: do rozjezdu stemů smí hrát původní zvuk videa jen tehdy, když se od mixu moc neliší.
// Se ztlumenou nebo sólovanou stopou by na začátku probliklo něco, co hrát nemá: tam radši chvilka ticha.
const bridge = () => !noAudio() && !local.mute.size && !local.solo.size && Object.values(gainsOf(cur.n)).every((g) => Math.abs(g) <= 6);

function setStemsOn(v) {
  if (!!S.stemsOn === v) return;
  S.stemsOn = v;
  updateVolume();   // video samo ztichne, hlasitost platí pro stemy
}

// Hodiny videa: čas právě zobrazeného snímku z requestVideoFrameCallback. vid.currentTime je hrubší
// (WebKit ho hned po startu drží a pak poskočí), podle něj by stemy po mezerníku přeskakovaly.
// WebKit po přetočení nebo otevření videa pošle první snímky s časem zobrazení ~170 ms v minulosti
// (zvuková cesta se teprve rozbíhá) a pak hodiny videa srovná. Takové snímky se pro hodiny neberou:
// stemy počkají na první snímek se spolehlivým časem, jinak by začaly dřív a pak poskočily.
let vf = null, vfGen = 0, frameSeen = false;   // vf: { media, perf }: snímek s časem `media` se ukáže v performance.now() == perf
function watchFrames() {
  vf = null; frameSeen = false;
  if (!vid.requestVideoFrameCallback) return;
  const gen = ++vfGen;
  let count = 0;
  const cb = (now, md) => {
    if (gen !== vfGen || vid.paused) return;
    frameSeen = true;
    const reliable = !md.expectedDisplayTime || now - md.expectedDisplayTime < 60;
    if (!reliable) count = 0;
    // hodiny až od druhého spolehlivého snímku v řadě, kdy snímky tečou pravidelně
    else if (++count >= 2) {
      vf = { media: md.mediaTime, perf: md.expectedDisplayTime || now };
      // stemy startují se snímky. Zaškobrtnutí obrazu za běhu se nehoní: zvuk má hrát plynule dál,
      // vynechaný snímek je vidět míň, než je skok ve zvuku slyšet.
      if (active() && !vid.seeking && !cur.sources.length) startSources();
    }
    vid.requestVideoFrameCallback(cb);
  };
  vid.requestVideoFrameCallback(cb);
}
function videoAt(p) {
  // snímek starší než čtvrt vteřiny (okno v pozadí, zaseknuté video): radši hrubší currentTime
  if (!vf || p - vf.perf > 250) return vid.currentTime;
  return vf.media + (p - vf.perf) / 1000 * vid.playbackRate;
}
// čas kontextu, který zní z reproduktoru v performance.now() == p
function heardCtx(p) {
  const lat = ctx.outputLatency || 0;
  const ts = ctx.getOutputTimestamp && ctx.getOutputTimestamp();
  if (ts && ts.performanceTime > 0) {
    // WebKit vrací contextTime rovné currentTime (bez zpoždění výstupu, u sluchátek ~0,16 s): odečíst ho tu
    const naive = lat > 0.01 && Math.abs(ctx.currentTime - ts.contextTime) < 0.003;
    return ts.contextTime + (p - ts.performanceTime) / 1000 - (naive ? lat : 0);
  }
  return ctx.currentTime - (lat || ctx.baseLatency || 0);
}

// fade: jak rychle staré zdroje doznívají (krátce při pauze, déle při opravě rozjetí, ať se prolnou s novými)
function stopSources(fade = 0.012) {
  if (!cur) return;
  const now = ctx ? ctx.currentTime : 0;
  for (const { src, fade: g } of cur.sources) {
    try {
      g.gain.cancelScheduledValues(now);
      g.gain.setValueAtTime(g.gain.value, now);
      g.gain.linearRampToValueAtTime(0, now + fade);
      src.stop(now + fade + 0.01);
      src.onended = () => { try { src.disconnect(); g.disconnect(); } catch {} };
    } catch { try { src.disconnect(); g.disconnect(); } catch {} }
  }
  if (cur.sources.length) note("stemy", "stop");
  cur.sources = [];
}

// cont: zvuk je napřed před obrazem, tak radši chvilku ticha a pokračovat, než kus přehrát znovu
function startSources(fade, force, cont) {
  const p = performance.now(), was = cont && cur && cur.sources.length && ctx ? cur.off + (heardCtx(p) - cur.t0) : null;
  stopSources(fade);
  if (!active() || vid.paused || vid.seeking || !audio()) return;
  if (vid.requestVideoFrameCallback && !vf && !force) return;   // počká na první snímek (watchFrames)
  const vp = videoAt(p), hp = heardCtx(p);
  let at = ctx.currentTime + 0.03;
  let off = vp + (at - hp);   // vzorek `off` zazní přesně, když video ukáže stejný čas
  if (was != null && was + 0.03 > off) { off = was + 0.03; at = hp + (off - vp); }   // počká, až ho obraz dožene
  for (const st of cur.stems) {
    if (off >= st.buf.duration) continue;
    const src = ctx.createBufferSource(), g = ctx.createGain();
    src.buffer = st.buf;
    src.connect(g); g.connect(st.gain);
    g.gain.setValueAtTime(0, at);
    g.gain.linearRampToValueAtTime(1, at + 0.04);   // bez lupnutí; zároveň prolnutí se zvukem videa
    src.start(at, Math.max(0, off));
    cur.sources.push({ src, fade: g });
  }
  cur.t0 = at; cur.off = off; cur.started = p; cur.dr = [];
  note("stemy", "start", +off.toFixed(3), cont ? "navázat" : "", "lat", +(ctx.outputLatency || 0).toFixed(3), ctx.sampleRate, vf ? "snímky" : "currentTime");
  if (!S.stemsOn && cur.sources.length) handover(at);   // video ještě hraje svůj zvuk: přechod na stemy
}
const drift = () => cur.off + (heardCtx(performance.now()) - cur.t0) - videoAt(performance.now());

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

// Dokud stemy po startu (mezerník, přetočení) opravdu nezačnou, hraje vlastní zvuk videa: žádné ticho na začátku.
// Stemy jdou se zvukem videa na pár ms přesně (změřeno), takže prolnutí v handover() není slyšet.
function refreshOn() {
  if (!active()) { stopSources(); handover(false); return setStemsOn(false); }
  if (vid.paused || !bridge()) return setStemsOn(true);
  if (!cur.sources.length) setStemsOn(false);
}
// po změně mixu: zapnout nebo vypnout stemy podle toho, jestli je mix ještě neutrální
function syncActive() {
  if (cur && !cur.stems && mode === "stems" && wanted()) ensureLoaded();
  refreshOn();
  if (active() && !vid.paused && !cur.sources.length) startSources();
}
let hoTimer = 0, hoInt = 0;
function handover(at) {
  clearTimeout(hoTimer); clearInterval(hoInt);
  if (at === false || !ctx) return;
  hoTimer = setTimeout(() => {
    const v0 = vid.volume, t0 = performance.now();
    hoInt = setInterval(() => {
      if (vid.paused || !cur || !cur.sources.length) { clearInterval(hoInt); vid.volume = v0; return; }
      const k = Math.min(1, (performance.now() - t0) / 40);
      vid.volume = v0 * (1 - k);
      if (k >= 1) { clearInterval(hoInt); setStemsOn(true); }   // updateVolume vrátí hlasitost a video ztlumí
    }, 8);
  }, Math.max(0, (at - ctx.currentTime) * 1000));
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
    // stemy se načítají, až když jsou potřeba (upravený mix nebo otevřený panel)
    if (mode === "stems" && (wanted() || !panel.hidden)) load(it);
    attach();
  } else refreshOn();
}

function ensureLoaded() {
  const it = item();
  if (cur && !cur.stems && it && mode === "stems") load(it);
}

// ---------- synchronizace s videem ----------
vid.addEventListener("play", () => {
  if (cur && mode === "stems" && wanted()) { audio(); ensureLoaded(); }
  if (active() && !cur.sources.length) setStemsOn(!bridge());   // zvuk videa od startu, stemy převezmou
  watchFrames();
});
function kick() {
  if (!cur || !cur.sources.length) startSources();
  const late = () => active() && !cur.sources.length && !vid.paused && !vid.seeking;
  if (!vid.requestVideoFrameCallback || document.hidden) return setTimeout(() => { if (late()) startSources(undefined, true); }, 80);
  // snímky vůbec nechodí (okno schované, WebKit je šetří): start podle currentTime, ať nezačne dlouhým tichem.
  // Když chodí, jen ještě bez spolehlivého času (rozjezd po přetočení), čeká se na ně, nejdéle vteřinu.
  setTimeout(() => { if (late() && !frameSeen) startSources(undefined, true); }, 400);
  setTimeout(() => { if (late()) startSources(undefined, true); }, 1000);
}
vid.addEventListener("playing", () => { refreshOn(); kick(); });
for (const ev of ["pause", "waiting", "seeking", "ended", "emptied"]) vid.addEventListener(ev, () => {
  stopSources(); handover(false); vf = null;
  if ((ev === "seeking" || ev === "waiting") && active() && !vid.paused) setStemsOn(!bridge());   // po skoku zase nejdřív zvuk videa
});
vid.addEventListener("seeked", () => { if (!vid.paused) { watchFrames(); kick(); } });
vid.addEventListener("ratechange", () => { refreshOn(); if (!vid.paused) startSources(); render(); });
setInterval(() => {
  if (!active() || vid.paused || vid.seeking) return;
  if (!cur.sources.length) return startSources();
  if (performance.now() - cur.started < 600) return;   // start se ještě usazuje
  // Rozjetí (zaseknuté video, smyčka): oprava jen když je velké a trvá, podle mediánu pěti měření (přes vteřinu).
  // Jednotlivá měření pod zátěží skáčou, a kdyby se zvuk opravoval podle každého, sekal by se.
  cur.dr.push(drift());
  if (cur.dr.length > 5) cur.dr.shift();
  if (cur.dr.length < 5) return;
  const d = [...cur.dr].sort((a, b) => a - b)[2];
  if (Math.abs(d) > 0.06) { note("stemy", "oprava rozjetí", +d.toFixed(3)); startSources(0.012, false, d > 0); }
}, 250);
on("volume", () => { if (master) master.gain.setTargetAtTime(userVolume(), ctx.currentTime, 0.015); });
on("frame", refresh);
on("mix", () => { if (!dragging) { applyGains(); syncActive(); render(); } });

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
  syncActive();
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
    return `<div class="mix-row${err ? " err" : ""}${all[pick] === x ? " sel" : ""}" data-name="${esc(x.name)}">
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
    <div class="mix-foot"><span class="dim">${changed ? "Hlasitosti odejdou v revizi." : "Posuvníky nebo šipky ← → mění hlasitost stop (s ⇧ o 5 dB). Odejde to v revizi."}</span>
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
  pickRow(row);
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
    if (mode === "stems" && (wanted() || !panel.hidden)) { audio(); ensureLoaded(); }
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
  applyGains(); syncActive(); render();
});

// vybraná stopa podle řádku, na který se sáhlo myší
function pickRow(row) {
  const all = (item() && item().stems) || [], i = all.findIndex((x) => x.name === row.dataset.name);
  if (i < 0 || i === pick) return;
  pick = i;
  for (const el of panel.querySelectorAll(".mix-row")) el.classList.toggle("sel", el === row);
}
export const panelOpen = () => !panel.hidden && !btn.hidden;
// Klávesnice při otevřeném panelu: ↑ ↓ vybere stopu, ← → hlasitost o 1 dB, s ⇧ o 5 dB.
// Ostatní klávesy (mezerník, J K L…) jdou dál přehrávači.
export function keydown(e) {
  if (!panelOpen() || e.metaKey || e.ctrlKey || e.altKey || !cur) return false;
  const k = e.key;
  if (k !== "ArrowUp" && k !== "ArrowDown" && k !== "ArrowLeft" && k !== "ArrowRight") return false;
  e.preventDefault();
  const all = (item() && item().stems) || [];
  const ok = all.map((x, i) => (x.state === "error" ? -1 : i)).filter((i) => i >= 0);
  if (!ok.length) return true;
  if (!ok.includes(pick)) pick = ok[0];
  if (k === "ArrowUp" || k === "ArrowDown") {
    const j = ok.indexOf(pick) + (k === "ArrowUp" ? -1 : 1);
    pick = ok[Math.max(0, Math.min(ok.length - 1, j))];
    render();
    return true;
  }
  if (mode !== "stems") { mode = "stems"; store.set("mixMode", mode); audio(); ensureLoaded(); }
  const name = all[pick].name, step = (e.shiftKey ? 5 : 1) * (k === "ArrowLeft" ? -1 : 1);
  const v = Math.max(MIN_DB, Math.min(MAX_DB, Math.round((gainsOf(cur.n)[name] || 0) + step)));
  setGain(name, v); send(); emit("notes"); render();
  return true;
}

export function togglePanel(force) {
  if (btn.hidden) { if (force !== false && isVideo()) toast("Tohle video nemá stemy", { ms: 1200 }); return; }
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
  return { ctx: ctx && ctx.state, mode, active: active(), neutral: neutral(), rate: ctx && ctx.sampleRate, stems: cur && cur.stems && cur.stems.map((x) => [x.name, +x.gain.gain.value.toFixed(3), +x.buf.duration.toFixed(2)]),
    playing: cur ? cur.sources.length : 0, lat, frameClock: !!vf, drift: cur && cur.sources.length ? +drift().toFixed(3) : null };
}
