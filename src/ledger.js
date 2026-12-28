// The business ledger (all money in and out), invoice PDFs, and taking a one-off payment.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { cleanMoreTrips, cleanBuses, busSummary, customerItinerary, normItinerary, KINDS } from './itinerary.js';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { all, one, run, insert, update, now, token, randomRef, nextSeq, totals, parse, getSetting, localDate, log, cardFeeText } from './db.js';
import { invoiceTrips, recalcInvoice, recordPayment, sendInvoice, textCustomer, ensureCustomer, link, invoiceBalance, fmtDate } from './services.js';
import { chargeInvoice } from './cards.js';

const DIR = path.join(process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'ledger');
const bad = (m, status = 400) => Object.assign(new Error(m), { status });
const list = (k) => String(getSetting(k) || '').split(',').map((x) => x.trim()).filter(Boolean);
export const MAASER_PCT = 10; // fixed: ten percent of every dollar that comes in
export const ledgerOptions = () => ({ accounts: list('ledger_accounts'), paid_with: list('ledger_paid_with'), categories: list('ledger_categories'), maaser_pct: MAASER_PCT });
const maaserFor = (cents) => Math.round((cents * MAASER_PCT) / 100);

const METHODS = { card: 'Credit card (Stripe)', cash: 'Cash', check: 'Check', zelle: 'Zelle', ach: 'ACH / bank transfer', wire: 'Wire', other: 'Other', manual: 'Other', refund: 'Refund' };
const methodLabel = (m, stripe) => (m === 'refund' ? (stripe ? 'Refund to card (Stripe)' : 'Refund') : METHODS[m] || (m ? m[0].toUpperCase() + m.slice(1) : ''));
/** Card payments go through Stripe and cash is cash. Checks, Zelle and transfers land in the first account that is a bank account. */
const accountFor = (m) => {
  if (m === 'card' || m === 'refund') return 'Stripe';
  if (m === 'cash') return 'Cash';
  return list('ledger_accounts').find((a) => !/stripe|cash|credit card/i.test(a)) || '';
};

/** Mirror every completed payment and refund into the ledger (safe to call as often as you like). */
export function syncLedger() {
  const rows = all(`SELECT p.*, i.number inv_no, i.title inv_title, i.customer_id, c.name cname FROM payments p JOIN invoices i ON i.id=p.invoice_id LEFT JOIN customers c ON c.id=i.customer_id
    WHERE p.status='succeeded' AND NOT EXISTS (SELECT 1 FROM ledger l WHERE l.src='payment' AND l.src_id=p.id) ORDER BY p.id`);
  for (const p of rows) {
    const out = p.amount_cents < 0, cents = Math.abs(p.amount_cents) + (out ? 0 : Number(p.fee_cents) || 0);
    insert('ledger', {
      date: localDate(new Date(p.created_at)), direction: out ? 'out' : 'in', amount_cents: cents, vendor: p.cname || '', invoice_ref: p.inv_no, description: out ? `Refund: ${p.inv_title || p.inv_no}` : p.inv_title || 'Payment',
      paid_with: methodLabel(p.method, p.stripe_pi), account: accountFor(p.method), notes: [p.reference ? `Ref: ${p.reference}` : '', p.fee_cents ? `Includes a ${usd(p.fee_cents)} card processing fee` : '', p.note || ''].filter(Boolean).join('. '),
      maaser_cents: out ? 0 : maaserFor(cents), category: out ? 'Refunds' : 'Sales', src: 'payment', src_id: p.id, invoice_id: p.invoice_id, customer_id: p.customer_id || null, created_by: 'system', created_at: p.created_at, updated_at: now(),
    });
  }
  return rows.length;
}

const row = (r) => ({ ...r, signed_cents: r.direction === 'out' ? -r.amount_cents : r.amount_cents, auto: r.src === 'payment', has_file: !!r.file, file: undefined });

/** from/to are YYYY-MM-DD or 'all'. */
export function ledgerList({ from, to, direction, account, category, q, limit = 5000 } = {}) {
  syncLedger();
  const w = [], p = [];
  if (/^\d{4}-\d\d-\d\d$/.test(from || '')) { w.push('date>=?'); p.push(from); }
  if (/^\d{4}-\d\d-\d\d$/.test(to || '')) { w.push('date<=?'); p.push(to); }
  if (direction === 'in' || direction === 'out') { w.push('direction=?'); p.push(direction); }
  if (account) { w.push('account=?'); p.push(account); }
  if (category) { w.push('category=?'); p.push(category); }
  if (q) { w.push('(vendor LIKE ? OR invoice_ref LIKE ? OR description LIKE ? OR notes LIKE ? OR account LIKE ? OR paid_with LIKE ?)'); const x = `%${q}%`; p.push(x, x, x, x, x, x); }
  const where = w.length ? ' WHERE ' + w.join(' AND ') : '';
  const rows = all(`SELECT * FROM ledger${where} ORDER BY date DESC, id DESC LIMIT ?`, ...p, Math.min(Number(limit) || 5000, 20000)).map(row);
  const t = one(`SELECT COUNT(*) n, COALESCE(SUM(CASE WHEN direction='in' THEN amount_cents END),0) money_in, COALESCE(SUM(CASE WHEN direction='out' THEN amount_cents END),0) money_out, COALESCE(SUM(CASE WHEN direction='in' THEN maaser_cents END),0) maaser, COALESCE(SUM(CASE WHEN direction='in' AND maaser_given=0 THEN maaser_cents END),0) maaser_owed, COALESCE(SUM(CASE WHEN direction='in' AND maaser_given=1 THEN maaser_cents END),0) maaser_given FROM ledger${where}`, ...p);
  const byCategory = all(`SELECT COALESCE(NULLIF(category,''),'(none)') k, direction, SUM(amount_cents) c, COUNT(*) n FROM ledger${where} GROUP BY k, direction ORDER BY c DESC`, ...p);
  const balances = all("SELECT COALESCE(NULLIF(account,''),'(no account)') k, SUM(CASE direction WHEN 'in' THEN amount_cents ELSE -amount_cents END) net, COUNT(*) n FROM ledger GROUP BY k ORDER BY net DESC");
  return { rows, totals: { entries: t.n, money_in: t.money_in, money_out: t.money_out, net: t.money_in - t.money_out, maaser: t.maaser, maaser_owed: t.maaser_owed, maaser_given: t.maaser_given }, byCategory, balances, options: ledgerOptions() };
}

const clean = (b, locked) => {
  const o = {};
  const str = (k, n = 300) => { if (k in b) o[k] = String(b[k] ?? '').trim().slice(0, n); };
  ['vendor', 'invoice_ref', 'description', 'paid_with', 'account', 'category'].forEach((k) => str(k, 200)); str('notes', 2000);
  if (!locked) {
    if ('direction' in b) { if (!['in', 'out'].includes(b.direction)) throw bad('Choose money in or money out.'); o.direction = b.direction; }
    if ('amount_cents' in b) { const c = Math.round(Number(b.amount_cents)); if (!Number.isFinite(c) || c <= 0 || c > 10_000_000_000) throw bad('Enter an amount greater than zero.'); o.amount_cents = c; }
    if ('date' in b) { if (!/^\d{4}-\d\d-\d\d$/.test(String(b.date))) throw bad('Enter a date.'); o.date = b.date; }
    for (const k of ['vendor_id', 'trip_id', 'customer_id', 'invoice_id']) if (k in b) o[k] = Number(b[k]) || null;
  }
  return o;
};

export function ledgerCreate(b, actor) {
  const o = clean({ ...b, direction: b.direction, date: b.date || localDate() }, false);
  if (!o.direction || !o.amount_cents) throw bad('Enter an amount and choose money in or money out.');
  if (o.invoice_id) { const i = one('SELECT number, customer_id FROM invoices WHERE id=?', o.invoice_id); if (!i) throw bad('That invoice does not exist.'); o.invoice_ref = o.invoice_ref || i.number; o.customer_id = o.customer_id || i.customer_id; }
  if (o.vendor_id) { const v = one('SELECT name FROM vendors WHERE id=?', o.vendor_id); if (v && !o.vendor) o.vendor = v.name; }
  o.maaser_cents = o.direction === 'in' ? maaserFor(o.amount_cents) : 0;
  const id = insert('ledger', { ...o, src: null, src_id: null, created_by: actor, created_at: now(), updated_at: now() });
  log(actor, 'ledger.added', 'ledger', id, `${o.direction} ${o.amount_cents}`);
  if (b.maaser_given && o.direction === 'in') ledgerMaaser(id, true, actor);
  return one('SELECT * FROM ledger WHERE id=?', id);
}
export function ledgerUpdate(id, b, actor) {
  const r = one('SELECT * FROM ledger WHERE id=?', id); if (!r) throw bad('Not found', 404);
  const o = clean(b, r.src === 'payment');
  const dir = o.direction || r.direction, amt = o.amount_cents || r.amount_cents;
  if (o.direction || o.amount_cents) o.maaser_cents = dir === 'in' ? maaserFor(amt) : 0;
  update('ledger', id, { ...o, updated_at: now() });
  const linked = one('SELECT id FROM ledger WHERE maaser_of=?', id);
  if (linked && dir === 'out') { run('DELETE FROM ledger WHERE maaser_of=?', id); update('ledger', id, { maaser_given: 0, maaser_given_at: null }); }
  else if (linked && o.maaser_cents != null) update('ledger', linked.id, { amount_cents: o.maaser_cents, updated_at: now() });
  log(actor, 'ledger.edited', 'ledger', id);
  return one('SELECT * FROM ledger WHERE id=?', id);
}
/** After a manual payment is edited, make its ledger row match. */
export function syncPaymentToLedger(payment_id) {
  const p = one('SELECT * FROM payments WHERE id=?', payment_id); const l = one("SELECT * FROM ledger WHERE src='payment' AND src_id=?", payment_id);
  if (!p || !l) return;
  const cents = Math.abs(p.amount_cents) + (p.amount_cents < 0 ? 0 : Number(p.fee_cents) || 0);
  update('ledger', l.id, { date: localDate(new Date(p.created_at)), amount_cents: cents, paid_with: methodLabel(p.method, p.stripe_pi), account: accountFor(p.method), maaser_cents: l.direction === 'in' ? maaserFor(cents) : 0, notes: [p.reference ? `Ref: ${p.reference}` : '', p.fee_cents ? `Includes a ${usd(p.fee_cents)} card processing fee` : '', p.note || ''].filter(Boolean).join('. '), updated_at: now() });
}
export function ledgerDelete(id, actor) {
  const r = one('SELECT * FROM ledger WHERE id=?', id); if (!r) throw bad('Not found', 404);
  if (r.src === 'payment') throw bad('This entry comes from a payment on an invoice. To reverse it, refund the payment.');
  if (r.file) try { fs.unlinkSync(path.join(DIR, path.basename(r.file))); } catch { /* already gone */ }
  run('DELETE FROM ledger WHERE maaser_of=?', id); // the charity expense made from this entry goes with it
  if (r.maaser_of) update('ledger', r.maaser_of, { maaser_given: 0, maaser_given_at: null }); // deleting the expense puts the maaser back to "not given"
  run('DELETE FROM ledger WHERE id=?', id); log(actor, 'ledger.deleted', 'ledger', id, `${r.direction} ${r.amount_cents}`);
}

/** Mark the maaser on a money-in entry as given (records the charity expense) or not given (removes that expense). */
export function ledgerMaaser(id, given, actor) {
  const r = one('SELECT * FROM ledger WHERE id=?', id); if (!r) throw bad('Not found', 404);
  if (r.direction !== 'in') throw bad('Maaser is only set aside on money that comes in.');
  const existing = one('SELECT id FROM ledger WHERE maaser_of=?', id);
  if (given && !existing) {
    insert('ledger', { date: localDate(), direction: 'out', amount_cents: r.maaser_cents, vendor: 'Charity (maaser)', invoice_ref: '', description: `Maaser on ${r.description || r.invoice_ref || 'income'}`, paid_with: '', account: '', category: 'Maaser', notes: `Ten percent of ${usd(r.amount_cents)} received ${r.date}`, maaser_cents: 0, maaser_of: id, src: null, src_id: null, created_by: actor, created_at: now(), updated_at: now() });
  } else if (!given && existing) run('DELETE FROM ledger WHERE id=?', existing.id);
  update('ledger', id, { maaser_given: given ? 1 : 0, maaser_given_at: given ? now() : null, updated_at: now() });
  log(actor, given ? 'ledger.maaser_given' : 'ledger.maaser_undone', 'ledger', id, usd(r.maaser_cents));
  return one('SELECT * FROM ledger WHERE id=?', id);
}

// ---- attachments (receipts, vendor invoices, bank statements)
const sniff = (b) => (b.subarray(0, 4).toString() === '%PDF' ? ['pdf', 'application/pdf'] : b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) ? ['png', 'image/png'] : b.subarray(0, 2).equals(Buffer.from([0xff, 0xd8])) ? ['jpg', 'image/jpeg'] : b.subarray(8, 12).toString() === 'WEBP' ? ['webp', 'image/webp'] : null);
export function ledgerAttach(id, buf, name, actor) {
  const r = one('SELECT * FROM ledger WHERE id=?', id); if (!r) throw bad('Not found', 404);
  if (!Buffer.isBuffer(buf) || buf.length < 16) throw bad('No file received.');
  const t = sniff(buf); if (!t) throw bad('Attach a PDF or a photo (JPG, PNG or WEBP).');
  fs.mkdirSync(DIR, { recursive: true });
  const file = `${id}-${crypto.randomBytes(8).toString('hex')}.${t[0]}`;
  fs.writeFileSync(path.join(DIR, file), buf);
  if (r.file) try { fs.unlinkSync(path.join(DIR, path.basename(r.file))); } catch { /* already gone */ }
  update('ledger', id, { file, file_name: String(name || `attachment.${t[0]}`).replace(/[\r\n"\\/]/g, '').slice(0, 120), file_type: t[1], updated_at: now() });
  log(actor, 'ledger.file', 'ledger', id, file);
}
export function ledgerFile(id) {
  const r = one('SELECT file, file_name, file_type FROM ledger WHERE id=?', id);
  if (!r?.file) return null;
  const f = path.join(DIR, path.basename(r.file)); return fs.existsSync(f) ? { path: f, name: r.file_name || r.file, type: r.file_type || 'application/octet-stream' } : null;
}
export function ledgerRemoveFile(id, actor) {
  const r = one('SELECT file FROM ledger WHERE id=?', id); if (!r) throw bad('Not found', 404);
  if (r.file) try { fs.unlinkSync(path.join(DIR, path.basename(r.file))); } catch { /* already gone */ }
  update('ledger', id, { file: null, file_name: null, file_type: null, updated_at: now() }); log(actor, 'ledger.file_removed', 'ledger', id);
}

// ---- invoice PDF (the document attached to every payment that came through an invoice)
const win = (s) => String(s ?? '').replace(/[^\x20-\x7E -ÿ]/g, '?');
const usd = (c) => (Number(c || 0) / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
async function renderPdf(d) {
  const { i, c, items, pays, quote } = d, label = quote ? 'Quote' : 'Invoice';
  const doc = await PDFDocument.create(); const font = await doc.embedFont(StandardFonts.Helvetica), bold = await doc.embedFont(StandardFonts.HelveticaBold);
  let logoImg = null; try { logoImg = await doc.embedPng(fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'public', 'img', 'logo.png'))); } catch { /* the name is printed instead */ }
  const W = 612, H = 792, L = 48, R = 564, BOT = 72;
  const navy = rgb(0.06, 0.13, 0.18), grey = rgb(0.38, 0.45, 0.5), lime = rgb(0.58, 0.75, 0.2), pale = rgb(0.955, 0.965, 0.97), rule = rgb(0.84, 0.87, 0.89), green = rgb(0.13, 0.45, 0.22);
  const biz = getSetting('business_name'), phone = getSetting('phone'), email = getSetting('email'), addr = getSetting('address');
  const site = String(process.env.BASE_URL || 'https://getabusny.com').replace(/^https?:\/\//, '').replace(/\/$/, '');
  const pages = []; let page, y;
  const wid = (s, size, f = font) => f.widthOfTextAtSize(win(s), size);
  const t = (s, { x = L, size = 10, f = font, color = navy, right = false, center = false, at = y } = {}) => { const str = win(s); const w = f.widthOfTextAtSize(str, size); page.drawText(str, { x: right ? x - w : center ? x - w / 2 : x, y: at, size, font: f, color }); };
  const wrap = (s, size, maxW, f = font) => { const out = []; for (const para of String(s ?? '').split(/\r?\n/)) { let cur = ''; for (const word of para.split(/\s+/)) { const tryS = cur ? `${cur} ${word}` : word; if (wid(tryS, size, f) <= maxW) cur = tryS; else { if (cur) out.push(cur); cur = word; } } out.push(cur); } return out; };
  const header = (first) => {
    page = doc.addPage([W, H]); pages.push(page); y = H - 48;
    if (first) {
      if (logoImg) { const lh = 44, lw = lh * (logoImg.width / logoImg.height); page.drawImage(logoImg, { x: L, y: y - lh + 6, width: lw, height: lh }); } else t(biz, { size: 20, f: bold, at: y - 14 });
      let ry = y + 2; t(biz, { x: R, right: true, size: 11, f: bold, at: ry }); ry -= 13;
      for (const ln of [addr, phone, email, site]) if (ln) { t(ln, { x: R, right: true, size: 9.5, color: grey, at: ry }); ry -= 12; }
      y -= 56; page.drawRectangle({ x: L, y: y, width: R - L, height: 2.5, color: lime }); y -= 30;
    } else { t(`${biz}   ${label} ${i.number}`, { size: 9, color: grey }); y -= 8; page.drawRectangle({ x: L, y, width: R - L, height: 0.8, color: rule }); y -= 24; }
  };
  const need = (h) => { if (y - h < BOT) header(false); };
  header(true);

  // title and status
  t(label.toUpperCase(), { size: 28, f: bold }); const paid = !quote && i.status === 'paid', void_ = i.status === 'void';
  const stText = quote ? d.status : void_ ? 'VOID' : paid ? 'PAID' : i.status === 'partial' ? 'PARTIALLY PAID' : 'PAYMENT DUE', stCol = void_ ? grey : paid || (quote && i.status === 'accepted') ? green : navy;
  { const sw = wid(stText, 10, bold) + 22; page.drawRectangle({ x: R - sw, y: y - 6, width: sw, height: 22, borderColor: stCol, borderWidth: 1.4 }); t(stText, { x: R - sw / 2, center: true, size: 10, f: bold, color: stCol, at: y }); }
  y -= 28;

  // bill to | details
  const top = y; const bt = [c.name, c.company, c.address, c.email, c.phone].filter(Boolean);
  t('BILL TO', { size: 8.5, f: bold, color: grey }); y -= 14; t(bt[0] || '', { size: 12, f: bold }); y -= 14; for (const ln of bt.slice(1)) { for (const w of wrap(ln, 10, 250)) { t(w, { color: grey }); y -= 13; } }
  const leftEnd = y; y = top;
  const kv = quote ? [['Quote number', i.number], ['Quote date', fmtDate(String(i.sent_at || i.created_at).slice(0, 10))], ['Valid until', i.valid_until ? fmtDate(i.valid_until) : 'Further notice']] : [['Invoice number', i.number], ['Invoice date', fmtDate(String(i.sent_at || i.created_at).slice(0, 10))], ['Due date', i.due_date ? fmtDate(i.due_date) : 'On receipt']];
  for (const [k, v] of kv) { t(k, { x: 340, color: grey }); t(v, { x: R, right: true, f: bold }); y -= 15; }
  y -= 4; page.drawRectangle({ x: 330, y: y - 8, width: R - 330, height: 26, color: pale }); t(quote ? 'Quote total' : 'Balance due', { x: 340, f: bold, at: y - 1 }); t(usd(quote ? i.total_cents : invoiceBalance(i)), { x: R - 10, right: true, size: 13, f: bold, at: y - 2 }); y -= 22;
  y = Math.min(y, leftEnd) - 12;

  // trips: one box each, so a quote with several trips shows them all, with their buses
  const tripsOnInvoice = d.trips;
  const vnm = (id) => one('SELECT name FROM vehicles WHERE id=?', id)?.name || '';
  tripsOnInvoice.forEach((tr, n) => {
    const stops2 = customerItinerary(normItinerary(parse(tr.itinerary, []))), buses = cleanBuses(tr.buses), mixed = new Set(buses.map((b) => vnm(b.vehicle_id))).size > 1;
    const bl = (id) => { const k = buses.findIndex((b) => b.id === id); return k < 0 ? '' : (buses[k].label || `Bus ${k + 1}`) + (mixed && vnm(buses[k].vehicle_id) ? ` (${vnm(buses[k].vehicle_id)})` : ''); };
    const rows = []; const meta = [tr.purpose, tr.depart_at ? `Departs ${fmtDate(String(tr.depart_at).slice(0, 10))} ${String(tr.depart_at).slice(11, 16)}` : '', tr.passengers ? `${tr.passengers} passengers` : ''].filter(Boolean).join('   |   ');
    if (meta) rows.push({ txt: meta, bold: true });
    if (buses.length > 1) rows.push({ txt: `Buses: ${busSummary(buses, vnm)}`, bold: true });
    stops2.forEach((x, k) => rows.push({ txt: `${k + 1}.  ${x.kind === 'final' ? 'Final drop-off' : KINDS[x.kind] || 'Stop'}: ${x.address}${x.time ? `   (${fmtDate(String(x.time).slice(0, 10))} ${String(x.time).slice(11, 16)})` : ''}${x.wait_min ? `   wait ${x.wait_min} min` : ''}${buses.length > 1 && x.bus_ids?.length ? `   served by ${x.bus_ids.map(bl).filter(Boolean).join(', ')}` : ''}` }));
    if (!rows.length) return;
    const lines = rows.flatMap((r) => wrap(r.txt, 9.5, R - L - 28).map((w, k) => ({ w, bold: r.bold && k === 0 })));
    const h = lines.length * 13 + 30; need(h + 10);
    page.drawRectangle({ x: L, y: y - h + 12, width: R - L, height: h, color: pale }); page.drawRectangle({ x: L, y: y - h + 12, width: 3, height: h, color: lime });
    t(tripsOnInvoice.length > 1 ? `TRIP ${n + 1} OF ${tripsOnInvoice.length}${n && tr.title ? ': ' + String(tr.title).replace(/ \(trip \d+\)$/, '').toUpperCase() : ''}` : 'TRIP DETAILS', { x: L + 14, size: 8.5, f: bold, color: grey }); y -= 15; for (const ln of lines) { t(ln.w, { x: L + 14, size: 9.5, f: ln.bold ? bold : font }); y -= 13; } y -= 22;
  });

  // items table
  const cQty = 380, cRate = 470;
  const thead = () => { need(40); page.drawRectangle({ x: L, y: y - 7, width: R - L, height: 22, color: navy }); const w = rgb(1, 1, 1); t('DESCRIPTION', { x: L + 10, size: 8.5, f: bold, color: w, at: y - 1 }); t('QTY', { x: cQty, right: true, size: 8.5, f: bold, color: w, at: y - 1 }); t('RATE', { x: cRate, right: true, size: 8.5, f: bold, color: w, at: y - 1 }); t('AMOUNT', { x: R - 10, right: true, size: 8.5, f: bold, color: w, at: y - 1 }); y -= 26; };
  thead(); let z = 0;
  for (const it of items) {
    const amt = Math.round((Number(it.qty) || 0) * (Number(it.unit_cents) || 0)); const lines = wrap(it.desc || '', 10, cQty - L - 60); const h = lines.length * 13 + 8;
    if (y - h < BOT) { header(false); thead(); }
    if (z++ % 2) page.drawRectangle({ x: L, y: y - h + 11, width: R - L, height: h, color: pale });
    lines.forEach((ln, k) => { t(ln, { x: L + 10, at: y - k * 13 }); });
    t(String(it.qty ?? ''), { x: cQty, right: true }); t(usd(it.unit_cents), { x: cRate, right: true }); t(usd(amt), { x: R - 10, right: true }); y -= h;
  }
  page.drawRectangle({ x: L, y: y + 6, width: R - L, height: 0.8, color: rule }); y -= 16;

  // totals
  const row2 = (l, v, o = {}) => { need(20); t(l, { x: 340, f: o.f || font, color: o.color || navy, size: o.size || 10 }); t(v, { x: R - 10, right: true, f: o.f || font, color: o.color || navy, size: o.size || 10 }); y -= o.gap || 16; };
  row2('Subtotal', usd(i.subtotal_cents)); if (i.tax_cents) row2(`Tax (${i.tax_rate}%)`, usd(i.tax_cents)); if (i.gratuity_cents) row2('Gratuity', usd(i.gratuity_cents));
  page.drawRectangle({ x: 330, y: y + 12, width: R - 330, height: 0.8, color: navy }); y -= 4;
  if (!quote) row2('Total', usd(i.total_cents), { f: bold, size: 11.5, gap: 18 });
  if (!quote && i.amount_paid_cents) row2('Amount paid', `- ${usd(i.amount_paid_cents)}`, { color: green });
  y -= 6; need(30); page.drawRectangle({ x: 330, y: y - 9, width: R - 330, height: 26, color: lime }); t(quote ? 'Total' : 'Balance due', { x: 340, f: bold, size: 11, at: y - 1 }); t(usd(quote ? i.total_cents : invoiceBalance(i)), { x: R - 10, right: true, f: bold, size: 13, at: y - 2 }); y -= 30;
  if (quote && d.deposit_cents) { y -= 2; row2('Deposit to book', usd(d.deposit_cents), { color: grey }); y -= 10; }

  // payments received
  if (!quote && pays.length) { need(40 + pays.length * 14); t('PAYMENTS RECEIVED', { size: 8.5, f: bold, color: grey }); y -= 14; for (const p of pays) { t(`${fmtDate(localDate(new Date(p.created_at)))}   ${methodLabel(p.method, p.stripe_pi)}${p.reference ? '   ' + p.reference : ''}`, { color: grey }); t(usd(p.amount_cents), { x: R - 10, right: true }); y -= 14; } y -= 8; }
  // how to pay, fee notice, notes
  const blocks = [];
  if (quote) { if (i.status !== 'accepted' && i.status !== 'declined') blocks.push(['TO ACCEPT', `Review and accept this quote online at ${link.quote(i)}${d.deposit_cents ? `, then pay the ${usd(d.deposit_cents)} deposit to book your trip` : ''}. Questions? Call us at ${phone || 'the number above'}.`]); }
  else if (!paid && !void_) { blocks.push(['HOW TO PAY', `Pay securely online by card at ${link.pay(i)}. To pay another way, call us at ${phone || 'the number above'}.`]); }
  if (i.cc_fee_on && (i.cc_fee_pct || i.cc_fee_flat_cents)) blocks.push(['CARD PAYMENTS', cardFeeText(i, usd)]);
  if (i.notes) blocks.push(['NOTES', String(i.notes)]);
  for (const [h, body] of blocks) { const lines = wrap(body, 9.5, R - L); need(24 + lines.length * 12); t(h, { size: 8.5, f: bold, color: grey }); y -= 13; for (const ln of lines) { t(ln, { size: 9.5 }); y -= 12; } y -= 10; }

  // footer on every page
  pages[pages.length - 1].drawText('Thank you for your business.', { x: L, y: 62, size: 10.5, font: bold, color: navy });
  pages.forEach((pg, n) => {
    pg.drawRectangle({ x: L, y: 52, width: R - L, height: 0.8, color: rule });
    const f = [biz, phone, email, site].filter(Boolean).join('   |   '); const w = wid(f, 8.5);
    pg.drawText(win(f), { x: (W - w) / 2, y: 38, size: 8.5, font, color: grey });
    const pn = `Page ${n + 1} of ${pages.length}`; pg.drawText(pn, { x: R - wid(pn, 8), y: 26, size: 8, font, color: grey });
  });
  return Buffer.from(await doc.save());
}

export async function invoicePdf(invoice_id) {
  const i = one('SELECT * FROM invoices WHERE id=?', invoice_id); if (!i) throw bad('Invoice not found', 404);
  const c = one('SELECT name, company, email, phone, address FROM customers WHERE id=?', i.customer_id) || {};
  return renderPdf({ i, c, items: parse(i.items, []), pays: all("SELECT * FROM payments WHERE invoice_id=? AND status='succeeded' ORDER BY id", i.id), trips: invoiceTrips(i) });
}
/** A quote printed on the same professional layout as an invoice. */
export async function quotePdf(quote_id) {
  const q = one('SELECT * FROM quotes WHERE id=?', quote_id); if (!q) throw bad('Quote not found', 404);
  const c = one('SELECT name, company, email, phone, address FROM customers WHERE id=?', q.customer_id) || {};
  const t = parse(q.trip, {}); const asRow = (x, title) => ({ title, purpose: x.purpose, depart_at: x.depart_at, passengers: x.passengers, itinerary: JSON.stringify(x.itinerary || []), buses: JSON.stringify(x.buses || []) });
  const trips = [asRow(t, q.title), ...cleanMoreTrips(q.more_trips).map((m, n) => asRow(m, m.title || `${q.title || 'Trip'} (trip ${n + 2})`))].filter((x) => parse(x.itinerary, []).length);
  const status = { accepted: 'ACCEPTED', declined: 'DECLINED', draft: 'DRAFT', expired: 'EXPIRED' }[q.status] || 'QUOTE';
  return renderPdf({ quote: true, status, i: q, c, items: parse(q.items, []), pays: [], trips, deposit_cents: q.pay_full ? 0 : Math.round((q.total_cents * (q.deposit_pct || 0)) / 100) });
}

// ---- take a payment that is not part of a trip: it becomes a one-line invoice, so receipts, refunds, the pay page and the ledger all work
export async function quickPayment(b, actor) {
  const cents = Math.round(Number(b.amount_cents));
  if (!Number.isFinite(cents) || cents < 100 || cents > 100_000_000) throw bad('Enter an amount of at least $1.00.');
  const desc = String(b.description || '').trim().slice(0, 200) || 'Payment';
  const mode = ['link', 'received', 'card_on_file', 'enter_card'].includes(b.mode) ? b.mode : 'link';
  let customer_id = Number(b.customer_id) || null;
  if (!customer_id) {
    const name = String(b.name || '').trim();
    if (!name) throw bad('Pick a customer or type a name.');
    if (mode === 'link' && !b.email && !b.phone) throw bad('Add an email or phone number so the payment link can be sent.');
    customer_id = ensureCustomer({ name, email: String(b.email || '').trim(), phone: String(b.phone || '').trim(), company: b.company });
  }
  const c = one('SELECT * FROM customers WHERE id=?', customer_id); if (!c) throw bad('Customer not found.');
  const items = [{ desc, qty: 1, unit_cents: cents }];
  const id = insert('invoices', { number: randomRef('INV', 'invoices', 'number'), seq: nextSeq('invoices'), token: token(), customer_id, trip_id: null, quote_id: null, status: 'sent', title: desc, items, tax_rate: 0, ...totals(items, 0), deposit_cents: cents, due_date: localDate(), sent_at: now(), created_at: now(), updated_at: now() });
  recalcInvoice(id);
  let i = one('SELECT * FROM invoices WHERE id=?', id);
  const out = { invoice_id: id, number: i.number, url: link.pay(i) };
  if (mode === 'received') {
    recordPayment(id, { amount_cents: cents, method: ['cash', 'check', 'zelle', 'ach', 'wire', 'other'].includes(b.method) ? b.method : 'other', reference: String(b.reference || '').trim().slice(0, 120) || undefined, note: 'Payment taken in person', skip_email: !b.send_receipt_email, skip_sms: true }, actor);
    out.paid = true;
  } else if (mode === 'card_on_file') {
    await chargeInvoice(id, cents, actor); out.paid = true;
  } else if (mode === 'enter_card') {
    out.enter_card = true; // the staff member types the card next
  } else {
    if (b.send_email && c.email) await sendInvoice(id, actor, { skip_email: false });
    if (b.send_sms && c.phone) { const r = await textCustomer(customer_id, `${getSetting('business_name')}\nPayment link for ${usd(cents)}:\n${out.url}`, 'manual', { force: true }); out.sms = r.ok ? 'sent' : r.error; }
  }
  log(actor, 'payment.quick', 'invoice', id, `${usd(cents)} ${mode}`);
  return out;
}
