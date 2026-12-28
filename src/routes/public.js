import express from 'express';
import { customerItinerary, finalDropoff, normItinerary, cleanBuses, cleanMoreTrips, busSummary } from '../itinerary.js';
import { localDate, all, one, run, update, insert, now, getSetting, getJSON, parse, log, cardFeeText, cardFee } from '../db.js';
import { limit, signLink, linkOk } from '../auth.js';
import { requireHuman, issueChallenge } from '../human.js';
import { quotePdf } from '../ledger.js';
import { saveCardFromPayment, saveCardFromSetup } from '../cards.js';
import { createRequest, acceptQuote, recordPayment, invoiceBalance, recalcInvoice, runFollowups, recordAuthorization, recordTerminalIntent, markCaptured, markReleased, handleInboundText } from '../services.js';
import { CARD_CONSENT, createTerminalIntent, createSetupIntent, getPaymentIntent, getSetupIntent, stripeCustomerFor, verifyStripe, env, status as integ, notifyOwner, money } from '../integrations.js';
import fs from 'node:fs';
import { publicOverrides } from '../content.js';
import { applyStripeEvent } from '../stripe-events.js';
import { placesAutocomplete, placeDetails } from '../integrations.js';
import { contractView, signContract, createContract, contractPdfPath, customerTripIcs, trackView } from '../extras.js';

export const pub = express.Router();
const today = () => localDate();
const fail = (res, code, msg) => res.status(code).json({ error: msg });

pub.get('/config', (req, res) => {
  res.json({
    texts: publicOverrides(),
    business_name: getSetting('business_name'), timezone: getSetting('timezone') || 'America/New_York', phone: getSetting('phone'), email: getSetting('email'), address: getSetting('address'),
    service_area: getSetting('service_area'), hours: getJSON('hours', []), socials: getJSON('socials', {}),
    require_signature: getSetting('require_signature') === '1',
    turnstile_site_key: process.env.TURNSTILE_SECRET_KEY ? process.env.TURNSTILE_SITE_KEY || null : null,
    chesky: getSetting('chesky_public') === '1', chesky_name: getSetting('chesky_name'), payments: integ().stripe, maps: integ().maps, purposes: getSetting('trip_purposes').split(',').map((x) => x.trim()).filter(Boolean), sms: integ().sms && getSetting('sms_enabled') === '1',
  });
});

pub.get('/vehicle/:id', (req, res) => {
  const v = one('SELECT id,name,category,capacity,description,features,image,images FROM vehicles WHERE id=? AND active=1', req.params.id);
  if (!v) return fail(res, 404, 'Vehicle not found');
  let imgs = []; try { imgs = JSON.parse(v.images || '[]'); } catch { /* none */ }
  if (!imgs.length && v.image) imgs = [v.image];
  res.json({ ...v, images: imgs, features: (v.features || '').split(',').map((s) => s.trim()).filter(Boolean) });
});
pub.get('/fleet', (req, res) => {
  res.json(all('SELECT id,name,category,capacity,description,features,image,images FROM vehicles WHERE active=1 ORDER BY sort,capacity DESC').map((v) => { let imgs = []; try { imgs = JSON.parse(v.images || '[]'); } catch { /* none */ } if (!imgs.length && v.image) imgs = [v.image]; return { ...v, images: imgs, features: (v.features || '').split(',').map((s) => s.trim()).filter(Boolean) }; }));
});

// Operator reply link: records a price and notes on one request. It shows nothing else and has no login.
const rfqByToken = (t) => one("SELECT r.*, v.name vendor_name FROM rfqs r LEFT JOIN vendors v ON v.id=r.vendor_id WHERE r.token=?", String(t || ''));
pub.get('/rfq/:token', limit('rfqg', 60, 3600000), (req, res) => {
  const r = rfqByToken(req.params.token); if (!r) return fail(res, 404, 'This link is not valid.');
  res.json({ ref: r.ref, open: ['sent', 'responded', 'declined'].includes(r.status), answered: r.status !== 'sent' });
});
pub.get('/human', limit('human', 240, 3600000), (req, res) => res.json(issueChallenge()));
pub.post('/rfq/:token', limit('rfqp', 20, 3600000), requireHuman, (req, res) => {
  const r = rfqByToken(req.params.token); if (!r) return fail(res, 404, 'This link is not valid.');
  if (!['sent', 'responded', 'declined'].includes(r.status)) return fail(res, 409, 'This request has already been awarded or closed. Please call us.');
  const b = req.body || {};
  const price = Math.round(Number(b.price) * 100);
  if (!Number.isFinite(price) || price <= 0 || price > 100000000) return fail(res, 400, 'Enter your price.');
  const notes = String(b.notes || '').slice(0, 1000);
  update('rfqs', r.id, { status: 'responded', price_cents: price, response_notes: notes, responded_at: now() });
  log('operator', 'rfq.reply_link', 'rfq', r.id, r.vendor_name);
  notifyOwner(`Operator reply ${r.ref}`, `${r.vendor_name || 'An operator'} quoted ${money(price)} for ${r.ref}.${notes ? `\nNotes: ${notes}` : ''}`, 'general').catch(() => {});
  res.json({ ok: true });
});

pub.post('/request', limit('req', 8, 3600000), requireHuman, (req, res) => {
  const b = req.body || {};
  if (b.website) return res.json({ ok: true, ref: 'REQ-0000' }); // honeypot
  try { res.json({ ok: true, ...createRequest(b, 'website') }); } catch (e) { fail(res, e.status || 500, e.message); }
});

pub.post('/contact', limit('contact', 6, 3600000), requireHuman, (req, res) => {
  const b = req.body || {};
  if (b.website) return res.json({ ok: true });
  if (!b.name || !b.body || (!b.email && !b.phone)) return fail(res, 400, 'Please include your name, a message, and an email or phone number.');
  const id = insert('messages', { name: String(b.name).slice(0, 120), email: String(b.email || '').slice(0, 200), phone: String(b.phone || '').slice(0, 40), subject: String(b.subject || '').slice(0, 200), body: String(b.body).slice(0, 5000), created_at: now() });
  notifyOwner(`New message from ${b.name}`, `${b.subject || ''}\n\n${b.body}\n\n${b.email || ''} ${b.phone || ''}`, 'message').catch(() => {});
  res.json({ ok: true, id });
});

// ----- customer quote page -----
const busVehicleNames = (q) => { const ids = new Set(); const t0 = parse(q.trip, {}); for (const b of [...cleanBuses(t0.buses), ...cleanMoreTrips(q.more_trips).flatMap((x) => x.buses)]) if (b.vehicle_id) ids.add(b.vehicle_id); if (t0.vehicle_id) ids.add(Number(t0.vehicle_id)); return Object.fromEntries([...ids].map((id) => [id, one('SELECT name FROM vehicles WHERE id=?', id)?.name || ''])); };
const quoteView = (q) => {
  const c = one('SELECT name FROM customers WHERE id=?', q.customer_id);
  const expired = q.status === 'sent' && q.valid_until && q.valid_until < today();
  return {
    number: q.number, sig_waived: !!q.sig_waived, status: expired ? 'expired' : q.status, title: q.title, items: parse(q.items, []), tax_rate: q.tax_rate, subtotal_cents: q.subtotal_cents, tax_cents: q.tax_cents, total_cents: q.total_cents,
    deposit_cents: q.pay_full ? q.total_cents : Math.round((q.total_cents * q.deposit_pct) / 100), deposit_pct: q.pay_full ? 100 : q.deposit_pct, pay_full: !!q.pay_full, valid_until: q.valid_until, notes: q.notes, trip: parse(q.trip, {}), customer_name: c?.name,
    vehicle: one('SELECT name FROM vehicles WHERE id=?', parse(q.trip, {}).vehicle_id ?? null)?.name,
    more_trips: cleanMoreTrips(q.more_trips), vehicles: busVehicleNames(q),
    revision: q.revision || 1,
    revisions: all('SELECT revision, changed_at, reason, changes, total_before, total_after FROM quote_revisions WHERE quote_id=? ORDER BY revision DESC LIMIT 5', q.id).map((r) => ({ ...r, changes: parse(r.changes, []).filter((c) => c.label !== 'Note to customer') })),
  };
};
pub.get('/quote/:token/pdf', limit('qpdf', 60, 3600000), async (req, res) => {
  const q = one('SELECT id, number, status FROM quotes WHERE token=?', req.params.token); if (!q || q.status === 'draft') return fail(res, 404, 'Quote not found');
  try { const buf = await quotePdf(q.id); res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Content-Disposition', `inline; filename="${q.number}.pdf"`); res.send(buf); } catch (e) { fail(res, e.status || 500, e.message); }
});
pub.get('/quote/:token', (req, res) => {
  const q = one('SELECT * FROM quotes WHERE token=?', req.params.token);
  if (!q) return fail(res, 404, 'Quote not found');
  if (q.status !== 'draft' && !q.viewed_at) { update('quotes', q.id, { viewed_at: now() }); log('customer', 'quote.viewed', 'quote', q.id); }
  const inv = q.status === 'accepted' ? one("SELECT token FROM invoices WHERE quote_id=? AND status<>'draft'", q.id) : null;
  res.json({ ...quoteView(q), preview: q.status === 'draft', invoice_token: inv?.token, business: { name: getSetting('business_name'), phone: getSetting('phone'), email: getSetting('email') } });
});
pub.post('/quote/:token/accept', limit('qa', 10, 3600000), requireHuman, async (req, res) => {
  const q = one('SELECT * FROM quotes WHERE token=?', req.params.token);
  if (!q) return fail(res, 404, 'Quote not found');
  if (q.status === 'accepted') return res.json({ ok: true, invoice_token: one("SELECT token FROM invoices WHERE quote_id=? AND status<>'draft'", q.id)?.token });
  if (q.status !== 'sent') return fail(res, 400, 'This quote can no longer be accepted. Please contact us.');
  if (q.valid_until && q.valid_until < today()) return fail(res, 400, 'This quote has expired. Contact us and we will refresh it.');
  const b = req.body || {};
  const mustSign = getSetting('require_signature') === '1' && !q.sig_waived;
  if (!b.agree) return fail(res, 400, 'Please check the box to agree to the Terms & Conditions.');
  if (mustSign && !(b.signature && b.name)) return fail(res, 400, 'Please type your name, draw your signature and check the agreement box.');
  try {
    // build the agreement from the quote exactly as the customer saw it, then accept + sign in one step
    const k = (b.signature && b.name) ? createContract({ quote_id: q.id }) : null;
    if (k) await signContract(k, b, { ip: req.ip, ua: req.headers['user-agent'] });
    const r = acceptQuote(q.id, 'customer');
    if (k) { update('contracts', k.id, { trip_id: r.trip_id }); }
    log('customer', 'quote.terms_agreed', 'quote', q.id, `${String(b.name || '').slice(0, 100) || 'accepted online'} from ${req.ip}${k ? ', signed' : ', no signature required'}`);
    if (b.sms_optin && q.customer_id) { run('UPDATE customers SET sms_optin=1, sms_optin_at=COALESCE(sms_optin_at, ?) WHERE id=?', now(), q.customer_id); }
    res.json({ ok: true, invoice_token: one("SELECT token FROM invoices WHERE id=? AND status<>'draft'", r.invoice_id)?.token || null });
  } catch (e) { fail(res, e.status || 500, e.message); }
});
pub.post('/quote/:token/decline', limit('qd', 10, 3600000), requireHuman, (req, res) => {
  const q = one('SELECT * FROM quotes WHERE token=?', req.params.token);
  if (!q || q.status !== 'sent') return fail(res, 400, 'Cannot decline this quote.');
  update('quotes', q.id, { status: 'declined', declined_at: now(), updated_at: now() });
  if (q.request_id) update('requests', q.request_id, { status: 'lost', updated_at: now() });
  notifyOwner(`Quote ${q.number} declined`, String(req.body?.reason || 'No reason given').slice(0, 1000), 'quote_declined').catch(() => {});
  log('customer', 'quote.declined', 'quote', q.id);
  res.json({ ok: true });
});
pub.post('/quote/:token/question', limit('qq', 6, 3600000), requireHuman, (req, res) => {
  const q = one('SELECT * FROM quotes WHERE token=?', req.params.token);
  if (!q || !req.body?.message) return fail(res, 400, 'Missing message');
  const c = one('SELECT * FROM customers WHERE id=?', q.customer_id) || {};
  insert('messages', { name: c.name, email: c.email, phone: c.phone, subject: `Question about quote ${q.number}`, body: String(req.body.message).slice(0, 3000), created_at: now() });
  notifyOwner(`Question on quote ${q.number}`, `${c.name}: ${req.body.message}`, 'message').catch(() => {});
  res.json({ ok: true });
});

// ----- invoice payment -----
const tripView = (t) => { const it = normItinerary(parse(t.itinerary, [])), buses = cleanBuses(t.buses), vn = (id) => one('SELECT name FROM vehicles WHERE id=?', id)?.name || ''; return { title: t.title, purpose: t.purpose, pickup: t.pickup, dropoff: t.dropoff, depart_at: t.depart_at, return_at: t.return_at, passengers: t.passengers, itinerary: customerItinerary(it), final_dropoff: finalDropoff(it) || null, buses_text: busSummary(buses, vn), bus_list: buses.map((b, n) => ({ id: b.id, label: b.label || `Bus ${n + 1}`, type: vn(b.vehicle_id) })) }; };
const moreTripsForInvoice = (i) => (i.quote_id ? all('SELECT * FROM trips WHERE quote_id=? AND id<>? ORDER BY id', i.quote_id, i.trip_id || 0).map(tripView) : []);
const tripForInvoice = (id) => { const t = one('SELECT * FROM trips WHERE id=?', id); return t ? tripView(t) : null; }; // only what the customer may see
const invView = (i) => {
  const c = one('SELECT name FROM customers WHERE id=?', i.customer_id);
  const bal = invoiceBalance(i);
  const depDue = !i.pay_full && i.deposit_cents && i.amount_paid_cents < i.deposit_cents ? Math.min(bal, i.deposit_cents - i.amount_paid_cents) : 0;
  return {
    number: i.number, pay_full: !!i.pay_full, status: i.status, title: i.title, items: parse(i.items, []), tax_rate: i.tax_rate, subtotal_cents: i.subtotal_cents, tax_cents: i.tax_cents, gratuity_cents: i.gratuity_cents || 0, total_cents: i.total_cents,
    cc_fee: i.cc_fee_on && (i.cc_fee_pct || i.cc_fee_flat_cents) ? { pct: Number(i.cc_fee_pct) || 0, flat_cents: i.cc_fee_flat_cents || 0, text: cardFeeText(i, money) } : null,
    card: one('SELECT card_brand b, card_last4 l FROM customers WHERE id=? AND card_pm IS NOT NULL', i.customer_id) || null,
    paid_cents: i.amount_paid_cents, balance_cents: bal, deposit_due_cents: depDue, due_date: i.due_date, notes: i.notes, customer_name: c?.name, overdue: ['sent', 'partial'].includes(i.status) && i.due_date && i.due_date < today(),
    payments: all("SELECT amount_cents,method,created_at FROM payments WHERE invoice_id=? AND status='succeeded' ORDER BY id", i.id),
    trip: i.trip_id ? tripForInvoice(i.trip_id) : null, more_trips: moreTripsForInvoice(i),
    payments_enabled: !!(integ().stripe && env('STRIPE_PUBLISHABLE_KEY')), publishable_key: env('STRIPE_PUBLISHABLE_KEY') || null, business: { name: getSetting('business_name'), phone: getSetting('phone'), email: getSetting('email'), address: getSetting('address') },
  };
};
pub.get('/invoice/:token', (req, res) => {
  const i = one('SELECT * FROM invoices WHERE token=?', req.params.token);
  if (!i) return fail(res, 404, 'Invoice not found');
  res.json({ ...invView(i), preview: i.status === 'draft' });
});
pub.post('/invoice-lookup', limit('lookup', 10, 3600000), requireHuman, (req, res) => {
  const num = String(req.body?.number || '').trim().toUpperCase();
  const email = String(req.body?.email || '').trim().toLowerCase();
  const row = num && email ? one("SELECT i.token FROM invoices i JOIN customers c ON c.id=i.customer_id WHERE upper(i.number)=? AND lower(c.email)=? AND i.status<>'draft'", num, email) : null;
  if (!row) return fail(res, 404, 'We could not find that invoice. Check the number and the email it was sent to.');
  res.json({ token: row.token });
});
pub.post('/invoice/:token/pay', limit('pay', 20, 3600000), requireHuman, async (req, res) => {
  const i = one('SELECT * FROM invoices WHERE token=?', req.params.token);
  if (!i || i.status === 'draft' || i.status === 'void') return fail(res, 404, 'Invoice not found');
  const v = invView(i);
  if (v.balance_cents <= 0) return fail(res, 400, 'This invoice is already paid.');
  let amount = v.balance_cents;
  const mode = req.body?.mode;
  if (i.pay_full) amount = v.balance_cents;
  else if (mode === 'deposit' && v.deposit_due_cents) amount = v.deposit_due_cents;
  else if (mode === 'custom') amount = Math.round(Number(req.body.amount_cents));
  if (!Number.isFinite(amount) || amount < 100 || amount > v.balance_cents) return fail(res, 400, `Enter an amount between $1.00 and ${money(v.balance_cents)}.`);
  if (!env('STRIPE_SECRET_KEY') || !env('STRIPE_PUBLISHABLE_KEY')) return fail(res, 502, 'Card payments are not configured yet. Please call us to pay.');
  try {
    const saveCard = !!req.body?.save_card;
    const cust = one('SELECT * FROM customers WHERE id=?', i.customer_id);
    const stripeCustomer = saveCard && cust ? await stripeCustomerFor(cust) : cust?.stripe_customer_id || undefined;
    const fee = cardFee(i, amount);
    const pi = await createTerminalIntent({ invoice: i, amount_cents: amount, fee_cents: fee, hold: false, stripeCustomer, saveCard, via: 'site' });
    res.json({ client_secret: pi.client_secret, id: pi.id, publishable_key: env('STRIPE_PUBLISHABLE_KEY'), amount_cents: amount, fee_cents: fee, total_cents: amount + fee });
  } catch (e) { fail(res, 502, e.message); }
});
// A card hold from a private link the office sends (the amount is signed into the link).
pub.post('/invoice/:token/hold', limit('hold', 20, 3600000), requireHuman, async (req, res) => {
  const i = one('SELECT * FROM invoices WHERE token=?', req.params.token);
  if (!i || i.status === 'draft' || i.status === 'void') return fail(res, 404, 'Invoice not found');
  const cents = Math.round(Number(req.body?.amount_cents));
  if (!Number.isFinite(cents) || cents < 100 || !linkOk(`hold|${i.token}|${cents}`, req.body?.sig)) return fail(res, 400, 'This authorization link is not valid. Please ask us for a new one.');
  if (cents > invoiceBalance(i)) return fail(res, 400, 'This invoice no longer has that much due. Please ask us for a new link.');
  if (!env('STRIPE_SECRET_KEY') || !env('STRIPE_PUBLISHABLE_KEY')) return fail(res, 502, 'Card payments are not configured yet. Please call us.');
  try {
    const cust = one('SELECT * FROM customers WHERE id=?', i.customer_id);
    const pi = await createTerminalIntent({ invoice: i, amount_cents: cents, hold: true, stripeCustomer: cust?.stripe_customer_id || undefined, via: 'site' });
    res.json({ client_secret: pi.client_secret, id: pi.id, publishable_key: env('STRIPE_PUBLISHABLE_KEY'), amount_cents: cents });
  } catch (e) { fail(res, 502, e.message); }
});
// The page calls this after the card is confirmed; the result is read back from Stripe, never taken from the browser.
pub.post('/invoice/:token/pay/complete', limit('paydone', 40, 3600000), async (req, res) => {
  const i = one('SELECT * FROM invoices WHERE token=?', req.params.token);
  if (!i) return fail(res, 404, 'Invoice not found');
  const piId = String(req.body?.payment_intent || '');
  if (!/^pi_[A-Za-z0-9_]+$/.test(piId)) return fail(res, 400, 'No payment to complete.');
  try {
    const pi = await getPaymentIntent(piId);
    if (Number(pi.metadata?.invoice_id) !== i.id || pi.metadata?.terminal !== '1') return fail(res, 400, 'That payment does not belong to this invoice.');
    recordTerminalIntent(pi);
    if (pi.metadata.save_card === '1' && ['succeeded', 'requires_capture'].includes(pi.status)) { try { await saveCardFromPayment(Number(pi.metadata.customer_id), pi.customer, pi.id); } catch { /* the payment still went through */ } }
    res.json({ ok: pi.status === 'succeeded' || pi.status === 'requires_capture', status: pi.status, held: pi.status === 'requires_capture' });
  } catch (e) { fail(res, 502, e.message); }
});

// ----- save a card for later (a private link the office sends); nothing is charged -----
const cardLinkCustomer = (req) => { const c = one('SELECT * FROM customers WHERE id=?', Number(req.params.cid)); return c && linkOk(`card|${c.id}`, req.params.sig) ? c : null; };
pub.get('/save-card/:cid/:sig', limit('cardg', 60, 3600000), (req, res) => {
  const c = cardLinkCustomer(req); if (!c) return fail(res, 404, 'This link is not valid.');
  res.json({ name: String(c.name || '').split(' ')[0], business: getSetting('business_name'), phone: getSetting('phone'), publishable_key: env('STRIPE_PUBLISHABLE_KEY') || null, ready: !!(env('STRIPE_SECRET_KEY') && env('STRIPE_PUBLISHABLE_KEY')), consent: CARD_CONSENT() });
});
pub.post('/save-card/:cid/:sig/intent', limit('cardi', 20, 3600000), requireHuman, async (req, res) => {
  const c = cardLinkCustomer(req); if (!c) return fail(res, 404, 'This link is not valid.');
  if (!env('STRIPE_SECRET_KEY') || !env('STRIPE_PUBLISHABLE_KEY')) return fail(res, 502, 'Saving cards is not configured yet. Please call us.');
  try { const si = await createSetupIntent({ customer_id: c.id, stripeCustomer: await stripeCustomerFor(c) }); res.json({ client_secret: si.client_secret, id: si.id, publishable_key: env('STRIPE_PUBLISHABLE_KEY') }); } catch (e) { fail(res, 502, e.message); }
});
pub.post('/save-card/:cid/:sig/complete', limit('cardc', 20, 3600000), async (req, res) => {
  const c = cardLinkCustomer(req); if (!c) return fail(res, 404, 'This link is not valid.');
  const id = String(req.body?.setup_intent || ''); if (!/^seti_[A-Za-z0-9_]+$/.test(id)) return fail(res, 400, 'Nothing to save.');
  try {
    const si = await getSetupIntent(id);
    if (Number(si.metadata?.customer_id) !== c.id) return fail(res, 400, 'That card does not belong to this link.');
    if (si.status !== 'succeeded') return fail(res, 400, 'The card could not be saved.');
    await saveCardFromSetup(c.id, si.customer, si.id); res.json({ ok: true });
  } catch (e) { fail(res, 502, e.message); }
});

// ----- Stripe webhook (raw body) -----
export const stripeWebhook = async (req, res) => {
  const raw = req.body instanceof Buffer ? req.body.toString('utf8') : '';
  if (!verifyStripe(raw, req.headers['stripe-signature'], env('STRIPE_WEBHOOK_SECRET'))) return res.status(400).send('bad signature');
  let ev; try { ev = JSON.parse(raw); } catch { return res.status(400).send('bad json'); }
  try { await applyStripeEvent(ev); } catch (e) { console.error('webhook error', e); return res.status(500).send('error'); }
  res.json({ received: true });
};

// ----- Google Places (server-side proxy; address suggestions everywhere) -----
pub.get('/places/autocomplete', limit('places', 120, 600000), async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 120);
  if (q.length < 3) return res.json([]);
  try { res.json(await placesAutocomplete(q, String(req.query.st || '').slice(0, 64))); } catch (e) { res.json([]); }
});
pub.get('/places/details', limit('placesd', 120, 600000), async (req, res) => {
  try { res.json(await placeDetails(String(req.query.id || '').slice(0, 200), String(req.query.st || '').slice(0, 64))); } catch (e) { fail(res, 502, e.message); }
});

// ----- contract signing page API -----
pub.get('/contract/:token', (req, res) => {
  const k = one('SELECT * FROM contracts WHERE token=?', req.params.token);
  if (!k) return fail(res, 404, 'Agreement not found');
  res.json({ ...contractView(k), preview: k.status === 'draft' });
});
pub.post('/contract/:token/sign', limit('sign', 10, 3600000), requireHuman, async (req, res) => {
  const k = one('SELECT * FROM contracts WHERE token=?', req.params.token);
  if (!k || k.status === 'draft') return fail(res, 404, 'Agreement not found');
  try {
    await signContract(k, req.body || {}, { ip: req.ip, ua: req.headers['user-agent'] });
    const inv = k.quote_id ? one("SELECT token FROM invoices WHERE quote_id=? AND status<>'draft'", k.quote_id) : k.trip_id ? one("SELECT token FROM invoices WHERE trip_id=? AND status<>'draft' ORDER BY id LIMIT 1", k.trip_id) : null;
    res.json({ ok: true, invoice_token: inv?.token });
  } catch (e) { fail(res, e.status || 500, e.message); }
});
pub.get('/contract/:token/pdf', (req, res) => {
  const k = one('SELECT * FROM contracts WHERE token=?', req.params.token); const f = k && contractPdfPath(k);
  if (!f || !fs.existsSync(f)) return fail(res, 404, 'Not signed yet');
  res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Content-Disposition', `inline; filename="${k.number}.pdf"`); res.send(fs.readFileSync(f));
});

// ----- add-to-calendar for customers, and cookie-less traffic beacon -----
pub.get('/trip-ics/:slug', (req, res) => {
  const m = /^([A-Z]+-\d+)-([a-f0-9]+)\.ics$/.exec(req.params.slug);
  const ics = m && customerTripIcs(m[1], m[2]);
  if (!ics) return fail(res, 404, 'Not found');
  res.setHeader('Content-Type', 'text/calendar; charset=utf-8'); res.setHeader('Content-Disposition', 'attachment; filename="trip.ics"'); res.send(ics);
});
pub.post('/t', limit('beacon', 300, 600000), (req, res) => {
  try { trackView({ path: req.body?.p, ref: req.body?.r, sid: req.body?.s, ua: req.headers['user-agent'], country: req.headers['cf-ipcountry'] }); } catch {}
  res.status(204).end();
});

// ----- optional inbound text webhook (SimpleSender polling is the default; use this if they add webhooks) -----
pub.post('/sms-inbound', (req, res) => {
  const secret = env('SMS_WEBHOOK_SECRET');
  if (!secret || (req.headers['x-webhook-secret'] || req.query.secret) !== secret) return res.status(403).json({ error: 'forbidden' });
  const { from, body, id } = req.body || {};
  if (!from || typeof body !== 'string') return fail(res, 400, 'from and body required');
  handleInboundText(String(from), body, id ? String(id) : null);
  res.json({ ok: true });
});
