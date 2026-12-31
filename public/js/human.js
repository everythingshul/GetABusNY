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
  const h = { 'x-human': p.token };
  if (tsToken) { h['x-turnstile'] = tsToken; tsToken = null; try { window.turnstile?.reset(tsWidget); } catch { /* the widget is gone */ } } // Cloudflare answers are single use too
  if (document.querySelector('.hbox.ok')) setTimeout(() => warmHuman().catch(() => {}), 50); // the next submission is ready
  return h;
}

// ---------- the visible box ----------
// Every form on the site gets an "I'm not a robot" box that has to be ticked before it can be sent. Ticking it starts the check
// (Cloudflare's, when its keys are set, plus the built-in puzzle); the form is blocked until the box says Verified.
let tsCfg, tsToken = null, tsWidget = null;
const loadCfg = () => (tsCfg ||= fetch('/api/public/config').then((r) => r.json()).catch(() => ({})));
let tsScript;
const loadTurnstile = () => (tsScript ||= new Promise((ok, no) => { if (window.turnstile) return ok(); const s = document.createElement('script'); s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'; s.async = true; s.onload = ok; s.onerror = () => no(new Error('Could not load the check.')); document.head.append(s); }));
function css() {
  if (document.getElementById('hbox-css')) return;
  const st = document.createElement('style'); st.id = 'hbox-css';
  st.textContent = `.hbox{display:flex;align-items:center;gap:12px;flex-wrap:wrap;border:1.5px solid #cfdbe3;border-radius:12px;padding:13px 16px;background:#f7fafc;margin:14px 0;font-weight:600;color:#10222f;max-width:420px}
.hbox label{display:flex;align-items:center;gap:12px;margin:0;cursor:pointer;font-weight:600;flex:1;min-width:190px}.hbox input[type=checkbox]{width:26px;height:26px;min-height:0;margin:0;accent-color:#5f8014;flex:none;cursor:pointer}
.hbox .hs{font-size:.82rem;font-weight:600;color:#5b6b78;display:inline-flex;align-items:center;gap:6px}.hbox.busy .hs:before{content:'';width:14px;height:14px;border:2.5px solid #cfdbe3;border-top-color:#0078c0;border-radius:50%;animation:hspin .7s linear infinite}
.hbox.ok{border-color:#94bf33;background:#f1f8e2}.hbox.ok label,.hbox.ok input{pointer-events:none}.hbox.ok .hs{color:#3d6a0b}.hbox.bad{border-color:#c0392b;background:#fdf1ef}.hbox.bad .hs{color:#c0392b}.hbox .ts{width:100%}
@keyframes hspin{to{transform:rotate(360deg)}}@media(prefers-reduced-motion:reduce){.hbox.busy .hs:before{animation:none}}`;
  document.head.append(st);
}
/** Put the box into a form, just above its send button. */
export function protectForm(form) {
  if (!form || form._hbox || (form.getAttribute('method') || '').toLowerCase() === 'get' || form.hasAttribute('data-nohuman') || form.closest('#chesky-root')) return;
  css();
  const box = document.createElement('div'); box.className = 'hbox';
  box.innerHTML = '<label><input type="checkbox" required> <span>I\'m not a robot</span></label><span class="hs" role="status" aria-live="polite"></span>';
  form._hbox = box; form.dataset.human = 'no';
  const btn = [...form.querySelectorAll('button')].reverse().find((b) => !b.type || b.type === 'submit') || form.lastElementChild;
  (btn ? btn.parentNode : form).insertBefore(box, btn || null);
  const chk = box.querySelector('input'), stat = box.querySelector('.hs');
  const set = (state, msg) => { box.className = 'hbox' + (state ? ' ' + state : ''); stat.textContent = msg || ''; form.dataset.human = state === 'ok' ? 'ok' : 'no'; };
  chk.addEventListener('change', async () => {
    if (!chk.checked) { set('', ''); return; }
    // a tick from a script is not a person
    set('busy', 'Checking...'); chk.disabled = true;
    try {
      const cfg = await loadCfg();
      if (cfg.turnstile_site_key) {
        await loadTurnstile();
        let holder = box.querySelector('.ts'); if (!holder) { holder = document.createElement('div'); holder.className = 'ts'; box.append(holder); }
        await new Promise((ok, no) => { tsWidget = window.turnstile.render(holder, { sitekey: cfg.turnstile_site_key, callback: (t) => { tsToken = t; ok(); }, 'error-callback': () => no(new Error('The check failed.')), 'expired-callback': () => { tsToken = null; set('', ''); chk.checked = false; chk.disabled = false; } }); });
      }
      const p = await warmHuman(); const wait = 2600 - (Date.now() - p.started); if (wait > 0) await sleep(wait);
      chk.disabled = false; set('ok', 'Verified'); // stays ticked, and cannot be unticked
    } catch (e) { slot = null; chk.checked = false; chk.disabled = false; set('bad', 'Could not verify. Try again.'); }
  });
  // nothing goes out until the box says Verified
  form.addEventListener('submit', (e) => {
    if (form.dataset.human === 'ok') return;
    e.preventDefault(); e.stopImmediatePropagation();
    set(chk.checked ? 'busy' : 'bad', chk.checked ? 'Checking...' : 'Please tick the box to continue.');
    if (!chk.checked) chk.focus();
  }, true);
}
export function protectAll() { document.querySelectorAll('form').forEach(protectForm); }
if (typeof document !== 'undefined') { if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', protectAll); else protectAll(); }

if (typeof document !== 'undefined') ['focusin', 'pointerdown', 'keydown'].forEach((ev) => document.addEventListener(ev, () => { if (document.querySelector('form')) warmHuman().catch(() => {}); }, { once: true, passive: true }));
