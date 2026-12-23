// Anti-bot check for every form. A small puzzle is solved in the background while the person fills the form in,
// then sent with the submission. Nothing to click, nothing to read.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const enc = new TextEncoder();
const zeroBits = (u8) => { let n = 0; for (const byte of u8) { if (byte === 0) { n += 8; continue; } n += Math.clz32(byte) - 24; break; } return n; };
async function solve(ch) {
  if (!window.crypto?.subtle) throw new Error('This browser cannot run the security check. Please use a current browser over https.');
  for (let base = 0; ; base += 256) {
    const hs = await Promise.all(Array.from({ length: 256 }, (_, i) => crypto.subtle.digest('SHA-256', enc.encode(`${ch.c}.${ch.t}.${base + i}`))));
    for (let i = 0; i < hs.length; i++) if (zeroBits(new Uint8Array(hs[i])) >= ch.b) return base + i;
  }
}
async function make() {
  const started = Date.now();
  const r = await fetch('/api/public/human'); if (!r.ok) throw new Error('Could not start the security check. Please try again.');
  const ch = await r.json();
  const nonce = await solve(ch);
  return { token: [ch.c, ch.t, ch.b, nonce, ch.s].join('.'), started };
}
let slot = null;
/** Start solving now (called when a form is touched), so the token is ready by the time it is sent. */
export function warmHuman() { if (!slot) { slot = make(); slot.catch(() => { slot = null; }); } return slot; }
/** Headers to send with a submission. A token is used once; the next one starts solving straight away. */
export async function humanHeaders() {
  const p = await warmHuman(); slot = null;
  const wait = 2600 - (Date.now() - p.started); // a token is only good a couple of seconds after it was issued
  if (wait > 0) await sleep(wait);
  return { 'x-human': p.token };
}
if (typeof document !== 'undefined') ['focusin', 'pointerdown', 'keydown'].forEach((ev) => document.addEventListener(ev, () => { if (document.querySelector('form')) warmHuman().catch(() => {}); }, { once: true, passive: true }));
