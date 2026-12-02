// Pult: záznamník přehrávání pro ladění. Drží v paměti posledních pár set událostí videa (start, pauza, skok,
// čekání na data, díry mezi snímky, starty stemů). Povel `trace` ze serveru je z nativní aplikace na Macu
// zapíše do debug.log: když přehrávání někde zlobí, je vidět, co se v té chvíli opravdu dělo.
import { api, clientId } from "./core.js";

const ring = [];
export function note(...a) {
  ring.push([Math.round(performance.now()), ...a]);
  if (ring.length > 700) ring.splice(0, 200);
}
export function init(vid) {
  for (const e of ["play", "playing", "pause", "waiting", "stalled", "seeking", "seeked", "ratechange", "volumechange", "emptied", "loadeddata", "ended", "error"])
    vid.addEventListener(e, () => note(e, +vid.currentTime.toFixed(3), vid.muted ? "ztlumeno" : "zvuk", +vid.volume.toFixed(2)));
  if (!vid.requestVideoFrameCallback) return;
  // díra mezi zobrazenými snímky nebo skok času videa proti času zobrazení = viditelné škubnutí
  let last = null;
  vid.addEventListener("play", () => { last = null; });
  vid.addEventListener("seeking", () => { last = null; });
  const cb = (now, md) => {
    const t = md.expectedDisplayTime || now;
    if (last && !vid.paused) {
      const gap = t - last.t, jump = (md.mediaTime - last.m) * 1000 / (vid.playbackRate || 1) - gap;
      if (gap > 70 || Math.abs(jump) > 40) note("snímky", "mezera", Math.round(gap), "skok", Math.round(jump), +md.mediaTime.toFixed(3));
    }
    last = { t, m: md.mediaTime };
    vid.requestVideoFrameCallback(cb);
  };
  vid.requestVideoFrameCallback(cb);
}
export function dump(extra) {
  return api("POST", "/api/log", { client: clientId, ua: navigator.userAgent, trace: { now: Math.round(performance.now()), at: new Date().toISOString(), ...extra, ring } }).catch(() => {});
}
