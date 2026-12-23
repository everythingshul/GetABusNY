// A draft quote can be sent out to vendors as a quote request; the vendor you award follows the quote onto the trip.
process.env.HUMAN_CHECK = 'off'; // the automated tests do not solve the anti-bot puzzle (it has its own test)
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qr-'));
const port = 6100 + Math.floor(Math.random() * 90), base = `http://localhost:${port}`;
const env = { ...process.env, PORT: String(port), DB_PATH: path.join(dir, 't.db'), DATA_DIR: dir, UPLOAD_DIR: dir, ADMIN_EMAIL: 't@t.com', ADMIN_PASSWORD: 'testpassword123', BASE_URL: base, SESSION_SECRET: 'x'.repeat(32) };
delete env.BREVO_API_KEY; delete env.RESEND_API_KEY; delete env.SMS_API_BASE;
const srv = spawn('node', ['--disable-warning=ExperimentalWarning', 'server.js'], { env, stdio: ['ignore', 'ignore', 'inherit'] });
let cookie = '';
const call = async (method, p, body) => { const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body == null ? undefined : JSON.stringify(body) }); const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0]; return { status: r.status, body: await r.json().catch(() => ({})) }; };
const q = (sql) => { const d = new DatabaseSync(path.join(dir, 't.db')); const r = d.prepare(sql).all(); d.close(); return r; };
try {
  await new Promise((r) => setTimeout(r, 4500));
  await call('POST', '/api/admin/login', { email: 't@t.com', password: 'testpassword123' });
  const A = '/api/admin';
  const cust = (await call('POST', `${A}/customers`, { name: 'Quote Customer', email: 'qcust@example.com', phone: '5551110000' })).body.id;
  const v1 = (await call('POST', `${A}/vendors`, { name: 'Hudson Coach', email: 'v1@example.com', active: 1 })).body.id;
  const v2 = (await call('POST', `${A}/vendors`, { name: 'Catskill Tours', email: 'v2@example.com', active: 1 })).body.id;
  const IT = [{ kind: 'pickup', address: '1 Quote St', time: '2099-09-01T08:00' }, { kind: 'stop', address: '5 Middle Rd' }, { kind: 'dropoff', address: '9 Final Ave' }];
  const quote = (await call('POST', `${A}/quotes`, { customer_id: cust, title: 'Draft for vendors', items: [{ desc: 'Bus', qty: 1, unit_cents: 150000 }], tax_rate: 0, deposit_pct: 50, trip: { purpose: 'Camp', passengers: 40, depart_at: '2099-09-01T08:00', itinerary: IT } })).body;
  assert.equal(quote.status, 'draft');

  // the draft goes out as a quote request to two vendors
  let r = await call('POST', `${A}/rfqs`, { quote_id: quote.id, vendor_ids: [v1, v2], message: 'Please quote.' }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.sent.length, 2);
  let list = (await call('GET', `${A}/rfqs?quote_id=${quote.id}`)).body; assert.equal(list.length, 2); assert.equal(list[0].quote_number, quote.number);
  const snap = JSON.parse(list[0].snapshot); assert.equal(snap.passengers, 40); assert.equal(snap.itinerary.length, 3); assert.equal(snap.itinerary[2].address, '9 Final Ave');
  const mail = q("SELECT to_addr, html FROM outbox WHERE to_addr LIKE 'v%@example.com'"); assert.equal(mail.length, 2, 'both vendors were emailed');
  assert.match(mail[0].html, /1 Quote St/); assert.ok(!/Quote Customer|qcust@example|5551110000/.test(mail[0].html), 'the customer is never shown to a vendor');
  assert.equal((await call('GET', `${A}/quotes/${quote.id}`)).body.status, 'draft', 'sending a request does not send the quote');
  assert.equal((await call('GET', `${A}/rfqs`)).body.filter((x) => x.quote_id === quote.id).length, 2);

  // changes made in the request window go to the vendors without touching the quote
  r = await call('POST', `${A}/rfqs`, { quote_id: quote.id, vendor_ids: [v1], edits: { purpose: 'Camp', passengers: 55, depart_at: '2099-09-01T09:00', itinerary: IT } }); assert.equal(r.status, 200);
  const newest = (await call('GET', `${A}/rfqs?quote_id=${quote.id}`)).body[0]; assert.equal(JSON.parse(newest.snapshot).passengers, 55); assert.equal(JSON.parse((await call('GET', `${A}/quotes/${quote.id}`)).body.trip).passengers, 40, 'the quote is unchanged');
  assert.equal((await call('POST', `${A}/rfqs`, { quote_id: 99999, vendor_ids: [v1] })).status, 404);

  // a reply is recorded and awarded while the quote is still a draft; the others close
  const first = list.find((x) => x.vendor_id === v2);
  assert.equal((await call('POST', `${A}/rfqs/${first.id}/reply`, { price: 1100, vehicle: 'MCI', notes: 'fuel included' })).status, 200);
  assert.equal((await call('POST', `${A}/rfqs/${first.id}/accept`, { price_cents: 110000, notify: false })).status, 200);
  list = (await call('GET', `${A}/rfqs?quote_id=${quote.id}`)).body; assert.equal(list.find((x) => x.id === first.id).status, 'accepted'); assert.ok(list.filter((x) => x.id !== first.id).every((x) => x.status === 'closed'), 'the other requests for this quote close');
  // retracting reopens them
  assert.equal((await call('POST', `${A}/rfqs/${first.id}/retract`, {})).status, 200);
  assert.ok((await call('GET', `${A}/rfqs?quote_id=${quote.id}`)).body.every((x) => x.status !== 'closed'), 'retract reopens them');
  await call('POST', `${A}/rfqs/${first.id}/accept`, { price_cents: 110000, notify: false });

  // accepting the quote puts the awarded vendor and its cost on the new trip
  await call('POST', `${A}/quotes/${quote.id}/send`, { skip_email: true, skip_sms: true });
  r = await call('POST', `${A}/quotes/${quote.id}/accept`, { reason: 'phone' }); assert.equal(r.status, 200, JSON.stringify(r.body));
  const trip = (await call('GET', `${A}/trips/${r.body.trip_id}`)).body; assert.equal(trip.vendor_id, v2); assert.equal(trip.vendor_cost_cents, 110000);
  console.log('Quote request checks passed.');
} finally { srv.kill(); }
