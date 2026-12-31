process.env.HUMAN_CHECK = 'off';
// Extra recipients, one-time copies, and the printed quote.
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import assert from 'node:assert/strict';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-'));
const port = 6400 + Math.floor(Math.random() * 90), base = `http://localhost:${port}`;
const env = { ...process.env, PORT: String(port), DB_PATH: path.join(dir, 't.db'), DATA_DIR: dir, UPLOAD_DIR: dir, ADMIN_EMAIL: 't@t.com', ADMIN_PASSWORD: 'testpassword123', BASE_URL: base, SESSION_SECRET: 'x'.repeat(32) };
delete env.BREVO_API_KEY; delete env.RESEND_API_KEY;
const srv = spawn('node', ['--disable-warning=ExperimentalWarning', 'server.js'], { env, stdio: ['ignore', 'ignore', 'inherit'] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let cookie = '', csrf = '';
const call = async (m, p, b) => { const r = await fetch(base + '/api' + p, { method: m, headers: { 'content-type': 'application/json', cookie, ...(csrf ? { 'x-csrf-token': csrf } : {}) }, body: b ? JSON.stringify(b) : undefined }); const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(',').map((x) => x.split(';')[0]).join('; '); const ct = r.headers.get('content-type') || ''; return { status: r.status, body: ct.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer()), ct }; };
try {
  await sleep(4500);
  let r = await call('POST', '/admin/login', { email: 't@t.com', password: 'testpassword123' }); assert.equal(r.status, 200); csrf = r.body.csrf || csrf;
  const cust = (await call('POST', '/admin/customers', { name: 'Rita Recip', email: 'rita@example.com', phone: '5551234567' })).body.id;
  const trip = { purpose: 'Wedding', passengers: 50, depart_at: '2099-08-04T09:00', itinerary: [{ kind: 'pickup', address: '1 A St, Brooklyn NY' }, { kind: 'dropoff', address: '2 B St, Monsey NY' }] };
  const q = (await call('POST', '/admin/quotes', { customer_id: cust, title: 'Wedding shuttle', items: [{ desc: 'Full-size coach, 8 hours', qty: 1, unit_cents: 120000 }], tax_rate: 0, deposit_pct: 50, trip })).body;
  const outbox = async () => (await call('GET', '/admin/outbox')).body;
  const toList = async () => { const o = await outbox(); return (Array.isArray(o) ? o : o.rows || o.items || []).map((x) => x.to_addr); };
  // extra addresses go along with the customer
  r = await call('POST', `/admin/quotes/${q.id}/send`, { skip_sms: true, extra_to: 'boss@example.com, Sister@Example.com' }); assert.equal(r.status, 200, JSON.stringify(r.body));
  let to = await toList(); for (const e of ['rita@example.com', 'boss@example.com', 'sister@example.com']) assert.ok(to.includes(e), `${e} was emailed`);
  assert.equal((await call('GET', `/admin/quotes/${q.id}`)).body.status, 'sent');
  assert.equal((await call('GET', `/admin/quotes/${q.id}`)).body.cc_emails, 'boss@example.com, sister@example.com', 'the extra addresses are remembered on the quote');
  const nb = (await toList()).length; r = await call('POST', `/admin/quotes/${q.id}/send`, { skip_sms: true }); assert.equal(r.status, 200);
  assert.equal((await toList()).slice(nb).filter((x) => x === 'boss@example.com').length, 1, 'a later send reaches the remembered people without retyping');
  r = await call('POST', `/admin/quotes/${q.id}/send`, { skip_sms: true, extra_to: '' }); assert.equal((await call('GET', `/admin/quotes/${q.id}`)).body.cc_emails, '', 'clearing the field forgets them');
  // a bad address is refused, nothing goes out
  const before = (await toList()).length; r = await call('POST', `/admin/quotes/${q.id}/send`, { extra_to: 'nope' }); assert.equal(r.status, 400); assert.equal((await toList()).length, before);
  // one-time copy: only that address, quote status untouched
  const q2 = (await call('POST', '/admin/quotes', { customer_id: cust, title: 'Draft one', items: [{ desc: 'Bus', qty: 1, unit_cents: 50000 }], tax_rate: 0, trip })).body;
  const ritaBefore = (await toList()).filter((x) => x === 'rita@example.com').length;
  r = await call('POST', `/admin/quotes/${q2.id}/send`, { only_to: 'accountant@example.com' }); assert.equal(r.status, 200, JSON.stringify(r.body));
  to = await toList(); const n1 = to.filter((x) => x === 'accountant@example.com').length; assert.equal(n1, 1); assert.equal(to.filter((x) => x === 'rita@example.com').length, ritaBefore, 'the customer was not emailed again');
  assert.equal((await call('GET', `/admin/quotes/${q2.id}`)).body.status, 'draft', 'a one-time copy does not mark the quote sent');
  // invoice and agreement
  const inv = (await call('POST', '/admin/invoices', { customer_id: cust, title: 'Inv', items: [{ desc: 'Bus', qty: 1, unit_cents: 90000 }], tax_rate: 0 })).body;
  r = await call('POST', `/admin/invoices/${inv.id}/send`, { extra_to: 'ap@example.com' }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.ok((await toList()).includes('ap@example.com'));
  assert.equal((await call('GET', `/admin/invoices/${inv.id}`)).body.status, 'sent');
  assert.equal((await call('GET', `/admin/invoices/${inv.id}`)).body.cc_emails, 'ap@example.com', 'remembered on the invoice too');
  const inv2 = (await call('POST', '/admin/invoices', { customer_id: cust, title: 'Inv2', items: [{ desc: 'Bus', qty: 1, unit_cents: 90000 }], tax_rate: 0 })).body;
  r = await call('POST', `/admin/invoices/${inv2.id}/send`, { only_to: 'copy@example.com' }); assert.equal(r.status, 200); assert.equal((await call('GET', `/admin/invoices/${inv2.id}`)).body.status, 'draft', 'one-time invoice copy leaves it a draft');
  // a quote whose lines are $0.00 still shows them and can be sent
  const qz = (await call('POST', '/admin/quotes', { customer_id: cust, title: 'Included', items: [{ desc: 'Courtesy shuttle (included)', qty: 1, unit_cents: 0 }], tax_rate: 0, trip })).body;
  r = await call('POST', `/admin/quotes/${qz.id}/send`, { skip_sms: true }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal((await call('GET', `/admin/quotes/${qz.id}`)).body.status, 'sent');
  const qzTok = (await call('GET', `/admin/quotes/${qz.id}`)).body.token; assert.equal((await call('GET', `/public/quote/${qzTok}`)).body.items[0].desc, 'Courtesy shuttle (included)');
  assert.match(fs.readFileSync('public/quote.html', 'utf8'), /filter\(x=>x\.desc\|\|x\.unit_cents\)/, 'the quote page lists $0.00 lines');
  assert.match(fs.readFileSync('public/quote.html', 'utf8'), /confirmed once your deposit is confirmed with our billing department/, 'the quote page explains when the booking is confirmed');
  // the printed quote is a real PDF in the invoice layout
  r = await call('GET', `/admin/quotes/${q.id}/pdf`); assert.equal(r.status, 200); assert.match(r.ct, /pdf/); assert.equal(r.body.subarray(0, 4).toString(), '%PDF'); assert.ok(r.body.length > 2500);
  const tok = (await call('GET', `/admin/quotes/${q.id}`)).body.token;
  r = await call('GET', `/public/quote/${tok}/pdf`); assert.equal(r.status, 200); assert.equal(r.body.subarray(0, 4).toString(), '%PDF');
  r = await call('GET', `/public/quote/${(await call('GET', `/admin/quotes/${q2.id}`)).body.token}/pdf`); assert.equal(r.status, 404, 'a draft quote is not public');
  r = await call('GET', `/admin/invoices/${inv.id}/pdf`); assert.equal(r.body.subarray(0, 4).toString(), '%PDF', 'invoice PDF still works');
  console.log('Recipient and quote PDF checks passed.');
} finally { srv.kill(); }
