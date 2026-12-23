// A trip set up by hand (a draft trip) can become a quote; accepting that quote books the same trip.
process.env.HUMAN_CHECK = 'off'; // the automated tests do not solve the anti-bot puzzle (it has its own test)
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import assert from 'node:assert/strict';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tq-'));
const port = 6000 + Math.floor(Math.random() * 90), base = `http://localhost:${port}`;
const env = { ...process.env, PORT: String(port), DB_PATH: path.join(dir, 't.db'), DATA_DIR: dir, UPLOAD_DIR: dir, ADMIN_EMAIL: 't@t.com', ADMIN_PASSWORD: 'testpassword123', BASE_URL: base, SESSION_SECRET: 'x'.repeat(32) };
delete env.BREVO_API_KEY; delete env.RESEND_API_KEY; delete env.SMS_API_BASE;
const srv = spawn('node', ['--disable-warning=ExperimentalWarning', 'server.js'], { env, stdio: ['ignore', 'ignore', 'inherit'] });
let cookie = '';
const call = async (method, p, body) => { const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body == null ? undefined : JSON.stringify(body) }); const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0]; return { status: r.status, body: await r.json().catch(() => ({})) }; };
try {
  await new Promise((r) => setTimeout(r, 4500));
  await call('POST', '/api/admin/login', { email: 't@t.com', password: 'testpassword123' });
  const A = '/api/admin';
  const cust = (await call('POST', `${A}/customers`, { name: 'Draft Customer', email: 'dc@example.com', phone: '5551112222' })).body.id;
  const driver = (await call('POST', `${A}/drivers`, { name: 'Draft Driver', phone: '5553334444', active: 1 })).body.id;
  const IT = [{ kind: 'pickup', address: '1 Draft St', time: '2099-09-01T08:00' }, { kind: 'stop', address: '5 Mid Rd' }, { kind: 'dropoff', address: '9 Final Ave' }];
  const trip = (await call('POST', `${A}/trips`, { customer_id: cust, title: 'Draft camp trip', purpose: 'Camp', depart_at: '2099-09-01T08:00', passengers: 40, itinerary: IT, notes: 'Side gate', driver_id: driver })).body;
  assert.ok(!trip.quote_id, 'set up by hand, no quote yet');

  // make a quote from the trip
  let r = await call('POST', `${A}/trips/${trip.id}/quote`, {}); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.existing, false);
  const q = (await call('GET', `${A}/quotes/${r.body.quote_id}`)).body;
  assert.equal(q.status, 'draft'); assert.equal(q.customer_id, cust); assert.equal(q.title, 'Draft camp trip'); assert.equal(q.trip_id, trip.id);
  const qt = JSON.parse(q.trip); assert.equal(qt.passengers, 40); assert.equal(qt.itinerary.length, 3); assert.equal(qt.notes, 'Side gate'); assert.equal(qt.depart_at, '2099-09-01T08:00');
  // asking again opens the same open quote instead of making another
  r = await call('POST', `${A}/trips/${trip.id}/quote`, {}); assert.equal(r.body.existing, true); assert.equal(r.body.quote_id, q.id);
  assert.equal((await call('GET', `${A}/quotes`)).body.filter((x) => x.trip_id === trip.id).length, 1);
  assert.equal((await call('POST', `${A}/trips/99999/quote`, {})).status, 404);
  // a copy of the quote is not tied to the trip
  const dup = (await call('POST', `${A}/quotes/${q.id}/duplicate`, {})).body; assert.equal((await call('GET', `${A}/quotes/${dup.id}`)).body.trip_id, null);

  // price it, send it, and accept it: the SAME trip is booked (no second trip), and keeps its driver
  await call('PUT', `${A}/quotes/${q.id}`, { items: [{ desc: 'Bus', qty: 1, unit_cents: 123400 }], trip: { ...qt, passengers: 44 } });
  await call('POST', `${A}/quotes/${q.id}/send`, { skip_email: true, skip_sms: true });
  const tripsBefore = (await call('GET', `${A}/trips`)).body.length;
  r = await call('POST', `${A}/quotes/${q.id}/accept`, { reason: 'phone' }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.trip_id, trip.id, 'it booked the existing trip');
  assert.equal((await call('GET', `${A}/trips`)).body.length, tripsBefore, 'no duplicate trip');
  const t2 = (await call('GET', `${A}/trips/${trip.id}`)).body; assert.equal(t2.quote_id, q.id); assert.equal(t2.price_cents, 123400); assert.equal(t2.passengers, 44, 'the quote details carry over'); assert.equal(t2.driver_id, driver, 'the driver stays');
  const inv = (await call('GET', `${A}/invoices`)).body.find((x) => x.quote_id === q.id); assert.equal(inv.trip_id, trip.id); assert.equal(inv.status, 'draft');
  // a trip that came from a quote has nothing more to quote
  assert.equal((await call('POST', `${A}/trips/${trip.id}/quote`, {})).status, 400);
  // a trip with no customer cannot be quoted
  const bare = (await call('POST', `${A}/trips`, { purpose: 'No customer', depart_at: '2099-10-01T08:00', itinerary: IT })).body;
  if (bare.id) assert.equal((await call('POST', `${A}/trips/${bare.id}/quote`, {})).status, 400);
  console.log('Trip to quote checks passed.');
} finally { srv.kill(); }
