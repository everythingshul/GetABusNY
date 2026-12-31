// Business logic shared by public, admin, driver and bot routes.
import { testCtx, cardFeeText, db, localDate, all, one, run, insert, update, tx, now, token, nextNumber, randomRef, nextSeq, totals, parse, getSetting, setSetting, log } from './db.js';
import { sendEach, mailPlan, cleanEmails, sendEmail, emailShell, esc, money, BASE_URL, notifyOwner, sendSMS, smsRaw, smsConfigured, env } from './integrations.js';
import { customerItinerary, finalDropoff, normItinerary, fromLegacy, summarize, itineraryText, itineraryHtml, KINDS, mapsDirUrl, cleanBuses, cleanMoreTrips, busSummary, busLabel } from './itinerary.js';
import { quietUntil } from './zmanim.js';

// ---------- time helpers (trip times are "naive" local times in the business timezone) ----------
const tz = () => getSetting('timezone') || 'America/New_York';
function tzOffsetMs(date, zone) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - date.getTime();
}
export function localToDate(naive) {
  if (!naive) return null;
  const s = naive.length === 10 ? naive + 'T09:00:00' : naive.length === 16 ? naive + ':00' : naive;
  const guess = new Date(s + 'Z');
  return new Date(guess.getTime() - tzOffsetMs(guess, tz()));
}
export const naiveMs = (naive) => (naive ? Date.parse((naive.length === 16 ? naive + ':00' : naive) + 'Z') : NaN);
export function nowLocalMs() { const d = new Date(); return d.getTime() + tzOffsetMs(d, tz()); }
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** June 1, 2099 (from YYYY-MM-DD or any ISO-ish string). */
export const fmtDate = (s) => { const m = /^(\d{4})-(\d\d)-(\d\d)/.exec(String(s || '')); return m ? `${MONTHS[+m[2] - 1]} ${+m[3]}, ${m[1]}` : ''; };
/** June 1, 2099, 7:00 AM (naive local times, or date only). */
export const fmtWhen = (naive) => {
  if (!naive) return 'TBD';
  const t = /T(\d\d):(\d\d)/.exec(naive);
  if (!t) return fmtDate(naive) || 'TBD';
  const h = +t[1];
  return `${fmtDate(naive)}, ${h % 12 || 12}:${t[2]} ${h < 12 ? 'AM' : 'PM'}`;
};
const addDays = (d, n) => new Date(d.getTime() + n * 86400000);
const addHours = (d, n) => new Date(d.getTime() + n * 3600000);
const nums = (s) => String(s || '').split(',').map((x) => Number(x.trim())).filter((x) => x > 0);
const link = {
  quote: (q) => `${BASE_URL()}/quote/${q.token}`,
  pay: (i) => `${BASE_URL()}/pay/${i.token}`,
  driver: (d) => `${BASE_URL()}/d/${d.token}`,
};
export { link };

// ---------- customers ----------
export function ensureCustomer({ name, email, phone, company, sms_optin }) {
  email = (email || '').trim().toLowerCase();
  let c = email ? one('SELECT * FROM customers WHERE lower(email)=?', email) : null;
  if (c) {
    update('customers', c.id, { name: c.name || name, phone: c.phone || phone, company: c.company || company, updated_at: now(), ...(sms_optin && !c.sms_optin ? { sms_optin: 1, sms_optin_at: now() } : {}) });
    return c.id;
  }
  return insert('customers', { name, email, phone, company, sms_optin: sms_optin ? 1 : 0, sms_optin_at: sms_optin ? now() : null, created_at: now(), updated_at: now() });
}

// ---------- requests (leads) ----------
export function createRequest(d, source = 'website') {
  const name = String(d.name || '').trim().slice(0, 120);
  const email = String(d.email || '').trim().slice(0, 200);
  const phone = String(d.phone || '').trim().slice(0, 40);
  if (!name || (!email && !phone)) throw Object.assign(new Error('Name and an email or phone number are required.'), { status: 400 });
  const customer_id = ensureCustomer({ name, email, phone, company: d.company, sms_optin: !!d.sms_optin && !!phone });
  let itinerary = normItinerary(d.itinerary);
  if (!itinerary.length) itinerary = fromLegacy(d);
  else {
    if (d.pickup && !itinerary.some((x) => x.kind === 'pickup')) itinerary = normItinerary([{ kind: 'pickup', address: d.pickup, time: d.depart_at }, ...itinerary]);
    if (d.dropoff && !itinerary.some((x) => x.kind === 'dropoff')) itinerary = normItinerary([...itinerary, { kind: 'dropoff', address: d.dropoff }]);
  }
  if (!finalDropoff(itinerary)) throw Object.assign(new Error('Please add the final drop-off address.'), { status: 400 });
  const flat = summarize(itinerary);
  const details = {
    trip_type: d.trip_type || 'round_trip', purpose: String(d.purpose || '').slice(0, 80), itinerary,
    pickup: flat.pickup || d.pickup, dropoff: flat.dropoff || d.dropoff, stops: flat.stops || d.stops,
    depart_at: d.depart_at || flat.depart_at, return_at: d.return_at || flat.return_at, passengers: Number(d.passengers) || null,
    vehicle_id: d.vehicle_id ? Number(d.vehicle_id) : null, vehicle_pref: d.vehicle_pref, comments: String(d.comments || '').slice(0, 3000),
  };
  const ref = randomRef('REQ', 'requests', 'ref');
  const id = insert('requests', { ref, seq: nextSeq('requests'), customer_id, name, email, phone, details, status: 'new', source, referred_by: d.referred_by, notes: source === 'admin' ? String(d.internal_notes || '').trim().slice(0, 3000) || null : null, created_at: now(), updated_at: now() });
  log(source, 'request.created', 'request', id, `${name} ${details.depart_at || ''}`);
  const veh = details.vehicle_id ? one('SELECT name FROM vehicles WHERE id=?', details.vehicle_id)?.name : 'No preference';
  notifyOwner(`New quote request ${ref} - ${name}`,
    `${name}\n${email} ${phone}${d.sms_optin ? ' (OK to text)' : ''}\n\nPurpose: ${details.purpose || '-'}\nDepart: ${fmtWhen(details.depart_at)}\nReturn: ${fmtWhen(details.return_at)}\nPassengers: ${details.passengers || '?'}\nVehicle: ${veh}\n\nItinerary:\n${itineraryText(itinerary) || '-'}\n\n${details.comments || ''}`, 'new_lead').catch(() => {});
  if (email) {
    sendEmail(email, `We got your request (${ref})`, emailShell(`Thanks, ${name.split(' ')[0]}, we have your request`,
      `<p>Your reference number is <b>${ref}</b>. We'll send your quote during business hours, usually the same day.</p>
       <p>${details.purpose ? `<b>Trip:</b> ${esc(details.purpose)}<br>` : ''}<b>Depart:</b> ${fmtWhen(details.depart_at)}<br><b>Passengers:</b> ${details.passengers || '-'}</p><p style="margin-bottom:4px"><b>Your itinerary</b></p>${itineraryHtml(itinerary, fmtWhen)}
       <p>Need it faster? Call ${esc(getSetting('phone'))}.</p>`)).catch(() => {});
  }
  scheduleTask('request', id, 'lead_call', `Call new lead: ${name} (${ref})`, addHours(new Date(), 1));
  if (phone) textCustomer(customer_id, `${getSetting('business_name')}\nWe got your trip request ${ref}.\nWe'll send your quote during business hours.\n\nReply STOP to opt out.`, 'request_received', { force: true }).catch(() => {});
  return { id, ref };
}

// ---------- quotes ----------
export function recalcQuote(id) {
  const q = one('SELECT * FROM quotes WHERE id=?', id);
  update('quotes', id, { ...totals(parse(q.items, []), q.tax_rate), updated_at: now() });
}
export function quoteFromRequest(request_id) {
  const r = one('SELECT * FROM requests WHERE id=?', request_id);
  if (!r) throw Object.assign(new Error('Request not found'), { status: 404 });
  const d = parse(r.details, {});
  const days = Number(getSetting('quote_valid_days')) || 7;
  const id = insert('quotes', {
    number: randomRef('Q', 'quotes', 'number'), seq: nextSeq('quotes'), customer_id: r.customer_id, request_id: r.id, status: 'draft',
    title: `${d.pickup || 'Charter'} → ${d.dropoff || ''}`.trim(), items: [{ desc: 'Charter service', qty: 1, unit_cents: 0 }],
    tax_rate: Number(getSetting('tax_rate')) || 0, deposit_pct: Number(getSetting('deposit_pct')) || 50,
    valid_until: localDate(addDays(new Date(), days)), trip: { purpose: d.purpose, itinerary: d.itinerary?.length ? d.itinerary : fromLegacy(d), pickup: d.pickup, dropoff: d.dropoff, stops: d.stops, depart_at: d.depart_at, return_at: d.return_at, passengers: d.passengers, vehicle_id: d.vehicle_id, notes: d.comments },
    token: token(), created_at: now(), updated_at: now(),
  });
  update('requests', r.id, { status: 'quoting', updated_at: now() });
  return id;
}
/** A quote made from a trip that was set up by hand (a draft trip). Accepting the quote books that same trip, it does not make a second one. */
export function quoteFromTrip(trip_id) {
  const t = one('SELECT * FROM trips WHERE id=?', trip_id);
  if (!t) throw Object.assign(new Error('Trip not found'), { status: 404 });
  if (t.quote_id) throw Object.assign(new Error('This trip already came from a quote.'), { status: 400 });
  const open = one("SELECT id FROM quotes WHERE trip_id=? AND status IN ('draft','sent') ORDER BY id DESC", trip_id);
  if (open) return { quote_id: open.id, existing: true };
  if (!t.customer_id) throw Object.assign(new Error('Pick a customer on the trip first.'), { status: 400 });
  const days = Number(getSetting('quote_valid_days')) || 7;
  const it = normItinerary(parse(t.itinerary, []));
  const id = insert('quotes', {
    number: randomRef('Q', 'quotes', 'number'), seq: nextSeq('quotes'), customer_id: t.customer_id, request_id: null, trip_id: t.id, status: 'draft',
    title: t.title || `${t.pickup || 'Charter'} → ${t.dropoff || ''}`.trim(), items: [{ desc: 'Charter service', qty: 1, unit_cents: Number(t.price_cents) || 0 }],
    tax_rate: Number(getSetting('tax_rate')) || 0, deposit_pct: Number(getSetting('deposit_pct')) || 50, valid_until: localDate(addDays(new Date(), days)),
    trip: { purpose: t.purpose, itinerary: it.length ? it : fromLegacy(t), pickup: t.pickup, dropoff: t.dropoff, stops: t.stops, depart_at: t.depart_at, return_at: t.return_at, passengers: t.passengers, vehicle_id: t.vehicle_id, notes: t.notes },
    token: token(), created_at: now(), updated_at: now(),
  });
  log('admin', 'quote.from_trip', 'quote', id, t.ref);
  return { quote_id: id, existing: false };
}
function customerOf(id) { return one('SELECT * FROM customers WHERE id=?', id) || {}; }

const vehicleName = (id) => one('SELECT name FROM vehicles WHERE id=?', id)?.name || '';
/** Every extra trip on a quote, for emails: its date, buses and route. */
export function moreTripsHtml(q) {
  return cleanMoreTrips(q.more_trips).map((tt, n) => `<p style="margin:18px 0 4px"><b>Trip ${n + 2}${tt.title ? `: ${esc(tt.title)}` : tt.purpose ? `: ${esc(tt.purpose)}` : ''}</b></p>
    <p style="margin:0 0 6px"><b>Depart:</b> ${fmtWhen(tt.depart_at)}${tt.return_at ? `<br><b>Return:</b> ${fmtWhen(tt.return_at)}` : ''}${tt.passengers ? `<br><b>Passengers:</b> ${tt.passengers}` : ''}${tt.buses.length ? `<br><b>Buses:</b> ${esc(busSummary(tt.buses, vehicleName))}` : ''}</p>${itineraryHtml(tt.itinerary, fmtWhen, { buses: tt.buses, nameOf: vehicleName })}`).join('');
}
export async function sendQuote(id, actor, { skip_email = false, skip_sms = false, extra_to, only_to } = {}) {
  const q = one('SELECT * FROM quotes WHERE id=?', id);
  const c = customerOf(q.customer_id);
  const plan = mailPlan(c.email, { extra_to: extra_to === undefined ? q.cc_emails : extra_to, only_to }); if (plan.one_time) { skip_email = false; skip_sms = true; }
  else if (extra_to !== undefined) update('quotes', id, { cc_emails: cleanEmails(extra_to).join(', ') }); // remembered for the next send
  if (!plan.to.length && !skip_email) throw Object.assign(new Error('Customer has no email.'), { status: 400 });
  if (!parse(q.items, []).length) throw Object.assign(new Error('Add at least one line to the quote first.'), { status: 400 }); // a $0.00 line is fine, for example an included service
  const t = parse(q.trip, {});
  if (!finalDropoff(normItinerary(t.itinerary?.length ? t.itinerary : fromLegacy(t)))) throw Object.assign(new Error('Add the final drop-off address to the route before sending the quote.'), { status: 400 });
  const unsent = all('SELECT * FROM quote_revisions WHERE quote_id=? AND sent_at IS NULL ORDER BY revision', id);
  const changed = unsent.flatMap((r) => changeLines(parse(r.changes, [])));
  const qIt = normItinerary(t.itinerary?.length ? t.itinerary : fromLegacy(t));
  const html = emailShell(unsent.length ? `Updated quote ${q.number}` : `Your quote ${q.number}`,
    `<p>Hi ${esc(c.name.split(' ')[0])},</p><p>${unsent.length ? 'We updated your quote for' : `Thanks for considering ${esc(getSetting('business_name'))}. Here's your quote for`} <b>${esc(q.title || 'your trip')}</b>.</p>
     <p><b>Depart:</b> ${fmtWhen(t.depart_at)}<br><b>Return:</b> ${fmtWhen(t.return_at)}<br><b>Passengers:</b> ${t.passengers || '-'}${cleanBuses(t.buses).length ? `<br><b>Buses:</b> ${esc(busSummary(cleanBuses(t.buses), vehicleName))}` : ''}<br><b>Total:</b> ${money(q.total_cents)}</p>
     ${qIt.length ? `<p style="margin-bottom:4px"><b>${cleanMoreTrips(q.more_trips).length ? 'Trip 1: ' : ''}Your itinerary</b></p>${itineraryHtml(qIt, fmtWhen, { buses: cleanBuses(t.buses), nameOf: vehicleName })}` : ''}${moreTripsHtml(q)}
     <p>The quote is good until ${q.valid_until ? fmtDate(q.valid_until) : 'further notice'}. You can review the details, accept it, and ${q.pay_full ? 'pay online' : 'pay your deposit online'}.</p>`, { label: 'View & accept quote', url: link.quote(q) });
  const subj = `${unsent.length ? 'Updated quote' : 'Quote'} ${q.number} from ${getSetting('business_name')}`;
  if (plan.one_time) { const r1 = await sendEach(plan.to, subj, html); log(actor, 'quote.copy', 'quote', id, plan.to.join(', ')); return r1; } // a copy for someone else: nothing is marked sent
  const r = skip_email ? { ok: true, status: 'not emailed' } : await sendEach(plan.to, subj, html);
  if (unsent.length) run('UPDATE quote_revisions SET sent_at=? WHERE quote_id=? AND sent_at IS NULL', now(), id);
  update('quotes', id, { status: 'sent', sent_at: now(), updated_at: now() });
  if (!skip_sms) textCustomer(q.customer_id, `${getSetting('business_name')}\nYour quote ${q.number} is ready:\n${link.quote(q)}`, 'quote_sent', { force: true }).catch(() => {});
  if (q.request_id) update('requests', q.request_id, { status: 'quoted', updated_at: now() });
  const days = nums(getSetting('fu_quote_days'));
  if (getSetting('fu_enabled') === '1' && !skip_email) days.forEach((n) => scheduleAuto('quote', id, 'quote_nudge', addDays(new Date(), n)));
  log(actor, 'quote.sent', 'quote', id, skip_email ? 'marked sent, not emailed' : plan.to.join(', '));
  return r;
}

export function acceptQuote(id, actor = 'customer') {
  const q = one('SELECT * FROM quotes WHERE id=?', id);
  if (!q) throw Object.assign(new Error('Quote not found'), { status: 404 });
  if (q.status === 'accepted') return { already: true, ...(one('SELECT id trip_id FROM trips WHERE quote_id=?', id) || {}) };
  const t = parse(q.trip, {});
  const out = tx(() => {
    update('quotes', id, { status: 'accepted', accepted_at: now(), updated_at: now() });
    const ref = randomRef('TRIP', 'trips', 'ref');
    const linked = q.trip_id ? one('SELECT * FROM trips WHERE id=?', q.trip_id) : null; // a draft trip this quote was made from
    const buses1 = cleanBuses(t.buses);
    const fields = { title: q.title, purpose: t.purpose, itinerary: normItinerary(t.itinerary), pickup: t.pickup, dropoff: t.dropoff, stops: t.stops, depart_at: t.depart_at, return_at: t.return_at, passengers: t.passengers, vehicle_id: buses1[0]?.vehicle_id || t.vehicle_id, price_cents: q.total_cents, notes: t.notes, buses: buses1.length > 1 ? buses1 : [] };
    let tripId;
    if (linked && !linked.quote_id) { tripId = linked.id; update('trips', tripId, { ...fields, quote_id: id, updated_at: now() }); } // book the same trip: its driver, vendor and history stay
    else tripId = insert('trips', { ref, seq: nextSeq('trips'), customer_id: q.customer_id, quote_id: id, status: 'booked', ...fields, created_at: now(), updated_at: now() });
    // every extra trip in the quote becomes its own trip (the price sits on the first one, the invoice covers them all)
    const extraIds = cleanMoreTrips(q.more_trips).map((tt, n) => insert('trips', {
      ref: randomRef('TRIP', 'trips', 'ref'), seq: nextSeq('trips'), customer_id: q.customer_id, quote_id: id, status: 'booked', title: tt.title || `${q.title || 'Trip'} (trip ${n + 2})`, purpose: tt.purpose, itinerary: tt.itinerary, pickup: tt.pickup, dropoff: tt.dropoff, stops: tt.stops,
      depart_at: tt.depart_at, return_at: tt.return_at, passengers: tt.passengers, vehicle_id: tt.buses[0]?.vehicle_id || null, price_cents: 0, notes: tt.notes, buses: tt.buses.length > 1 ? tt.buses : [], created_at: now(), updated_at: now(),
    }));
    const deposit = q.pay_full ? 0 : Math.round((q.total_cents * (q.deposit_pct || 0)) / 100);
    const due = localDate(addDays(new Date(), Number(getSetting('invoice_due_days')) || 7));
    const invId = insert('invoices', {
      number: randomRef('INV', 'invoices', 'number'), seq: nextSeq('invoices'), customer_id: q.customer_id, trip_id: tripId, quote_id: id, status: 'draft', title: q.title, items: q.items, tax_rate: q.tax_rate, pay_full: q.pay_full || 0, cc_fee_on: q.cc_fee_on || 0, cc_fee_pct: q.cc_fee_pct || 0, cc_fee_flat_cents: q.cc_fee_flat_cents || 0,
      ...totals(parse(q.items, []), q.tax_rate), deposit_cents: deposit, due_date: due, token: token(), created_at: now(), updated_at: now(),
    });
    const winQ = one("SELECT * FROM rfqs WHERE quote_id=? AND status='accepted' ORDER BY id DESC", id); // a vendor chosen while this was still a draft quote
    if (winQ) update('trips', tripId, { vendor_id: winQ.vendor_id, vendor_cost_cents: winQ.price_cents || 0 });
    if (q.request_id) {
      update('requests', q.request_id, { status: 'converted', updated_at: now() });
      const win = one("SELECT * FROM rfqs WHERE request_id=? AND status='accepted'", q.request_id);
      if (win) update('trips', tripId, { vendor_id: win.vendor_id, vendor_cost_cents: win.price_cents || 0 });
    }
    return { tripId, invId, extraIds };
  });
  log(actor, 'quote.accepted', 'quote', id, `trip ${out.tripId}${out.extraIds.length ? ' + ' + out.extraIds.length + ' more' : ''}`);
  scheduleTripFollowups(out.tripId); out.extraIds.forEach((x) => scheduleTripFollowups(x));
  // The invoice is never sent automatically. It waits as a draft until staff review, edit and send it.
  scheduleTask('invoice', out.invId, 'send_invoice', `Review and send the invoice for ${q.number}`, new Date());
  notifyOwner(`Quote ${q.number} accepted`, `${customerOf(q.customer_id).name} accepted ${q.number} (${money(q.total_cents)}). The trip and a DRAFT invoice were created. Review the invoice and send it when ready.`, 'quote_accepted').catch(() => {});
  return { trip_id: out.tripId, trip_ids: [out.tripId, ...out.extraIds], invoice_id: out.invId };
}

// ---------- invoices ----------
export function recalcInvoice(id) {
  const i = one('SELECT * FROM invoices WHERE id=?', id);
  const t = totals(parse(i.items, []), i.tax_rate);
  t.total_cents += Number(i.gratuity_cents) || 0; // gratuity is not taxed and goes on top
  const paid = one("SELECT COALESCE(SUM(amount_cents),0) s FROM payments WHERE invoice_id=? AND status='succeeded'", id).s;
  let status = i.status;
  if (status !== 'void' && status !== 'draft') status = paid >= t.total_cents && t.total_cents > 0 ? 'paid' : paid > 0 ? 'partial' : 'sent';
  update('invoices', id, { ...t, amount_paid_cents: paid, status, paid_at: status === 'paid' ? i.paid_at || now() : null, updated_at: now() });
}
export const biz = () => getSetting('business_name');
export const invoiceBalance = (i) => Math.max(0, i.total_cents - i.amount_paid_cents);

/** The trip's full itinerary, every pickup, stop and drop-off, for the invoice email. */
/** The trips an invoice covers: every trip of its quote (the first one first), or its own trip. */
export function invoiceTrips(i) {
  const rows = i.quote_id ? all('SELECT * FROM trips WHERE quote_id=? ORDER BY id', i.quote_id) : [];
  if (i.trip_id && !rows.some((t) => t.id === i.trip_id)) { const t = one('SELECT * FROM trips WHERE id=?', i.trip_id); if (t) rows.unshift(t); }
  return rows;
}
function invoiceStopsHtml(i) {
  const trips = invoiceTrips(i), multi = trips.length > 1;
  return trips.map((t, n) => {
    const it = normItinerary(parse(t.itinerary, [])); if (!it.length) return '';
    const buses = cleanBuses(t.buses);
    return `<p style="margin:${n ? 18 : 0}px 0 4px"><b>${multi ? `Trip ${n + 1}${n && t.title ? ': ' + esc(String(t.title).replace(/ \(trip \d+\)$/, '')) : ''}` : 'Itinerary'}</b></p>${buses.length > 1 ? `<p style="margin:0 0 4px"><b>Buses:</b> ${esc(busSummary(buses, vehicleName))}</p>` : ''}${itineraryHtml(it, fmtWhen, { buses, nameOf: vehicleName })}`;
  }).join('');
}
export async function sendInvoice(id, actor, { skip_email = false, extra_to, only_to } = {}) {
  recalcInvoice(id);
  let i = one('SELECT * FROM invoices WHERE id=?', id);
  const c = customerOf(i.customer_id);
  const plan = mailPlan(c.email, { extra_to: extra_to === undefined ? i.cc_emails : extra_to, only_to }), once = plan.one_time; if (once) skip_email = false;
  else if (extra_to !== undefined) { update('invoices', id, { cc_emails: cleanEmails(extra_to).join(', ') }); i = one('SELECT * FROM invoices WHERE id=?', id); }
  if (!plan.to.length && !skip_email) throw Object.assign(new Error('Customer has no email.'), { status: 400 });
  if (i.status === 'draft' && !once) update('invoices', id, { status: 'sent', sent_at: now() });
  recalcInvoice(id);
  i = one('SELECT * FROM invoices WHERE id=?', id);
  const due = !i.pay_full && i.deposit_cents && i.amount_paid_cents < i.deposit_cents ? `Deposit due now: <b>${money(i.deposit_cents - i.amount_paid_cents)}</b><br>` : '';
  const r = skip_email ? { ok: true, status: 'not emailed' } : await sendEach(plan.to, `Invoice ${i.number} - ${money(invoiceBalance(i))} due`, emailShell(`Invoice ${i.number}`,
    `<p>Hi ${esc(c.name.split(' ')[0])},</p><p>${esc(i.title || 'Charter service')}</p>
     <p>Total: <b>${money(i.total_cents)}</b><br>Paid: ${money(i.amount_paid_cents)}<br>Balance: <b>${money(invoiceBalance(i))}</b><br>${due}Due date: ${i.due_date ? fmtDate(i.due_date) : 'on receipt'}</p>${invoiceStopsHtml(i)}${i.cc_fee_on && (i.cc_fee_pct || i.cc_fee_flat_cents) ? `<p style="font-size:13px;color:#5b6b78">${esc(cardFeeText(i, money))}</p>` : ''}`, { label: 'View invoice', url: link.pay(i) }));
  if (!skip_email && !once && !one("SELECT 1 x FROM followups WHERE entity_type='invoice' AND entity_id=? AND auto=1", id) && getSetting('fu_enabled') === '1' && i.due_date) {
    const due0 = new Date(i.due_date + 'T14:00:00Z');
    nums(getSetting('fu_invoice_before_days')).forEach((n) => scheduleAuto('invoice', id, 'invoice_reminder', addDays(due0, -n)));
    scheduleAuto('invoice', id, 'invoice_reminder', due0);
    nums(getSetting('fu_invoice_after_days')).forEach((n) => scheduleAuto('invoice', id, 'invoice_reminder', addDays(due0, n)));
  }
  log(actor, once ? 'invoice.copy' : 'invoice.sent', 'invoice', id, skip_email ? 'marked sent, not emailed' : plan.to.join(', '));
  return r;
}

export function recordPayment(invoice_id, { amount_cents, fee_cents = 0, method = 'manual', reference, stripe_session, stripe_pi, note, skip_email = false, skip_sms = false }, actor = 'admin') {
  if (stripe_session && one('SELECT 1 x FROM payments WHERE stripe_session=?', stripe_session)) return null; // webhook replay
  const pid = insert('payments', { invoice_id, amount_cents, fee_cents: fee_cents || 0, method, reference, stripe_session, stripe_pi, status: 'succeeded', note, created_at: now() });
  afterPayment(invoice_id, amount_cents, method, actor, { skip_email, skip_sms });
  return pid;
}

/** Everything that follows money arriving: invoice status, trip confirmation, receipt email/text, owner alert. */
function afterPayment(invoice_id, amount_cents, method, actor, { skip_email = false, skip_sms = false } = {}) {
  const before = one('SELECT status FROM invoices WHERE id=?', invoice_id).status;
  if (before === 'draft') update('invoices', invoice_id, { status: 'sent' });
  recalcInvoice(invoice_id);
  const i = one('SELECT * FROM invoices WHERE id=?', invoice_id);
  if (i.trip_id && i.amount_paid_cents >= (i.deposit_cents || i.total_cents)) {
    run("UPDATE trips SET status='confirmed', updated_at=? WHERE id=? AND status='booked'", now(), i.trip_id);
  }
  const c = customerOf(i.customer_id);
  log(actor, 'payment.recorded', 'invoice', invoice_id, `${money(amount_cents)} ${method}`);
  if (c.email && !skip_email) sendEmail(c.email, `Payment received - ${i.number}`, emailShell('Payment received', `<p>Thank you. We received <b>${money(amount_cents)}</b> toward invoice ${i.number}.</p><p>Remaining balance: <b>${money(invoiceBalance(i))}</b></p>`, invoiceBalance(i) ? { label: 'View invoice', url: link.pay(i) } : null)).catch(() => {});
  if (!skip_sms) textCustomer(i.customer_id, `${getSetting('business_name')}\nPayment of ${money(amount_cents)} received for ${i.number}.\nBalance: ${money(invoiceBalance(i))}\nThank you!`, 'payment', { force: true }).catch(() => {});
  notifyOwner(`Payment ${money(amount_cents)} - ${i.number}`, `${c.name} paid ${money(amount_cents)} (${method}). Balance ${money(invoiceBalance(i))}.`, 'payment').catch(() => {});
}

// ---------- card authorizations (holds): authorize -> capture (full or partial) or release ----------
/** A card the staff typed in themselves (see createTerminalIntent): record the charge, or the hold. Safe to call twice (webhook and the page both do). */
export function recordTerminalIntent(pi) {
  const iid = Number(pi?.metadata?.invoice_id);
  if (!iid || !one('SELECT 1 x FROM invoices WHERE id=?', iid)) return null;
  if (pi.metadata.mode === 'auth') return pi.status === 'requires_capture' ? recordAuthorization(iid, { amount_cents: pi.amount_capturable || pi.amount, stripe_pi: pi.id }) : null;
  if (pi.status !== 'succeeded') return null;
  const fee = Math.max(0, Number(pi.metadata.fee_cents) || 0);
  return recordPayment(iid, { amount_cents: (pi.amount_received || pi.amount) - fee, fee_cents: fee, method: 'card', stripe_session: pi.id, stripe_pi: pi.id, reference: pi.id, note: pi.metadata.via === 'site' ? 'Paid online' : 'Card entered by staff' }, pi.metadata.via === 'site' ? 'stripe' : 'staff');
}
export function recordAuthorization(invoice_id, { amount_cents, stripe_pi }) {
  if (one("SELECT 1 x FROM payments WHERE stripe_pi=? AND method='card_auth'", stripe_pi)) return null; // webhook replay
  const id = insert('payments', { invoice_id, amount_cents, method: 'card_auth', reference: stripe_pi, stripe_pi, status: 'authorized', note: 'Card hold (not charged yet)', created_at: now() });
  const i = one('SELECT * FROM invoices WHERE id=?', invoice_id);
  log('stripe', 'payment.authorized', 'invoice', invoice_id, money(amount_cents));
  notifyOwner(`Card hold ${money(amount_cents)} - ${i.number}`, `${customerOf(i.customer_id).name} authorized ${money(amount_cents)}. Capture or release it from the invoice. Holds usually expire after about 7 days.`, 'hold').catch(() => {});
  return id;
}
export function markCaptured(row, captured_cents, actor = 'stripe') {
  if (row.status !== 'authorized') return false;
  update('payments', row.id, { status: 'succeeded', method: 'card', amount_cents: captured_cents, note: `Captured from a ${money(row.amount_cents)} hold` });
  afterPayment(row.invoice_id, captured_cents, 'card', actor);
  log(actor, 'payment.captured', 'invoice', row.invoice_id, `${money(captured_cents)} of ${money(row.amount_cents)}`);
  return true;
}
export function markReleased(row, why = 'released', actor = 'stripe') {
  if (row.status !== 'authorized') return false;
  update('payments', row.id, { status: 'released', note: `Hold ${why}` });
  log(actor, 'payment.released', 'invoice', row.invoice_id, `${money(row.amount_cents)} ${why}`);
  return true;
}

// ---------- trips / drivers ----------
export function tripDetail(id) {
  const t = one('SELECT * FROM trips WHERE id=?', id);
  if (!t) return null;
  return { ...t, itinerary: normItinerary(parse(t.itinerary, [])), customer: customerOf(t.customer_id), vehicle: one('SELECT id,name,capacity,category FROM vehicles WHERE id=?', t.vehicle_id) || null, vendor: one('SELECT id,name,phone,contact_name FROM vendors WHERE id=?', t.vendor_id) || null, driver: one('SELECT id,name,phone FROM drivers WHERE id=?', t.driver_id) || null };
}
/** The driver's own link for one trip. Made when first needed; a new driver on the trip gets a new link and the old one stops working. */
export function tripDriverLink(trip_id) {
  const t = one('SELECT id, driver_token FROM trips WHERE id=?', trip_id); if (!t) return null;
  let tok = t.driver_token;
  if (!tok) { tok = token(24); db.prepare('UPDATE trips SET driver_token=? WHERE id=?').run(tok, trip_id); } // direct write: the link must exist even while testing
  return `${BASE_URL()}/t/${tok}`;
}
/** Text the driver the trip (with the vendor's name) and their link for it. The customer's details only appear behind the link, inside the unlock window. */
/** The private link for one bus of a multi-bus trip. A bus keeps its link while its driver stays the same. */
export function busDriverLink(trip_id, bus_id) {
  const t = one('SELECT buses FROM trips WHERE id=?', trip_id); if (!t) return null;
  const buses = cleanBuses(t.buses), b = buses.find((x) => x.id === bus_id); if (!b) return null;
  if (!b.driver_token) { b.driver_token = token(24); db.prepare('UPDATE trips SET buses=? WHERE id=?').run(JSON.stringify(buses), trip_id); } // direct write so the link exists even while testing
  return `${BASE_URL()}/t/${b.driver_token}`;
}
/** Text every driver on a multi-bus trip (or only some buses): their stops, their vehicle, their vendor, their own link. */
async function textBusDrivers(trip_id, only) {
  const t = tripDetail(trip_id), buses = cleanBuses(one('SELECT buses FROM trips WHERE id=?', trip_id)?.buses);
  const out = [], all0 = normItinerary(t.itinerary).filter((x) => x.kind !== 'start' && x.kind !== 'end');
  for (let n = 0; n < buses.length; n++) {
    const b = buses[n]; if (!b.driver_id || (only && !only.includes(b.id))) continue;
    const d = one('SELECT * FROM drivers WHERE id=?', b.driver_id); if (!d?.phone) { out.push({ ok: false, error: `${d?.name || 'A driver'} has no phone number` }); continue; }
    const mine = all0.filter((x) => !x.bus_ids?.length || x.bus_ids.includes(b.id));
    const first = mine.find((x) => x.kind === 'pickup'), last = customerItinerary(normItinerary(mine)).filter((x) => x.kind === 'final')[0];
    const vendor = (b.vendor_id ? one('SELECT name FROM vendors WHERE id=?', b.vendor_id)?.name : '') || (t.vendor_id ? one('SELECT name FROM vendors WHERE id=?', t.vendor_id)?.name : '');
    const veh = b.vehicle_id ? vehicleName(b.vehicle_id) : '';
    const lines = [`${getSetting('business_name')}: trip for ${String(d.name).split(' ')[0]}`, `${b.label || `Bus ${n + 1}`} of ${buses.length}${veh ? ` (${veh})` : ''}`, fmtWhen(t.depart_at), vendor ? `Vendor: ${vendor}` : '', first?.address ? `Pickup: ${first.address}` : '', last?.address ? `Final drop-off: ${last.address}` : '', mine.length > 2 ? `${mine.length} stops in all` : '', 'Open your trip, call and update status:', busDriverLink(trip_id, b.id)].filter(Boolean);
    out.push(await sendSMS(d.phone, lines.join('\n'), { kind: 'driver_trip', trip_id }));
    log('admin', 'trip.driver_texted', 'trip', trip_id, `${d.name} (${b.label || `Bus ${n + 1}`})`);
  }
  if (!out.length) throw Object.assign(new Error('Assign a driver to a bus first.'), { status: 400 });
  return out.find((r) => !r.ok) || out[0];
}
export async function textDriverTrip(trip_id, { bus_ids } = {}) {
  const t = tripDetail(trip_id); if (!t) throw Object.assign(new Error('Trip not found'), { status: 404 });
  if (cleanBuses(one('SELECT buses FROM trips WHERE id=?', trip_id)?.buses).length > 1) return textBusDrivers(trip_id, bus_ids);
  if (!t.driver) throw Object.assign(new Error('Assign a driver to this trip first.'), { status: 400 });
  const d = one('SELECT * FROM drivers WHERE id=?', t.driver_id);
  if (!d.phone) throw Object.assign(new Error(`${d.name} has no phone number. Add one on the Drivers page.`), { status: 400 });
  const stops = normItinerary(t.itinerary).filter((x) => x.kind !== 'start' && x.kind !== 'end');
  const first = stops.find((x) => x.kind === 'pickup'), last = customerItinerary(normItinerary(t.itinerary)).filter((x) => x.kind === 'final')[0];
  const vendor = t.vendor_id ? one('SELECT name FROM vendors WHERE id=?', t.vendor_id)?.name : '';
  const lines = [`${getSetting('business_name')}: trip for ${String(d.name).split(' ')[0]}`, fmtWhen(t.depart_at), vendor ? `Vendor: ${vendor}` : '', first?.address ? `Pickup: ${first.address}` : '', last?.address ? `Final drop-off: ${last.address}` : '', stops.length > 2 ? `${stops.length} stops in all` : '', t.passengers ? `Passengers: ${t.passengers}` : '', t.vehicle?.name ? `Vehicle: ${t.vehicle.name}` : '', 'Open your trip, call and update status:', tripDriverLink(trip_id)].filter(Boolean);
  const r = await sendSMS(d.phone, lines.join('\n'), { kind: 'driver_trip', trip_id });
  log('admin', 'trip.driver_texted', 'trip', trip_id, d.name);
  return r;
}
/** Tell the customer and/or the trip's on-site contact who the driver is. Only the driver and the vehicle are shared, never the vendor or anything about it. */
export async function sendDriverInfo(trip_id, { to = ['customer'], email = true, sms = true } = {}) {
  const t = tripDetail(trip_id); if (!t) throw Object.assign(new Error('Trip not found'), { status: 404 });
  if (!t.driver) throw Object.assign(new Error('Assign a driver to this trip first.'), { status: 400 });
  const first = normItinerary(t.itinerary).find((x) => x.kind === 'pickup' || x.kind === 'return_pickup');
  const lines = [`Your driver: ${t.driver.name}`, t.driver.phone ? `Driver's phone: ${t.driver.phone}` : '', t.vehicle?.name ? `Vehicle: ${t.vehicle.name}` : '', `Trip: ${fmtWhen(t.depart_at)}`, first?.address ? `Pickup: ${first.address}` : ''].filter(Boolean);
  const out = { customer: null, contact: null };
  const want = new Set(to);
  if (want.has('customer')) {
    const c = t.customer || {}; out.customer = {};
    if (email) out.customer.email = c.email ? await sendEmail(c.email, `Your driver for ${fmtWhen(t.depart_at)}`, emailShell('Your driver', `<p>Hi ${esc(String(c.name || '').split(' ')[0])}, here are your driver's details for your trip.</p><p>${lines.map((l) => esc(l)).join('<br>')}</p><p>The driver will contact you on the day of the trip. Questions? Call ${esc(getSetting('phone'))}.</p>`)) : { ok: false, error: 'email skipped' };
    if (sms && c.phone) out.customer.sms = await textCustomer(c.id, `${getSetting('business_name')}\n${lines.join('\n')}`, 'driver_info', { trip_id, force: true });
  }
  if (want.has('contact')) {
    const ten = String(t.onsite_phone || '').replace(/\D/g, '').replace(/^1(\d{10})$/, '$1');
    if (ten.length !== 10) throw Object.assign(new Error('This trip has no on-site contact phone number.'), { status: 400 });
    const stop = one("SELECT 1 x FROM customers WHERE sms_stop_at IS NOT NULL AND replace(replace(replace(replace(replace(phone,'-',''),' ',''),'(',''),')',''),'+','') LIKE ?", `%${ten}`);
    out.contact = stop ? { ok: false, error: 'that number replied STOP' } : await sendSMS(ten, `${getSetting('business_name')}\n${lines.join('\n')}`, { kind: 'driver_info', trip_id });
  }
  log('admin', 'trip.driver_info_sent', 'trip', trip_id, [...want].join(', '));
  return out;
}
export async function sendDriverLink(driver_id, via = 'email') {
  const d = one('SELECT * FROM drivers WHERE id=?', driver_id);
  const url = link.driver(d);
  if (via === 'sms') return sendSMS(d.phone, `Get A Bus NY driver portal (no password needed):\n${url}`, { kind: 'driver_link' });
  return sendEmail(d.email, 'Your Get A Bus NY driver portal link', emailShell('Your driver portal', `<p>Hi ${esc(d.name.split(' ')[0])}, this link shows your assigned trips and customer contact info on the day of the trip. No password needed, don't share it.</p>`, { label: 'Open driver portal', url }));
}
export async function sendTripConfirmation(trip_id, o = {}) {
  const t = tripDetail(trip_id);
  const plan = mailPlan(t.customer.email, o);
  if (!plan.to.length) throw Object.assign(new Error('Customer has no email.'), { status: 400 });
  return sendEach(plan.to, `Trip confirmation ${t.ref} - ${fmtWhen(t.depart_at)}`, emailShell('Your trip is confirmed',
    `<p>Hi ${esc(t.customer.name.split(' ')[0])}, here are your trip details.</p>
     <p>${t.purpose ? `<b>Trip:</b> ${esc(t.purpose)}<br>` : ''}<b>Depart:</b> ${fmtWhen(t.depart_at)}<br><b>Return:</b> ${fmtWhen(t.return_at)}<br><b>Passengers:</b> ${t.passengers || '-'}<br><b>Vehicle:</b> ${esc(t.vehicle?.name || 'To be assigned')}</p>
     <p style="margin-bottom:4px"><b>Your itinerary</b></p>${itineraryHtml(t.itinerary, fmtWhen)}
     <p>Your driver will contact you on the day of the trip. Questions? Call ${esc(getSetting('phone'))}.</p>`, { label: 'Add to my calendar', url: `${BASE_URL()}/api/public/trip-ics/${t.ref}-${icsKey(t.id)}.ics` }));
}

// ---------- vendors / RFQs ----------
// Staff may revise the trip details before a company sees them. Optionally the revision is kept on the customer's request,
// with the original preserved and an internal note added.
function applyEdits(base, e) {
  const itinerary = normItinerary(e.itinerary);
  const flat = summarize(itinerary);
  const out = { ...base, purpose: String(e.purpose ?? base.purpose ?? '').slice(0, 80), passengers: Number(e.passengers) || null, vehicle_id: e.vehicle_id ? Number(e.vehicle_id) : null, comments: String(e.comments ?? base.comments ?? '').slice(0, 3000) };
  if (itinerary.length) Object.assign(out, { itinerary, pickup: flat.pickup, dropoff: flat.dropoff, stops: flat.stops, depart_at: e.depart_at || flat.depart_at, return_at: e.return_at || flat.return_at, trip_type: itinerary.some((x) => x.kind === 'return_pickup') ? 'round_trip' : 'one_way' });
  else Object.assign(out, { depart_at: e.depart_at || base.depart_at, return_at: e.return_at || '' });
  return out;
}
export async function sendRFQs({ request_id, trip_id, quote_id, vendor_ids, message, edits, save_to_request }) {
  let snap;
  if (quote_id) { // a draft quote sent out as a quote request to vendors
    const q = one('SELECT * FROM quotes WHERE id=?', quote_id); if (!q) throw Object.assign(new Error('Quote not found'), { status: 404 });
    let d = parse(q.trip, {}); if (edits) d = applyEdits(d, edits);
    request_id = request_id || q.request_id || null;
    snap = { purpose: d.purpose, itinerary: normItinerary(d.itinerary?.length ? d.itinerary : fromLegacy(d)), pickup: d.pickup, dropoff: d.dropoff, stops: d.stops, depart_at: d.depart_at, return_at: d.return_at, passengers: d.passengers, vehicle: d.vehicle_id ? one('SELECT name FROM vehicles WHERE id=?', d.vehicle_id)?.name : undefined, notes: d.notes, buses: cleanBuses(d.buses), more_trips: cleanMoreTrips(q.more_trips) };
  } else if (trip_id) { const t = one('SELECT * FROM trips WHERE id=?', trip_id); snap = { buses: cleanBuses(t.buses), purpose: t.purpose, itinerary: normItinerary(parse(t.itinerary, [])), pickup: t.pickup, dropoff: t.dropoff, stops: t.stops, depart_at: t.depart_at, return_at: t.return_at, passengers: t.passengers, vehicle: one('SELECT name FROM vehicles WHERE id=?', t.vehicle_id)?.name, notes: t.notes }; }
  else { const r = one('SELECT * FROM requests WHERE id=?', request_id); let d = parse(r.details, {});
    if (edits && request_id) { d = applyEdits(d, edits); if (save_to_request) saveRevision(r, d); } snap = { purpose: d.purpose, itinerary: normItinerary(d.itinerary), pickup: d.pickup, dropoff: d.dropoff, stops: d.stops, depart_at: d.depart_at, return_at: d.return_at, passengers: d.passengers, vehicle: d.vehicle_id ? one('SELECT name FROM vehicles WHERE id=?', d.vehicle_id)?.name : d.vehicle_pref, notes: d.comments }; }
  if (edits && trip_id) { const d = applyEdits({}, edits); snap = { ...snap, purpose: d.purpose, passengers: d.passengers, depart_at: d.depart_at, return_at: d.return_at, itinerary: d.itinerary || snap.itinerary, pickup: d.pickup ?? snap.pickup, dropoff: d.dropoff ?? snap.dropoff, stops: d.stops ?? snap.stops, vehicle: d.vehicle_id ? one('SELECT name FROM vehicles WHERE id=?', d.vehicle_id)?.name : snap.vehicle, notes: d.comments || snap.notes }; }
  const out = [];
  for (const vid of vendor_ids) {
    const v = one('SELECT * FROM vendors WHERE id=?', vid);
    if (!v) continue;
    const ref = randomRef('RFQ', 'rfqs', 'ref');
    const id = insert('rfqs', { ref, seq: nextSeq('rfqs'), request_id: request_id || null, trip_id: trip_id || null, quote_id: quote_id || null, vendor_id: vid, token: token(), status: 'sent', message, snapshot: snap, sent_at: now(), created_at: now() });
    const r = one('SELECT * FROM rfqs WHERE id=?', id);
    let res = { ok: false, error: 'Vendor has no email' };
    if (v.email) {
      res = await sendEmail(v.email, `Quote request ${ref}: ${snap.passengers || '?'} pax, ${fmtWhen(snap.depart_at)}`, emailShell(`Can you quote this trip?`,
        `<p>Hi ${esc(v.contact_name || v.name)},</p><p>We have a trip and would like your best price.</p>
         <p>${snap.purpose ? `<b>Trip:</b> ${esc(snap.purpose)}<br>` : ''}<b>Depart:</b> ${fmtWhen(snap.depart_at)}<br><b>Return:</b> ${fmtWhen(snap.return_at)}<br><b>Passengers:</b> ${snap.passengers || '-'}<br>${cleanBuses(snap.buses).length ? `<b>Buses needed:</b> ${esc(busSummary(cleanBuses(snap.buses), vehicleName))}` : `<b>Vehicle wanted:</b> ${esc(snap.vehicle || 'Any suitable')}`}</p>
         <p style="margin-bottom:4px"><b>${(snap.more_trips || []).length ? 'Trip 1: ' : ''}Itinerary</b></p>${itineraryHtml((snap.itinerary?.length ? snap.itinerary : fromLegacy(snap)), fmtWhen, { buses: cleanBuses(snap.buses), nameOf: vehicleName })}${moreTripsHtml({ more_trips: snap.more_trips || [] })}
         ${message ? `<p>${esc(message)}</p>` : ''}<p>You can reply to this email with your price, or use the link below to type your price and notes. No login is needed. If you cannot do this trip, a quick note saying so helps us plan.</p>`, { label: 'Send my price', url: `${(process.env.BASE_URL || '').replace(/\/$/, '')}/r/${r.token}` }));
    }
    if (getSetting('fu_enabled') === '1') { const h = Number(getSetting('fu_rfq_hours')); if (h) scheduleAuto('rfq', id, 'rfq_nudge', addHours(new Date(), h)); }
    out.push({ rfq_id: id, vendor_id: vid, email: res });
  }
  log('admin', 'rfq.sent', trip_id ? 'trip' : 'request', trip_id || request_id, `${out.length} vendors`);
  return out;
}

function saveRevision(r, d) {
  const first = r.original_details == null;
  const note = `Revised by staff before sending to vendors (${localDate()}). The customer's original request is kept; open the lead and choose "View original request".`;
  update('requests', r.id, { details: d, original_details: first ? r.details : r.original_details, notes: [r.notes, note].filter(Boolean).join('\n'), updated_at: now() });
  log('admin', 'request.revised', 'request', r.id);
}

function rfqTrip(r) {
  let tripId = r.trip_id;
  if (!tripId && r.quote_id) tripId = one('SELECT id FROM trips WHERE quote_id=? ORDER BY id', r.quote_id)?.id;
  if (!tripId && r.request_id) tripId = one('SELECT t.id FROM trips t JOIN quotes q ON q.id=t.quote_id WHERE q.request_id=? ORDER BY t.id DESC', r.request_id)?.id;
  return tripId ? one('SELECT * FROM trips WHERE id=?', tripId) : null;
}
export async function acceptRFQ(id, o = {}) {
  const r = one('SELECT * FROM rfqs WHERE id=?', id);
  if (!r) throw Object.assign(new Error('RFQ not found'), { status: 404 });
  const price = o.price_cents != null && o.price_cents !== '' ? Math.max(0, Math.round(Number(o.price_cents))) : r.price_cents || 0;
  if (!(price > 0)) throw Object.assign(new Error('Enter the price for this vendor.'), { status: 400 });
  const upd = { status: 'accepted', price_cents: price, awarded_at: now(), closed_by: null };
  if (o.vehicle != null) upd.offered_vehicle = String(o.vehicle).slice(0, 200);
  if (o.notes != null) upd.response_notes = String(o.notes).slice(0, 1000);
  tx(() => {
    update('rfqs', id, upd);
    run("UPDATE rfqs SET status='closed', closed_by=? WHERE id<>? AND status IN ('sent','responded') AND ((request_id IS NOT NULL AND request_id=?) OR (trip_id IS NOT NULL AND trip_id=?) OR (quote_id IS NOT NULL AND quote_id=?))", id, id, r.request_id ?? -1, r.trip_id ?? -1, r.quote_id ?? -1);
    const t = rfqTrip(r);
    if (t) update('trips', t.id, { vendor_id: r.vendor_id, vendor_cost_cents: price, updated_at: now() });
  });
  const v = one('SELECT * FROM vendors WHERE id=?', r.vendor_id);
  if (v?.email && o.notify !== false) sendEmail(v.email, `You got the trip - ${r.ref}`, emailShell('Your quote was accepted', `<p>We'd like to book this trip with you at <b>${money(price)}</b>.${upd.offered_vehicle ? ` Vehicle: ${esc(upd.offered_vehicle)}.` : ''} We'll follow up with final details shortly.</p>${o.message ? `<p>${esc(o.message)}</p>` : ''}`)).catch(() => {});
  log('admin', 'rfq.accepted', 'rfq', id, `${v?.name} ${money(price)}`);
}

/** Take an award back: the trip loses the vendor and cost, and the requests that were closed when it was awarded reopen. */
export async function retractRFQ(id, { notify = false, message = '' } = {}) {
  const r = one('SELECT * FROM rfqs WHERE id=?', id);
  if (!r) throw Object.assign(new Error('RFQ not found'), { status: 404 });
  if (r.status !== 'accepted') throw Object.assign(new Error('This request is not awarded.'), { status: 400 });
  tx(() => {
    update('rfqs', id, { status: r.price_cents ? 'responded' : 'sent', awarded_at: null });
    const reopen = "UPDATE rfqs SET status=CASE WHEN price_cents>0 THEN 'responded' ELSE 'sent' END, closed_by=NULL WHERE status='closed' AND id<>?";
    // Awards made before closures were tracked have no marker, so every closed sibling of that trip/request reopens. Hand-closed ones (closed_by -1) stay closed.
    if (r.awarded_at) run(reopen + ' AND closed_by=?', id, id);
    else run(reopen + ' AND (closed_by=? OR closed_by IS NULL) AND ((request_id IS NOT NULL AND request_id=?) OR (trip_id IS NOT NULL AND trip_id=?) OR (quote_id IS NOT NULL AND quote_id=?))', id, id, r.request_id ?? -1, r.trip_id ?? -1, r.quote_id ?? -1);
    const t = rfqTrip(r);
    if (t && t.vendor_id === r.vendor_id) update('trips', t.id, { vendor_id: null, vendor_cost_cents: 0, updated_at: now() });
  });
  const v = one('SELECT * FROM vendors WHERE id=?', r.vendor_id);
  if (notify && v?.email) await sendEmail(v.email, `Update on ${r.ref}: trip no longer awarded`, emailShell('This trip is no longer booked with you', `<p>Hi ${esc(v.contact_name || v.name)}, we have to take this trip back and will not be using you for it. We're sorry for the change and appreciate your time.</p>${message ? `<p>${esc(message)}</p>` : ''}`)).catch(() => {});
  log('admin', 'rfq.retracted', 'rfq', id, v?.name);
}

/** Email the awarded vendor the current itinerary (from the trip if there is one, else the request). */
export async function sendRFQUpdate(id, message = '') {
  const r = one('SELECT * FROM rfqs WHERE id=?', id);
  if (!r) throw Object.assign(new Error('RFQ not found'), { status: 404 });
  const v = one('SELECT * FROM vendors WHERE id=?', r.vendor_id);
  if (!v?.email) throw Object.assign(new Error('This vendor has no email address.'), { status: 400 });
  const old = parse(r.snapshot, {});
  const t = rfqTrip(r);
  let cur;
  if (t) cur = { purpose: t.purpose, itinerary: normItinerary(parse(t.itinerary, [])), pickup: t.pickup, dropoff: t.dropoff, stops: t.stops, depart_at: t.depart_at, return_at: t.return_at, passengers: t.passengers, vehicle: one('SELECT name FROM vehicles WHERE id=?', t.vehicle_id)?.name, notes: t.notes };
  else if (r.request_id) { const rq = one('SELECT * FROM requests WHERE id=?', r.request_id); const d = parse(rq.details, {}); cur = { purpose: d.purpose, itinerary: normItinerary(d.itinerary), pickup: d.pickup, dropoff: d.dropoff, stops: d.stops, depart_at: d.depart_at, return_at: d.return_at, passengers: d.passengers, vehicle: old.vehicle, notes: d.comments }; }
  else cur = old;
  update('rfqs', id, { snapshot: cur });
  const it = (cur.itinerary?.length ? cur.itinerary : fromLegacy(cur));
  const res = await sendEmail(v.email, `UPDATED itinerary ${r.ref}: ${cur.passengers || '?'} pax, ${fmtWhen(cur.depart_at)}`, emailShell('Updated itinerary',
    `<p>Hi ${esc(v.contact_name || v.name)},</p><p><b>This replaces the earlier details for this trip.</b> Please use the itinerary below.</p>
     <p>${cur.purpose ? `<b>Trip:</b> ${esc(cur.purpose)}<br>` : ''}<b>Depart:</b> ${fmtWhen(cur.depart_at)}<br><b>Return:</b> ${fmtWhen(cur.return_at)}<br><b>Passengers:</b> ${cur.passengers || '-'}<br>${r.price_cents ? `<b>Agreed price:</b> ${money(r.price_cents)}<br>` : ''}</p>
     <p style="margin-bottom:4px"><b>Itinerary</b></p>${itineraryHtml(it, fmtWhen)}
     ${message ? `<p>${esc(message)}</p>` : ''}<p>Please reply to confirm you can still do it, or call us right away if anything is a problem.</p>`));
  log('admin', 'rfq.update_sent', 'rfq', id, v.name);
  return res;
}

// ---------- follow-ups ----------
export function scheduleAuto(entity_type, entity_id, kind, due) {
  return insert('followups', { entity_type, entity_id, kind, channel: 'email', due_at: due.toISOString(), status: 'pending', auto: 1, created_at: now() });
}
export function scheduleTask(entity_type, entity_id, kind, subject, due, body = '') {
  return insert('followups', { entity_type, entity_id, kind, channel: 'task', subject, body, due_at: due.toISOString(), status: 'pending', auto: 0, created_at: now() });
}
export function scheduleTripFollowups(trip_id) {
  if (getSetting('fu_enabled') !== '1') return;
  const t = one('SELECT * FROM trips WHERE id=?', trip_id);
  const dep = localToDate(t.depart_at), ret = localToDate(t.return_at || t.depart_at);
  const h = Number(getSetting('fu_trip_confirm_hours'));
  if (dep && h) scheduleAuto('trip', trip_id, 'trip_confirm', addHours(dep, -h));
  const d = Number(getSetting('fu_trip_thanks_days'));
  if (ret && d) scheduleAuto('trip', trip_id, 'trip_thanks', addDays(ret, d));
}

/** Decide whether an auto follow-up should still go out, and build the email. */
function composeFollowup(f) {
  if (f.entity_type === 'quote') {
    const q = one('SELECT * FROM quotes WHERE id=?', f.entity_id);
    if (!q || q.status !== 'sent') return null;
    const c = customerOf(q.customer_id);
    return { to: c.email, subject: `Still need a bus? Quote ${q.number}`, html: emailShell('Just checking in', `<p>Hi ${esc((c.name || '').split(' ')[0])}, we sent over quote ${q.number} (${money(q.total_cents)}) and wanted to make sure you got it. Dates can fill up, especially weekends, reply with any questions or changes and we'll update it.</p>`, { label: 'View your quote', url: link.quote(q) }) };
  }
  if (f.entity_type === 'invoice') {
    const i = one('SELECT * FROM invoices WHERE id=?', f.entity_id);
    if (!i || !['sent', 'partial'].includes(i.status)) return null;
    const c = customerOf(i.customer_id);
    const late = i.due_date && i.due_date < localDate();
    return { to: c.email, subject: late ? `Past due: invoice ${i.number}` : `Reminder: invoice ${i.number} due ${fmtDate(i.due_date)}`, html: emailShell(late ? 'Your invoice is past due' : 'Payment reminder', `<p>Hi ${esc((c.name || '').split(' ')[0])}, invoice ${i.number} has a balance of <b>${money(invoiceBalance(i))}</b>${i.due_date ? `, due ${fmtDate(i.due_date)}` : ''}. If you already paid, thank you, ignore this note.</p>`, { label: 'View invoice', url: link.pay(i) }) };
  }
  if (f.entity_type === 'trip') {
    const t = one('SELECT * FROM trips WHERE id=?', f.entity_id);
    if (!t || t.status === 'cancelled') return null;
    const c = customerOf(t.customer_id);
    if (f.kind === 'trip_confirm') {
      if (!['booked', 'confirmed'].includes(t.status)) return null;
      textCustomer(c.id, `${getSetting('business_name')}\nReminder: your trip departs ${fmtWhen(t.depart_at)}\nfrom ${t.pickup || 'your pickup location'}.\n\nQuestions? ${getSetting('phone')}`, 'trip_reminder', { trip_id: t.id }).catch(() => {});
      return { to: c.email, subject: `Reminder: your trip ${fmtWhen(t.depart_at)}`, html: emailShell('Your trip is coming up', `<p>Pickup: <b>${esc(t.pickup || '')}</b><br>Time: <b>${fmtWhen(t.depart_at)}</b><br>Please have your group ready 10 minutes early. Your driver will call or text you before pickup. Need to change something? Call ${esc(getSetting('phone'))}.</p>`) };
    }
    if (f.kind === 'trip_thanks') { run('UPDATE trips SET review_sent_at=? WHERE id=?', now(), t.id); if (c.phone) textCustomer(c.id, reviewText(), 'review_request', { trip_id: t.id }).catch(() => {}); }
    return { to: c.email, subject: 'Thanks for riding with us', html: reviewEmail(c) };
  }
  if (f.entity_type === 'rfq') {
    const r = one('SELECT * FROM rfqs WHERE id=?', f.entity_id);
    if (!r || r.status !== 'sent') return null;
    const v = one('SELECT * FROM vendors WHERE id=?', r.vendor_id);
    return { to: v?.email, subject: `Reminder: quote request ${r.ref}`, html: emailShell('Still waiting on your price', `<p>We haven't heard back on quote request ${esc(r.ref)}. Please reply to this email with a price, or let us know if you cannot do the trip.</p>`) };
  }
  return null;
}

let running = false;
export async function runFollowups() {
  if (running) return 0;
  running = true;
  let n = 0;
  try {
    const due = all("SELECT * FROM followups WHERE status='pending' AND auto=1 AND due_at<=? ORDER BY due_at LIMIT 50", now());
    for (const f of due) {
      try {
        const msg = composeFollowup(f);
        if (!msg || !msg.to) { update('followups', f.id, { status: 'skipped', done_at: now(), result: msg ? 'no recipient' : 'no longer needed' }); continue; }
        const r = await sendEmail(msg.to, msg.subject, msg.html);
        update('followups', f.id, { status: r.ok ? 'sent' : 'failed', done_at: now(), subject: msg.subject, to_email: msg.to, result: r.error || r.status });
        n++;
      } catch (e) { update('followups', f.id, { status: 'failed', done_at: now(), result: e.message }); }
    }
    await flushSMS();
    checkInsuranceDaily();
    await syncInboundSms();
    // mark overdue invoices
    // (status stays sent/partial; "overdue" is derived from due_date in queries)
  } finally { running = false; }
  return n;
}

// ---------- analytics ----------
export function analytics(months = 12) {
  const since = new Date(); since.setMonth(since.getMonth() - months + 1); since.setDate(1);
  const s = localDate(since);
  const revenue = all("SELECT substr(created_at,1,7) m, SUM(amount_cents) c FROM payments WHERE status='succeeded' AND created_at>=? GROUP BY m ORDER BY m", s);
  const leads = all('SELECT substr(created_at,1,7) m, COUNT(*) c FROM requests WHERE created_at>=? GROUP BY m ORDER BY m', s);
  const bySource = all('SELECT COALESCE(source,\'unknown\') k, COUNT(*) c FROM requests GROUP BY k ORDER BY c DESC');
  const byRef = all("SELECT referred_by k, COUNT(*) c FROM requests WHERE referred_by<>'' AND referred_by IS NOT NULL GROUP BY k ORDER BY c DESC LIMIT 8");
  const funnel = {
    leads: one('SELECT COUNT(*) c FROM requests').c,
    quoted: one("SELECT COUNT(*) c FROM quotes WHERE status IN ('sent','accepted','declined','expired')").c,
    accepted: one("SELECT COUNT(*) c FROM quotes WHERE status='accepted'").c,
    completed: one("SELECT COUNT(*) c FROM trips WHERE status='completed'").c,
  };
  const quoteStats = one("SELECT COUNT(*) n, COALESCE(AVG(total_cents),0) avg FROM quotes WHERE status IN ('sent','accepted','declined','expired')");
  const margin = one("SELECT COALESCE(SUM(price_cents),0) rev, COALESCE(SUM(vendor_cost_cents),0) cost FROM trips WHERE vendor_id IS NOT NULL AND status<>'cancelled'");
  const topVehicles = all("SELECT v.name k, COUNT(*) c, SUM(t.price_cents) rev FROM trips t JOIN vehicles v ON v.id=t.vehicle_id WHERE t.status<>'cancelled' GROUP BY v.id ORDER BY c DESC LIMIT 8");
  const topVendors = all("SELECT v.name k, COUNT(*) c, SUM(t.vendor_cost_cents) cost, SUM(t.price_cents) rev FROM trips t JOIN vendors v ON v.id=t.vendor_id WHERE t.status<>'cancelled' GROUP BY v.id ORDER BY c DESC LIMIT 8");
  const topCustomers = all("SELECT c.name k, COUNT(*) c, SUM(t.price_cents) rev FROM trips t JOIN customers c ON c.id=t.customer_id WHERE t.status<>'cancelled' GROUP BY c.id ORDER BY rev DESC LIMIT 8");
  const today = localDate();
  const ar = one("SELECT COALESCE(SUM(total_cents-amount_paid_cents),0) open, COALESCE(SUM(CASE WHEN due_date<? THEN total_cents-amount_paid_cents ELSE 0 END),0) overdue FROM invoices WHERE status IN ('sent','partial')", today);
  const vendorResp = one("SELECT COUNT(*) sent, SUM(CASE WHEN status IN ('responded','accepted','closed') THEN 1 ELSE 0 END) replied FROM rfqs");
  const gratuity = { total: one("SELECT COALESCE(SUM(gratuity_cents),0) s FROM invoices WHERE status='paid'").s, byDriver: all("SELECT COALESCE(d.name,'No driver assigned') k, SUM(i.gratuity_cents) c FROM invoices i LEFT JOIN trips t ON t.id=i.trip_id LEFT JOIN drivers d ON d.id=t.driver_id WHERE i.status='paid' AND i.gratuity_cents>0 GROUP BY k ORDER BY c DESC LIMIT 12") };
  return { gratuity, revenue, leads, bySource, byRef, funnel, quoteStats, margin, topVehicles, topVendors, topCustomers, ar, vendorResp, win_rate: funnel.quoted ? funnel.accepted / funnel.quoted : 0 };
}

export function dashboard() {
  const today = localDate();
  const ym = today.slice(0, 7);
  const weekEnd = localDate(addDays(new Date(), 7));
  return {
    new_leads: one("SELECT COUNT(*) c FROM requests WHERE status='new'").c,
    quotes_out: one("SELECT COUNT(*) c, COALESCE(SUM(total_cents),0) v FROM quotes WHERE status='sent'"),
    unpaid: one("SELECT COUNT(*) c, COALESCE(SUM(total_cents-amount_paid_cents),0) v FROM invoices WHERE status IN ('sent','partial')"),
    overdue: one("SELECT COUNT(*) c FROM invoices WHERE status IN ('sent','partial') AND due_date<?", today).c,
    revenue_mtd: one("SELECT COALESCE(SUM(amount_cents),0) v FROM payments WHERE status='succeeded' AND substr(created_at,1,7)=?", ym).v,
    trips_week: all("SELECT t.*, c.name customer_name, v.name vehicle_name, d.name driver_name FROM trips t LEFT JOIN customers c ON c.id=t.customer_id LEFT JOIN vehicles v ON v.id=t.vehicle_id LEFT JOIN drivers d ON d.id=t.driver_id WHERE t.status NOT IN ('cancelled','completed') AND substr(t.depart_at,1,10)>=? AND substr(t.depart_at,1,10)<=? ORDER BY t.depart_at", today, weekEnd),
    unassigned: one("SELECT COUNT(*) c FROM trips WHERE status IN ('booked','confirmed') AND (driver_id IS NULL OR vehicle_id IS NULL) AND substr(depart_at,1,10)>=?", today).c,
    insurance: insuranceAlerts(),
    followups_due: all("SELECT * FROM followups WHERE status='pending' AND auto=0 AND due_at<=? ORDER BY due_at LIMIT 20", addHours(new Date(), 12).toISOString()),
    rfqs_waiting: one("SELECT COUNT(*) c FROM rfqs WHERE status='responded'").c,
    unread_messages: one("SELECT COUNT(*) c FROM messages WHERE status='new'").c,
    activity: all('SELECT * FROM activity ORDER BY id DESC LIMIT 15'),
  };
}

// ---------- text messages (SimpleSender). Only to customers who opted in; Shabbos-aware quiet window ----------
export function toE164(p) {
  const d = String(p || '').replace(/[^\d+]/g, '');
  if (d.startsWith('+')) return d.length >= 11 ? d : null;
  if (d.length === 10) return '+1' + d;
  if (d.length === 11 && d.startsWith('1')) return '+' + d;
  return null;
}
const DOW = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
function weekMin(str) { const m = /^(\w{3})\w*\s+(\d{1,2}):(\d\d)/.exec(String(str || '').trim()); return m ? (DOW[m[1].toLowerCase()] ?? 0) * 1440 + Number(m[2]) * 60 + Number(m[3]) : null; }
export function inQuietWindow(localMs = nowLocalMs()) {
  if (getSetting('sms_quiet_mode') !== 'weekly') return !!quietUntil();
  const a = weekMin(getSetting('sms_quiet_start')), b = weekMin(getSetting('sms_quiet_end'));
  if (a == null || b == null) return false;
  const d = new Date(localMs); const w = d.getUTCDay() * 1440 + d.getUTCHours() * 60 + d.getUTCMinutes();
  return a <= b ? w >= a && w < b : w >= a || w < b;
}
function quietEndsAt() { // first real moment after the quiet window ends
  if (getSetting('sms_quiet_mode') !== 'weekly') { const u = quietUntil(); if (u) return new Date(u.getTime() + 2 * 60000); }
  let t = Date.now();
  for (let i = 0; i < 400 && inQuietWindow(nowLocalMs() + (t - Date.now())); i++) t += 15 * 60000;
  return new Date(t);
}
export const SMS_GROUPS = { quotes: 'Quote updates', payments: 'Payment receipts', reminders: 'Trip reminders', driver: 'Driver on the way or arrived', reviews: 'Review request after the trip' };
const KIND_GROUP = { request_received: 'quotes', quote_sent: 'quotes', payment: 'payments', trip_reminder: 'reminders', driver_en_route: 'driver', driver_arrived: 'driver', review_request: 'reviews' };
export async function textCustomer(customer_id, bodyIn, kind, { trip_id, force = false, override = false } = {}) {
  const c = customerOf(customer_id);
  if (!c.id || !c.phone) return { ok: false, error: 'no phone' };
  if (!override && c.sms_stop_at) return { ok: false, error: 'customer replied STOP, so no texts are sent' };
  const group = KIND_GROUP[kind];
  const on = String(getSetting('sms_groups_on') || '').split(',').map((x) => x.trim());
  if (!override && group && !on.includes(group)) return { ok: false, error: 'this kind of text is turned off in Settings' };
  if (getSetting('sms_enabled') !== '1') return { ok: false, error: 'texts are turned off' };
  const to = toE164(c.phone); if (!to) return { ok: false, error: 'invalid phone number' };
  if (testCtx.getStore()) return smsRaw(to, String(bodyIn));
  // the first text a customer ever gets tells them how to stop
  let body = String(bodyIn);
  if (!/\bSTOP\b/i.test(body) && !one("SELECT 1 x FROM sms_log WHERE customer_id=? AND direction='out'", customer_id)) body += '\n\nReply STOP to opt out.';
  const defer = !force && inQuietWindow();
  const id = insert('sms_log', { to_phone: to, body: String(body).slice(0, 1000), kind, status: defer ? 'queued' : 'sending', customer_id, trip_id: trip_id || null, direction: 'out', send_after: defer ? quietEndsAt().toISOString() : null, created_at: now() });
  if (defer) return { ok: true, queued: true };
  return deliverSMS(id);
}
async function deliverSMS(id) {
  const m = one('SELECT * FROM sms_log WHERE id=?', id);
  const r = await smsRaw(m.to_phone, m.body);
  update('sms_log', id, { status: r.ok ? 'sent' : 'failed', error: r.error || null, provider_id: r.id || null, sent_at: now() });
  return r;
}
export async function flushSMS() {
  for (const m of all("SELECT id, customer_id FROM sms_log WHERE status='queued' AND send_after<=? LIMIT 25", now())) {
    if (customerOf(m.customer_id).sms_stop_at) { update('sms_log', m.id, { status: 'skipped', error: 'customer replied STOP' }); continue; }
    await deliverSMS(m.id);
  }
}

/** A customer texted us. STOP / START change their opt-in; anything else alerts the admins. */
export function handleInboundText(phone, body, provider_id) {
  const ten = String(phone || '').replace(/\D/g, '').slice(-10);
  if (provider_id && one('SELECT 1 x FROM sms_log WHERE provider_id=? AND direction=?', provider_id, 'in')) return false;
  const cust = ten ? one("SELECT * FROM customers WHERE replace(replace(replace(replace(replace(phone,'-',''),' ',''),'(',''),')',''),'+','') LIKE ?", `%${ten}`) : null;
  insert('sms_log', { to_phone: phone, body: String(body).slice(0, 1000), kind: 'reply', status: 'received', customer_id: cust?.id || null, direction: 'in', provider_id: provider_id || null, created_at: now(), sent_at: now() });
  const word = String(body || '').trim().toUpperCase();
  if (['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT'].includes(word)) {
    if (cust) { update('customers', cust.id, { sms_optin: 0, sms_stop_at: now() }); log('customer', 'sms.opt_out', 'customer', cust.id); }
    if (smsConfigured()) smsRaw(phone, 'You are unsubscribed and will not get more texts from us.').catch(() => {});
    return true;
  }
  if (['START', 'YES', 'UNSTOP'].includes(word)) {
    if (cust) { update('customers', cust.id, { sms_optin: 1, sms_optin_at: now(), sms_stop_at: null }); log('customer', 'sms.opt_in', 'customer', cust.id); }
    return true;
  }
  notifyOwner(`Text from ${cust?.name || phone}`, String(body), 'sms_reply').catch(() => {});
  return true;
}

let lastSync = 0;
/** SimpleSender has no inbound webhook, so poll its message list every couple of minutes. */
export async function syncInboundSms() {
  if (!smsConfigured() || Date.now() - lastSync < 120000) return 0;
  lastSync = Date.now();
  const own = String(getSetting('sms_own_number') || '').replace(/\D/g, '').slice(-10);
  if (!own) return 0;
  let n = 0;
  try {
    const r = await fetch(`${env('SMS_API_BASE').replace(/\/$/, '')}/v1/messages`, { headers: { Authorization: `Bearer ${env('SMS_API_KEY')}` } });
    if (!r.ok) return 0;
    const d = await r.json().catch(() => ({}));
    for (const m of Array.isArray(d.messages) ? d.messages : []) {
      const to = String(m.to ?? m.To ?? m.destination ?? m.recipient ?? '').replace(/\D/g, '').slice(-10);
      if (to !== own) continue; // only messages addressed to our number are inbound
      const from = m.from ?? m.sender ?? m.phone ?? m.msisdn ?? m.source, text = m.body ?? m.text ?? m.message ?? m.content;
      if (!from || typeof text !== 'string') continue;
      if (handleInboundText(String(from), text, m.id != null ? String(m.id) : m.message_id || m.sid || null)) n++;
    }
  } catch (e) { console.error('sms sync', e.message); }
  return n;
}

// ---------- review requests ----------
const reviewUrl = () => getSetting('google_review_url');
export const reviewText = () => `Thank you for riding with ${getSetting('business_name')}!${reviewUrl() ? `\n\nIf we did a good job, a quick Google review helps us a lot:\n${reviewUrl()}` : ''}\n\nReply STOP to opt out.`;
export function reviewEmail(c) {
  return emailShell('Thank you', `<p>Hi ${esc((c.name || '').split(' ')[0])}, thank you for choosing ${esc(getSetting('business_name'))}. If anything about your trip wasn't right, reply to this email and we'll make it right.</p>${reviewUrl() ? '<p>If it went well, a short Google review helps other groups find us.</p>' : ''}`, reviewUrl() ? { label: 'Leave a Google review', url: reviewUrl() } : null);
}
export async function sendReviewRequest(trip_id) {
  const t = tripDetail(trip_id);
  if (!getSetting('google_review_url')) throw Object.assign(new Error('Add your Google review link in Settings first.'), { status: 400 });
  const out = { email: null, sms: null };
  if (t.customer.email) out.email = await sendEmail(t.customer.email, 'Thanks for riding with us', reviewEmail(t.customer));
  if (t.customer.phone) out.sms = await textCustomer(t.customer.id, reviewText(), 'review_request', { trip_id, force: true });
  run('UPDATE trips SET review_sent_at=? WHERE id=?', now(), trip_id);
  log('admin', 'review.requested', 'trip', trip_id);
  return out;
}

// ---------- signed calendar links ----------
import crypto from 'node:crypto';
export const icsKey = (id) => crypto.createHmac('sha256', getSetting('cal_token')).update(String(id)).digest('hex').slice(0, 16);

// ---------- operator insurance tracking (plain dates, no guessing) ----------
export function insuranceStatus(expires, on = localDate()) {
  if (!expires) return { status: 'none', days: null };
  const days = Math.round((Date.parse(expires + 'T00:00:00Z') - Date.parse(on + 'T00:00:00Z')) / 86400000);
  return { status: days < 0 ? 'expired' : days <= 30 ? 'expiring' : 'ok', days };
}
export function insuranceAlerts() {
  return all("SELECT id,name,email,phone,insurance_carrier,insurance_expires FROM vendors WHERE active=1 AND insurance_expires IS NOT NULL AND insurance_expires<>''")
    .map((v) => ({ ...v, ...insuranceStatus(v.insurance_expires) })).filter((v) => v.status === 'expired' || v.status === 'expiring').sort((a, b) => a.days - b.days);
}
/** Once a day: tell the admins about insurance that is expired or about to be, at 30, 14, 7 and 3 days and when it lapses. */
export function checkInsuranceDaily() {
  const today = localDate();
  if (getSetting('ins_last_check') === today) return 0;
  setSetting('ins_last_check', today);
  const done = new Set(String(getSetting('ins_alerted') || '').split(',').filter(Boolean));
  let n = 0;
  for (const v of insuranceAlerts()) {
    const step = v.status === 'expired' ? 'expired' : [3, 7, 14, 30].find((t) => v.days <= t);
    const key = `${v.id}:${v.insurance_expires}:${step}`;
    if (done.has(key)) continue;
    done.add(key); n++;
    const when = v.status === 'expired' ? `expired ${-v.days} day${-v.days === 1 ? '' : 's'} ago` : v.days === 0 ? 'expires today' : `expires in ${v.days} day${v.days === 1 ? '' : 's'}`;
    notifyOwner(`Insurance ${when}: ${v.name}`, `${v.name} (${v.insurance_carrier || 'carrier not entered'}) insurance ${when} (${fmtDate(v.insurance_expires)}). Ask them for a new certificate of insurance before booking them.`, 'insurance').catch(() => {});
    if (step === 30 || step === 'expired') scheduleTask('vendor', v.id, 'insurance', `Get a new insurance certificate from ${v.name}`, new Date(), `Insurance ${when}.`);
  }
  setSetting('ins_alerted', [...done].slice(-400).join(','));
  return n;
}

// ---------- quote revisions: a record of exactly what changed ----------
const stopKey = (x) => `${x.kind}|${(x.address || '').toLowerCase()}`;
const stopLabel = (x) => `${KINDS[x.kind] || x.kind}: ${x.address}`;
export function diffQuote(a, b) {
  const out = [];
  const money2 = (c) => money(c);
  if (a.total_cents !== b.total_cents) out.push({ label: 'Total', from: money2(a.total_cents), to: money2(b.total_cents) });
  // price lines
  const la = parse(a.items, []), lb = parse(b.items, []);
  const ka = new Map(la.map((i) => [i.desc, i])), kb = new Map(lb.map((i) => [i.desc, i]));
  for (const [d, i] of kb) {
    const o = ka.get(d);
    if (!o) out.push({ label: `Line added: ${d}`, from: '', to: money2(Math.round(i.qty * i.unit_cents)) });
    else if (o.qty !== i.qty || o.unit_cents !== i.unit_cents) out.push({ label: `Line changed: ${d}`, from: `${o.qty} x ${money2(o.unit_cents)}`, to: `${i.qty} x ${money2(i.unit_cents)}` });
  }
  for (const [d, i] of ka) if (!kb.has(d)) out.push({ label: `Line removed: ${d}`, from: money2(Math.round(i.qty * i.unit_cents)), to: '' });
  if (Number(a.tax_rate) !== Number(b.tax_rate)) out.push({ label: 'Tax rate', from: `${a.tax_rate}%`, to: `${b.tax_rate}%` });
  if (Number(a.deposit_pct) !== Number(b.deposit_pct)) out.push({ label: 'Deposit', from: `${a.deposit_pct}%`, to: `${b.deposit_pct}%` });
  if ((a.valid_until || '') !== (b.valid_until || '')) out.push({ label: 'Valid until', from: fmtDate(a.valid_until), to: fmtDate(b.valid_until) });
  if ((a.notes || '') !== (b.notes || '')) out.push({ label: 'Note to customer', from: a.notes || '', to: b.notes || '' });
  // trip
  const ta = parse(a.trip, {}), tb = parse(b.trip, {});
  for (const [k, l] of [['depart_at', 'Departure'], ['return_at', 'Return'], ['passengers', 'Passengers'], ['purpose', 'Trip purpose']]) {
    if ((ta[k] || '') !== (tb[k] || '')) out.push({ label: l, from: k.endsWith('_at') ? fmtWhen(ta[k]) : String(ta[k] ?? ''), to: k.endsWith('_at') ? fmtWhen(tb[k]) : String(tb[k] ?? '') });
  }
  if ((ta.vehicle_id || null) !== (tb.vehicle_id || null)) {
    const nm = (id) => (id ? one('SELECT name FROM vehicles WHERE id=?', id)?.name || `#${id}` : 'Not chosen');
    out.push({ label: 'Vehicle', from: nm(ta.vehicle_id), to: nm(tb.vehicle_id) });
  }
  const ia = normItinerary(ta.itinerary), ib = normItinerary(tb.itinerary);
  const ma = new Map(ia.map((x) => [stopKey(x), x])), mb = new Map(ib.map((x) => [stopKey(x), x]));
  for (const [k, x] of mb) {
    const o = ma.get(k);
    if (!o) out.push({ label: `Stop added`, from: '', to: stopLabel(x) });
    else {
      if ((o.time || '') !== (x.time || '')) out.push({ label: `Time at ${x.address}`, from: o.time ? fmtWhen(o.time) : 'none', to: x.time ? fmtWhen(x.time) : 'none' });
      if ((o.wait_min || 0) !== (x.wait_min || 0)) out.push({ label: `Wait at ${x.address}`, from: `${o.wait_min || 0} min`, to: `${x.wait_min || 0} min` });
    }
  }
  for (const [k, x] of ma) if (!mb.has(k)) out.push({ label: 'Stop removed', from: stopLabel(x), to: '' });
  const oa = ia.map(stopKey).filter((k) => mb.has(k)), ob = ib.map(stopKey).filter((k) => ma.has(k));
  if (oa.join('\n') !== ob.join('\n')) out.push({ label: 'Stop order changed', from: '', to: '' });
  return out;
}
/** Call after a quote that the customer may have seen is edited. */
export function recordQuoteRevision(before, after, { by, reason } = {}) {
  const changes = diffQuote(before, after);
  if (!changes.length) return null;
  const rev = (before.revision || 1) + 1;
  const id = insert('quote_revisions', { quote_id: before.id, revision: rev, changed_at: now(), changed_by: by || 'system', reason: reason || null, changes, total_before: before.total_cents, total_after: after.total_cents, snapshot: before });
  update('quotes', before.id, { revision: rev });
  log(by, 'quote.revised', 'quote', before.id, `rev ${rev}: ${changes.length} change${changes.length === 1 ? '' : 's'}`);
  return id;
}
export const quoteRevisions = (quote_id) => all('SELECT * FROM quote_revisions WHERE quote_id=? ORDER BY revision DESC', quote_id).map((r) => ({ ...r, changes: parse(r.changes, []), snapshot: parse(r.snapshot, {}) }));
const changeLines = (changes) => changes.filter((c) => c.from || c.to).map((c) => `${c.label}${c.from && c.to ? `: ${c.from} to ${c.to}` : c.to ? `: ${c.to}` : c.from ? `: ${c.from}` : ''}`);
