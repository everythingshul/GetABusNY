// Outbound integrations: email (Brevo or Resend), texts (SimpleSender), Stripe (REST), all optional.
import crypto from 'node:crypto';
import { db, run, now, getSetting, all, one, insert, update, cardFee, testCtx } from './db.js';

export const env = (k, d = '') => process.env[k] ?? d;
export const BASE_URL = () => env('BASE_URL', `http://localhost:${env('PORT', '3000')}`).replace(/\/$/, '');
export const status = () => ({
  stripe: !!env('STRIPE_SECRET_KEY'),
  stripe_webhook: !!env('STRIPE_WEBHOOK_SECRET'),
  email: !!(env('BREVO_API_KEY') || env('RESEND_API_KEY')),
  email_provider: env('BREVO_API_KEY') ? 'Brevo' : env('RESEND_API_KEY') ? 'Resend' : '',
  maps: !!env('GOOGLE_MAPS_API_KEY'),
  sms: !!(env('SMS_API_BASE') && env('SMS_API_KEY')),
  here: !!env('HERE_API_KEY'),
  chesky: !!env('CHESKY_API_KEY'),
});

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const money = (c) => (Number(c || 0) / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

/** Absolute, public address of the logo. A localhost address cannot load in anyone's inbox. */
const LOGO_URL = () => { const b = BASE_URL(); return `${/localhost|127\.0\.0\.1/.test(b) ? (process.env.RENDER_EXTERNAL_URL || 'https://getabusny.com') : b}/img/logo.png`; };
/** The signature from Settings, as email-safe HTML (line breaks kept, web and email addresses made clickable). */
export function signatureHtml() {
  const raw = String(getSetting('email_signature') || '').trim(); if (!raw) return '';
  const h = esc(raw).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" style="color:#0078c0">$1</a>').replace(/([\w.+-]+@[\w-]+\.[\w.-]+\w)/g, (m, e, off, str) => (str.slice(Math.max(0, off - 6), off).includes('href') || str[off - 1] === '>' ? m : `<a href="mailto:${e}" style="color:#0078c0">${e}</a>`)).replace(/\r?\n/g, '<br>');
  return `<p style="margin:26px 0 0;padding-top:14px;border-top:1px solid #dfe6ec;font-size:14px;line-height:1.5;color:#10222f">${h}</p>`;
}
export function emailShell(title, bodyHtml, cta, { nosig = false } = {}) {
  const biz = esc(getSetting('business_name'));
  return `<!doctype html><html><body style="margin:0;background:#eef3f7;font-family:Arial,Helvetica,sans-serif;color:#10222f">
<table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
<table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;background:#fff;border-radius:10px;overflow:hidden">
<tr><td style="padding:20px 28px;border-bottom:4px solid #94bf33"><img src="${LOGO_URL()}" alt="${biz}" width="190" height="44" style="display:block;border:0;height:44px;width:auto;max-width:190px"></td></tr>
<tr><td style="padding:28px;font-size:15px;line-height:1.55"><h2 style="margin:0 0 14px;font-size:20px">${esc(title)}</h2>${bodyHtml}
${cta ? `<p style="margin:24px 0 6px"><a href="${cta.url}" style="background:#0078c0;color:#fff;text-decoration:none;padding:12px 22px;border-radius:6px;font-weight:bold;display:inline-block">${esc(cta.label)}</a></p>` : ''}${nosig ? '' : signatureHtml()}
</td></tr>
<tr><td style="padding:16px 28px;background:#10222f;color:#b8c7d3;font-size:12px">${biz} &middot; ${esc(getSetting('phone'))} &middot; ${esc(getSetting('email'))}</td></tr>
</table></td></tr></table></body></html>`;
}

function parseFrom(from) {
  const m = /^(.*)<(.+)>$/.exec(from.trim());
  return m ? { name: m[1].trim().replace(/^"|"$/g, ''), email: m[2].trim() } : { name: getSetting('business_name'), email: from.trim() };
}
/** Who emails come from. EMAIL_FROM_NAME sets the display name; the address comes from EMAIL_FROM, the email_from setting, or the public email. */
export function emailSender() {
  const base = parseFrom(env('EMAIL_FROM') || getSetting('email_from') || `${getSetting('business_name')} <${getSetting('email') || 'onboarding@resend.dev'}>`);
  const name = (env('EMAIL_FROM_NAME') || base.name || getSetting('business_name') || '').replace(/[\r\n<>"]/g, '').trim();
  return { name, email: base.email };
}
/** attachments: [{ filename, content: Buffer, type }] */
/** Pull valid, unique email addresses out of a list or a comma/space separated string. */
export function cleanEmails(v) {
  const arr = Array.isArray(v) ? v : String(v || '').split(/[,;\s]+/);
  const out = []; for (const x of arr) { const e = String(x || '').trim().toLowerCase(); if (/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]{2,}$/.test(e) && !out.includes(e)) out.push(e); }
  return out.slice(0, 10);
}
/** Who gets an email: the customer plus any extra addresses, or (one time copy) only the address given. */
export function mailPlan(primary, o = {}) {
  const raw = String(Array.isArray(o.only_to) ? o.only_to.join(',') : o.only_to || '').trim();
  if (raw) { const only = cleanEmails(raw); if (!only.length) throw Object.assign(new Error('That email address does not look right.'), { status: 400 }); return { to: only, one_time: true }; }
  const extras = cleanEmails(o.extra_to), bad = (Array.isArray(o.extra_to) ? o.extra_to : String(o.extra_to || '').split(/[,;\s]+/)).filter(Boolean).length - extras.length;
  if (bad > 0) throw Object.assign(new Error('One of the extra email addresses does not look right.'), { status: 400 });
  return { to: [...new Set([...(primary ? [String(primary).toLowerCase()] : []), ...extras])], one_time: false };
}
export async function sendEach(list, subject, html, opts) { let r = { ok: false, error: 'no recipient' }; for (const to of testCtx.getStore() ? list.slice(0, 1) : list) r = await sendEmail(to, subject, html, opts); return r; } // a test goes to you once, however many people the real send would reach
export async function sendEmail(to, subject, html, { replyTo, attachments = [], kind } = {}) {
  const T = testCtx.getStore();
  if (T) { const orig = to; to = T.to; subject = `[TEST] ${subject}`; T.sent++; html = String(html).replace(/<body[^>]*>/i, (m) => `${m}<div style="background:#fff3cd;border:1px solid #e6c200;color:#5a4a00;font:13px Arial,sans-serif;padding:8px 12px;text-align:center">TEST ONLY. This is what ${esc(orig || 'the customer')} would receive. Nothing was marked as sent.</div>`); }
  if (!to) return { ok: false, error: 'no recipient' };
  const sender = emailSender(), from = `${sender.name} <${sender.email}>`;
  const reply = replyTo || getSetting('email') || undefined;
  let st = 'logged', err = null;
  try {
    if (env('BREVO_API_KEY')) {
      const r = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST', headers: { 'api-key': env('BREVO_API_KEY'), 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ sender, to: [{ email: to }], subject, htmlContent: html, replyTo: reply ? { email: reply } : undefined, attachment: attachments.length ? attachments.map((a) => ({ name: a.filename, content: Buffer.from(a.content).toString('base64') })) : undefined }),
      });
      if (r.ok) st = 'sent'; else { st = 'failed'; err = (await r.text()).slice(0, 300); }
    } else if (env('RESEND_API_KEY')) {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST', headers: { Authorization: `Bearer ${env('RESEND_API_KEY')}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from, to: [to], subject, html, reply_to: reply, attachments: attachments.length ? attachments.map((a) => ({ filename: a.filename, content: Buffer.from(a.content).toString('base64') })) : undefined }),
      });
      if (r.ok) st = 'sent'; else { st = 'failed'; err = (await r.text()).slice(0, 300); }
    }
  } catch (e) { st = 'failed'; err = e.message; }
  if (T) T.results.push({ ok: st !== 'failed', status: st, error: err });
  // test emails are written to the sent log too (a normal write would be skipped), so you can see whether they went out
  (T ? (sql, ...a) => db.prepare(sql).run(...a) : run)('INSERT INTO outbox(to_addr,subject,html,status,error,created_at,kind,from_addr,provider,attachments) VALUES(?,?,?,?,?,?,?,?,?,?)', to, subject, html, st, err, now(), T ? 'test' : kind || 'customer', from, env('BREVO_API_KEY') ? 'Brevo' : env('RESEND_API_KEY') ? 'Resend' : 'not sent (no provider)', attachments.map((a) => a.filename).join(', ') || null);
  return { ok: st !== 'failed', status: st, error: err };
}

// ---------- Text messages: SimpleSender REST API ----------
// POST {SMS_API_BASE}/v1/messages/send  { to: <10 digits>, message }  with a Bearer key.
// The account has one dedicated sending number, so there is no "from". A 2xx counts as accepted.
export const smsConfigured = () => !!(env('SMS_API_BASE') && env('SMS_API_KEY'));
const tenDigits = (p) => String(p || '').replace(/\D/g, '').replace(/^1(\d{10})$/, '$1');
export async function smsRaw(to, body) {
  if (testCtx.getStore()) { const r = await sendEmail(null, 'Test text message', emailShell('Test text message', `<p>This text would go to <b>${esc(to)}</b>:</p><pre style="white-space:pre-wrap;font:15px Arial,sans-serif;background:#f1f5f8;border-radius:10px;padding:14px">${esc(body)}</pre>`, null, { nosig: true })); return { ok: r.ok, error: r.error }; }
  if (!smsConfigured()) return { ok: false, error: 'SMS not configured' };
  try {
    const r = await fetch(`${env('SMS_API_BASE').replace(/\/$/, '')}/v1/messages/send`, {
      method: 'POST', headers: { Authorization: `Bearer ${env('SMS_API_KEY')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: tenDigits(to), message: body }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j?.status === 'failed' || j?.success === false || j?.error) return { ok: false, error: String(j?.error || j?.message || `SMS send failed (${r.status})`).slice(0, 200) };
    return { ok: true, id: j?.id != null ? String(j.id) : j?.message_id || null };
  } catch (e) { return { ok: false, error: e.message }; }
}
/** Send and record in the sent-messages log. meta: { kind, customer_id, trip_id } */
export async function sendSMS(to, body, meta = {}) {
  const id = insert('sms_log', { to_phone: to, body: String(body).slice(0, 1000), kind: meta.kind || 'manual', status: 'sending', customer_id: meta.customer_id || null, trip_id: meta.trip_id || null, direction: 'out', created_at: now() });
  const r = await smsRaw(to, body);
  update('sms_log', id, { status: r.ok ? 'sent' : 'failed', error: r.error || null, provider_id: r.id || null, sent_at: now() });
  return r;
}

// ---------- Admin notifications: each admin picks events, by email and/or text ----------
export const NOTIFY_EVENTS = [
  { key: 'new_lead', label: 'New quote request', email: true, sms: false },
  { key: 'quote_accepted', label: 'Quote accepted and signed', email: true, sms: false },
  { key: 'quote_declined', label: 'Quote declined', email: true, sms: false },
  { key: 'contract_signed', label: 'Agreement signed', email: true, sms: false },
  { key: 'payment', label: 'Payment received', email: true, sms: false },
  { key: 'hold', label: 'Card hold placed', email: true, sms: false },
  { key: 'payment_failed', label: 'Card payment failed', email: true, sms: false },
  { key: 'chargeback', label: 'Chargeback opened', email: true, sms: false },
  { key: 'insurance', label: 'Operator insurance expiring or expired', email: true, sms: false },
  { key: 'vendor_reply', label: 'Vendor replied to a price request', email: true, sms: false },
  { key: 'message', label: 'Contact form or quote question', email: true, sms: false },
  { key: 'chat', label: 'Website chat needs a person', email: true, sms: false },
  { key: 'sms_reply', label: 'Customer replied to a text', email: false, sms: false },
  { key: 'driver_activity', label: 'Driver activity: every status update, note, call and text from the driver page', email: false, sms: true },
  { key: 'general', label: 'Other alerts', email: true, sms: false },
];
export function adminPrefs(u) {
  let saved = {}; try { saved = JSON.parse(u.notify_prefs || '{}'); } catch {}
  return Object.fromEntries(NOTIFY_EVENTS.map((e) => [e.key, { email: saved[e.key]?.email ?? e.email, sms: saved[e.key]?.sms ?? e.sms }]));
}
export async function notifyOwner(subject, text, event = 'general') {
  if (testCtx.getStore()) return;
  const users = all('SELECT * FROM users');
  // If an alerts address is set in Settings, every alert email goes there once, instead of to each admin's own email.
  const extra = String(getSetting('notify_email') || '').trim();
  let wantEmail = false;
  const html = emailShell(subject, `<p>${esc(text).replace(/\n/g, '<br>')}</p>`, { label: 'Open admin', url: `${BASE_URL()}/admin` }, { nosig: true });
  for (const u of users) {
    const p = adminPrefs(u)[event] || adminPrefs(u).general;
    if (p.email && u.email) { if (extra) wantEmail = true; else await sendEmail(u.email, subject, html, { kind: 'admin_alert' }); }
    if (p.sms && u.phone) await sendSMS(u.phone, `${subject}\n${String(text).replace(/\s+/g, ' ').slice(0, 220)}\n${BASE_URL()}/admin`, { kind: 'admin_alert' });
  }
  if (extra && wantEmail) await sendEmail(extra, subject, html, { kind: 'admin_alert' });
}

// ---------- Stripe (REST, no SDK) ----------
function form(obj, prefix = '', out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}[${k}]` : k;
    if (v && typeof v === 'object') form(v, key, out); else if (v !== undefined && v !== null) out.append(key, String(v));
  }
  return out;
}
async function stripe(path, body) {
  const key = env('STRIPE_SECRET_KEY');
  if (!key) throw new Error('Stripe is not configured (set STRIPE_SECRET_KEY).');
  const r = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body ? form(body) : undefined,
  });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error?.message || 'Stripe error');
  return j;
}

export const CARD_CONSENT = () => `I authorize ${getSetting('business_name')} to charge this card for the balance of my trip and for extras I agreed to, such as overtime and gratuity.`;
export async function stripeCustomerFor({ id, name, email, phone, stripe_customer_id }) {
  if (stripe_customer_id) return stripe_customer_id;
  const c = await stripe('customers', { name: name || undefined, email: email || undefined, phone: phone || undefined, metadata: { customer_id: id } });
  run('UPDATE customers SET stripe_customer_id=? WHERE id=?', c.id, id);
  return c.id;
}
/** Saves a card without charging it, using card fields on our own page. */
export async function createSetupIntent({ customer_id, stripeCustomer }) {
  return stripe('setup_intents', { customer: stripeCustomer, payment_method_types: { 0: 'card' }, usage: 'off_session', metadata: { customer_id } });
}
export const getSetupIntent = (id) => stripe(`setup_intents/${encodeURIComponent(id)}`);
/** A card payment or hold taken with Stripe's secure card field, on our own pages (the customer's or the staff's). The card number never reaches this server. */
export async function createTerminalIntent({ invoice, amount_cents, fee_cents = 0, hold = false, stripeCustomer, saveCard = false, via = 'staff' }) {
  const total = hold ? amount_cents : amount_cents + fee_cents;
  return stripe('payment_intents', {
    amount: total, currency: 'usd', payment_method_types: { 0: 'card' },
    ...(hold ? { capture_method: 'manual' } : {}), ...(stripeCustomer ? { customer: stripeCustomer } : {}), ...(saveCard ? { setup_future_usage: 'off_session' } : {}),
    description: `${getSetting('business_name')} invoice ${invoice.number}${hold ? ' (card hold)' : ''}`,
    metadata: { invoice_id: invoice.id, invoice_number: invoice.number, customer_id: invoice.customer_id, terminal: '1', via, ...(hold ? { mode: 'auth' } : {}), ...(!hold && fee_cents ? { fee_cents } : {}), ...(saveCard ? { save_card: '1' } : {}) },
  });
}
export const getPaymentIntent = (id) => stripe(`payment_intents/${encodeURIComponent(id)}`);
export const getPaymentMethod = (id) => stripe(`payment_methods/${encodeURIComponent(id)}`);
export const detachPaymentMethod = (id) => stripe(`payment_methods/${encodeURIComponent(id)}/detach`, {});
/** Charge a saved card with the customer not present. Throws a plain message if the bank wants the customer to confirm. */
export async function chargeSaved({ customer, pm, amount_cents, invoice }) {
  try {
    return await stripe('payment_intents', { amount: amount_cents, currency: 'usd', customer, payment_method: pm, off_session: 'true', confirm: 'true', description: `${getSetting('business_name')} invoice ${invoice.number}`, metadata: { invoice_id: invoice.id, invoice_number: invoice.number, mode: 'saved_card' } });
  } catch (e) {
    if (/authentication|requires_action|authenticate/i.test(e.message)) throw new Error('The bank wants the customer to confirm this charge. Send them a payment link instead.');
    throw e;
  }
}
export async function capturePayment(payment_intent, amount_cents) { return stripe(`payment_intents/${encodeURIComponent(payment_intent)}/capture`, amount_cents ? { amount_to_capture: amount_cents } : {}); }
export async function cancelPayment(payment_intent) { return stripe(`payment_intents/${encodeURIComponent(payment_intent)}/cancel`, {}); }
export async function refundPayment(payment_intent, amount_cents) {
  return stripe('refunds', { payment_intent, amount: amount_cents });
}

/** Verify Stripe-Signature header against the raw request body. */
export function verifyStripe(raw, header, secret, tolerance = 300) {
  if (!header || !secret) return false;
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=')));
  const sigs = header.split(',').filter((p) => p.startsWith('v1=')).map((p) => p.slice(3));
  const t = parts.t;
  if (!t || Math.abs(Date.now() / 1000 - Number(t)) > tolerance) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  return sigs.some((s) => s.length === expected.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expected)));
}

// ---------- Google Maps (Places API New + Routes), server-side so one key does it all ----------
const MAPS = () => env('GOOGLE_MAPS_API_KEY');
export async function placesAutocomplete(input, sessionToken) {
  if (!MAPS()) return [];
  const r = await fetch('https://places.googleapis.com/v1/places:autocomplete', {
    method: 'POST', headers: { 'content-type': 'application/json', 'X-Goog-Api-Key': MAPS() },
    body: JSON.stringify({ input, sessionToken, languageCode: 'en', locationBias: { circle: { center: { latitude: 40.7128, longitude: -74.006 }, radius: 50000 } } }),
  });
  if (!r.ok) throw new Error('Places autocomplete failed');
  const j = await r.json();
  return (j.suggestions || []).filter((s) => s.placePrediction).slice(0, 6).map((s) => ({ place_id: s.placePrediction.placeId, text: s.placePrediction.text?.text, main: s.placePrediction.structuredFormat?.mainText?.text, secondary: s.placePrediction.structuredFormat?.secondaryText?.text }));
}
export async function placeDetails(placeId, sessionToken) {
  if (!MAPS()) throw new Error('Maps not configured');
  const r = await fetch(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}?sessionToken=${encodeURIComponent(sessionToken || '')}`, { headers: { 'X-Goog-Api-Key': MAPS(), 'X-Goog-FieldMask': 'id,formattedAddress,location' } });
  if (!r.ok) throw new Error('Place lookup failed');
  const j = await r.json();
  return { place_id: j.id, address: j.formattedAddress, lat: j.location?.latitude, lng: j.location?.longitude };
}
/**
 * Drive distance and time through an ordered list of stops. Never prices anything.
 * Buses (coach, party bus, trolley, double decker) use HERE "privateBus" routing, which avoids roads closed to buses
 * (parkways, low bridges, weight limits) using the vehicle size from Settings. Limos, sprinters and cars use normal car routing.
 * Without a HERE key it falls back to Google, which is NOT bus aware, and says so.
 */
const hereCoord = async (s) => {
  if (s.lat && s.lng) return `${s.lat},${s.lng}`;
  const r = await fetch(`https://geocode.search.hereapi.com/v1/geocode?limit=1&q=${encodeURIComponent(s.address)}&apiKey=${env('HERE_API_KEY')}`);
  const j = r.ok ? await r.json() : null;
  const p = j?.items?.[0]?.position;
  if (!p) throw new Error(`Could not find "${s.address}" on the map. Pick it from the address suggestions.`);
  return `${p.lat},${p.lng}`;
};
export async function routeEstimate(stops, { bus = true, departAtUtc } = {}) {
  const pts = stops.filter((s) => s.address || (s.lat && s.lng));
  if (pts.length < 2) throw new Error('Add at least two stops first.');
  if (env('HERE_API_KEY')) {
    const co = [];
    for (const p of pts) co.push(await hereCoord(p));
    const run = async (mode) => {
      const q = new URLSearchParams({ transportMode: mode, origin: co[0], destination: co[co.length - 1], return: 'summary', apiKey: env('HERE_API_KEY') });
      co.slice(1, -1).forEach((c) => q.append('via', c));
      if (departAtUtc) q.set('departureTime', departAtUtc);
      if (mode === 'privateBus') {
        q.set('vehicle[height]', getSetting('bus_height_cm') || '370'); q.set('vehicle[width]', getSetting('bus_width_cm') || '260');
        q.set('vehicle[length]', getSetting('bus_length_cm') || '1370'); q.set('vehicle[grossWeight]', getSetting('bus_weight_kg') || '18000');
      }
      const r = await fetch(`https://router.hereapi.com/v8/routes?${q}`);
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.routes?.[0]) throw new Error(j.title || j.error_description || (mode === 'car' ? 'No car route found.' : 'No route found for a bus between these stops.'));
      const legs = j.routes[0].sections.map((sec, i) => ({ from: pts[i].address, to: pts[i + 1].address, miles: Math.round((sec.summary.length / 1609.344) * 10) / 10, minutes: Math.round(sec.summary.duration / 60) }));
      return { miles: Math.round(legs.reduce((a, l) => a + l.miles, 0) * 10) / 10, minutes: legs.reduce((a, l) => a + l.minutes, 0), legs };
    };
    if (!bus) { const c = await run('car'); return { provider: 'HERE', bus_aware: false, mode: 'car', ...c }; }
    // For a bus, also price out the same trip as a car so the dispatcher can see what the bus restrictions cost.
    const [b, c] = await Promise.all([run('privateBus'), run('car').catch(() => null)]);
    const out = { provider: 'HERE', bus_aware: true, mode: 'bus', ...b };
    if (c) out.car = { ...c, extra_minutes: b.minutes - c.minutes, extra_miles: Math.round((b.miles - c.miles) * 10) / 10 };
    return out;
  }
  if (!MAPS()) throw new Error('Routing is not configured. Add HERE_API_KEY (bus routing) or GOOGLE_MAPS_API_KEY.');
  const wp = (s) => (s.lat && s.lng ? { location: { latLng: { latitude: s.lat, longitude: s.lng } } } : { address: s.address });
  const r = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
    method: 'POST', headers: { 'content-type': 'application/json', 'X-Goog-Api-Key': MAPS(), 'X-Goog-FieldMask': 'routes.distanceMeters,routes.duration,routes.legs.distanceMeters,routes.legs.duration' },
    body: JSON.stringify({ origin: wp(pts[0]), destination: wp(pts[pts.length - 1]), intermediates: pts.slice(1, -1).map(wp), travelMode: 'DRIVE' }),
  });
  if (!r.ok) throw new Error('Route lookup failed');
  const rt = (await r.json()).routes?.[0];
  if (!rt) throw new Error('No route found');
  const sec = (d) => Number(String(d || '0s').replace('s', ''));
  const legs = (rt.legs || []).map((l, i) => ({ from: pts[i].address, to: pts[i + 1].address, miles: Math.round((l.distanceMeters / 1609.344) * 10) / 10, minutes: Math.round(sec(l.duration) / 60) }));
  return { provider: 'Google', bus_aware: false, mode: 'car', miles: Math.round((rt.distanceMeters / 1609.344) * 10) / 10, minutes: Math.round(sec(rt.duration) / 60), legs, warning: 'This route is for a car. It may use parkways or roads that buses are not allowed on. Add a HERE key for bus-safe routing.' };
}

// ---------- FMCSA (the data behind SAFER Web). Free key: mobile.fmcsa.dot.gov, QCMobile API. ----------
// Gives operating authority, out-of-service status, safety rating and whether liability insurance is on file and for how much.
// It does NOT give the policy expiry date, so expiry stays a manual entry taken from the certificate.
export const saferLinks = (dot) => ({
  snapshot: `https://safer.fmcsa.dot.gov/query.asp?searchtype=ANY&query_type=queryCarrierSnapshot&query_param=USDOT&query_string=${encodeURIComponent(dot || '')}`,
  insurance: `https://li-public.fmcsa.dot.gov/LIVIEW/pkg_carrquery.prc_carrlist?n_dotno=${encodeURIComponent(dot || '')}&s_prefix=MC&n_docketno=&s_legalname=&s_dbaname=&s_state=`,
});
export async function fmcsaLookup(dot) {
  const key = env('FMCSA_WEBKEY');
  if (!key) throw new Error('FMCSA lookups are not set up. Add FMCSA_WEBKEY, or use the SAFER links and enter what you see by hand.');
  dot = String(dot || '').replace(/\D/g, '');
  if (!dot) throw new Error('Enter the operator\'s USDOT number first.');
  const r = await fetch(`https://mobile.fmcsa.dot.gov/qc/services/carriers/${dot}?webKey=${encodeURIComponent(key)}`);
  if (!r.ok) throw new Error(r.status === 403 ? 'FMCSA rejected the key.' : 'FMCSA could not be reached. Try again, or use the SAFER links.');
  const j = await r.json().catch(() => ({}));
  const c = j?.content?.carrier;
  if (!c) throw new Error('FMCSA has no carrier with that USDOT number.');
  const yes = (v) => String(v || '').toUpperCase().startsWith('Y');
  const s = {
    name: c.legalName || c.dbaName || '', dba: c.dbaName || '', dot, allowed: yes(c.allowedToOperate), status: c.statusCode || '',
    common_authority: c.commonAuthorityStatus || '', contract_authority: c.contractAuthorityStatus || '', broker_authority: c.brokerAuthorityStatus || '',
    // FMCSA reports these in thousands of dollars (5000 means $5,000,000, the minimum for a bus carrying 16 or more).
    bipd_required: (Number(c.bipdRequiredAmount) || 0) * 1000, bipd_on_file: (Number(c.bipdInsuranceOnFile) || 0) * 1000,
    safety_rating: c.safetyRating || '', safety_rating_date: c.safetyRatingDate || '', oos_date: c.oosDate || '', power_units: c.totalPowerUnits ?? null, drivers: c.totalDrivers ?? null,
  };
  s.problems = [];
  if (!s.allowed) s.problems.push('FMCSA does not show this carrier as allowed to operate.');
  if (s.oos_date) s.problems.push(`Out of service order dated ${s.oos_date}.`);
  if (s.bipd_required && s.bipd_on_file < s.bipd_required) s.problems.push(`Liability insurance on file ($${s.bipd_on_file.toLocaleString()}) is below the required $${s.bipd_required.toLocaleString()}.`);
  if (/unsatisfactory/i.test(s.safety_rating)) s.problems.push('Safety rating is Unsatisfactory.');
  return s;
}
