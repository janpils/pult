// Pult: ladicí test přehrávání přímo v aplikaci (povel `selftest` ze serveru, jen nativní aplikace na Macu).
// Několikrát pustí a zastaví otevřené video jako mezerník a zapíše průběh startu do debug.log na serveru:
// čas videa, zobrazené snímky, starty stemů a kdo nastavuje currentTime (posun playheadu).
import { api, clientId, S } from "./core.js";
import * as P from "./player.js";
import * as M from "./mix.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let running = false;

export async function run(opts = {}) {
  const v = document.querySelector("video");
  if (running || !v || !P.isVideo()) return api("POST", "/api/log", { client: clientId, selftest: "bez videa" }).catch(() => {});
  running = true;
  const proto = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "currentTime");
  const startProto = AudioBufferSourceNode.prototype.start;
  let t0 = performance.now(), sets = [], starts = [];
  Object.defineProperty(v, "currentTime", {
    configurable: true,
    get() { return proto.get.call(this); },
    set(x) {
      sets.push([Math.round(performance.now() - t0), +(+x).toFixed(3), (new Error().stack || "").split("\n").slice(1, 5).map((s) => s.trim().replace(/https?:\/\/[^/]+/g, "")).join(" < ")]);
      proto.set.call(this, x);
    },
  });
  AudioBufferSourceNode.prototype.start = function (...a) { starts.push([Math.round(performance.now() - t0), +(a[1] || 0).toFixed(3)]); return startProto.apply(this, a); };
  const out = [], from = P.curFrame();
  try {
    for (let i = 0; i < 40 && !M.state().neutral && !M.state().stems && (P.item().stems || []).length; i++) await sleep(200);
    if (!v.paused) { P.toggle(); await sleep(600); }
    const dur = v.duration || 1;
    for (let k = 0; k < (opts.cycles || 6); k++) {
      // každý druhý start po přetočení (jako klik do časové osy), ostatní obnovení po pauze
      if (k % 2 === 1) { P.seekFrame(Math.floor((0.15 + 0.6 * Math.random()) * dur * P.fps())); await sleep(700); }
      sets = []; starts = [];
      const ct = [], fr = [], shown0 = document.querySelector("#time").textContent, ct0 = v.currentTime;
      t0 = performance.now();
      const cb = (now, md) => { fr.push([Math.round(now - t0), +(md.mediaTime - ct0).toFixed(3), Math.round(md.expectedDisplayTime - t0)]); if (fr.length < 30 && !v.paused) v.requestVideoFrameCallback(cb); };
      if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(cb);
      P.toggle();
      const end = performance.now() + 1500;
      while (performance.now() < end) {
        const st = M.state();
        const head = parseFloat(document.querySelector("#track .head").style.left) || 0;
        ct.push([Math.round(performance.now() - t0), +(v.currentTime - ct0).toFixed(3), st.drift, document.querySelector("#time").textContent, +(head / 100 * dur - ct0).toFixed(3)]);
        await new Promise((r) => requestAnimationFrame(r));
      }
      P.toggle();
      await sleep(900);
      out.push({ k, seek: k % 2 === 1, ct0: +ct0.toFixed(3), shown0, ct: ct.filter((_, i) => i % 3 === 0).slice(0, 24), fr: fr.slice(0, 14), starts, sets });
    }
  } finally {
    delete v.currentTime;
    AudioBufferSourceNode.prototype.start = startProto;
    running = false;
  }
  P.seekFrame(from);
  await api("POST", "/api/log", { client: clientId, ua: navigator.userAgent, selftest: { state: M.state(), together: !!S.together, rate: S.rate, item: P.item() && P.item().n, out } }).catch(() => {});
}
