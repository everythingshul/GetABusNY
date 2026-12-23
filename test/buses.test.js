// Several buses per trip (five of the same coach, or different types), which buses serve which stop, and several trips in one quote.
process.env.HUMAN_CHECK = 'off'; // the automated tests do not solve the anti-bot puzzle (it has its own test)
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-'));
const port = 6200 + Math.floor(Math.random() * 90), base = `http://localhost:${port}`;
const env = { ...process.env, PORT: String(port), DB_PATH: path.join(dir, 't.db'), DATA_DIR: dir, UPLOAD_DIR: dir, ADMIN_EMAIL: 't@t.com', ADMIN_PASSWORD: 'testpassword123', BASE_URL: base, SESSION_SECRET: 'x'.repeat(32) };
delete env.BREVO_API_KEY; delete env.RESEND_API_KEY; delete env.SMS_API_BASE;
const srv = spawn('node', ['--disable-warning=ExperimentalWarning', 'server.js'], { env, stdio: ['ignore', 'ignore', 'inherit'] });
let cookie = '';
const call = async (method, p, body) => { const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body == null ? undefined : JSON.stringify(body) }); const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0]; return { status: r.status, body: await r.json().catch(() => ({})) }; };
const pub = async (p) => (await fetch(base + p)).json();
const q = (sql) => { const d = new DatabaseSync(path.join(dir, 't.db')); const r = d.prepare(sql).all(); d.close(); return r; };
try {
  await new Promise((r) => setTimeout(r, 4500));
  await call('POST', '/api/admin/login', { email: 't@t.com', password: 'testpassword123' });
  const A = '/api/admin';
  const cust = (await call('POST', `${A}/customers`, { name: 'Fleet Customer', email: 'fc@example.com', phone: '5551110000' })).body.id;
  const coach = (await call('POST', `${A}/vehicles`, { name: 'Full-size coach (56)', category: 'Coach Bus', capacity: 56, active: 1 })).body.id;
  const van = (await call('POST', `${A}/vehicles`, { name: 'Sprinter van (14)', category: 'Other', capacity: 14, active: 1 })).body.id;
  // five full-size coaches and one van doing the same trip; the van only serves the first two stops
  const buses = [1, 2, 3, 4, 5].map((n) => ({ id: `b${n}`, vehicle_id: coach })).concat([{ id: 'b6', vehicle_id: van, label: 'Van A' }]);
  const IT = [{ kind: 'pickup', address: '1 Pickup St', time: '2099-09-01T08:00' }, { kind: 'stop', address: '5 Middle Rd', bus_ids: ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'] }, { kind: 'stop', address: '7 Camp Rd', bus_ids: ['b1', 'b2'] }, { kind: 'dropoff', address: '9 Final Ave', bus_ids: ['b1', 'nope'] }];
  const MORE = [{ title: 'Return trip', purpose: 'Camp', passengers: 60, depart_at: '2099-09-05T16:00', itinerary: [{ kind: 'pickup', address: '9 Final Ave' }, { kind: 'dropoff', address: '1 Pickup St' }], buses: [{ vehicle_id: coach }, { vehicle_id: coach }] }];
  const quote = (await call('POST', `${A}/quotes`, { customer_id: cust, title: 'Big camp trip', items: [{ desc: '5 x Full-size coach', qty: 5, unit_cents: 90000 }, { desc: 'Sprinter van', qty: 1, unit_cents: 40000 }, { desc: 'Return trip, 2 coaches', qty: 2, unit_cents: 80000 }], tax_rate: 0, deposit_pct: 50, trip: { purpose: 'Camp', passengers: 300, depart_at: '2099-09-01T08:00', itinerary: IT, buses }, more_trips: MORE })).body;
  assert.ok(quote.id, JSON.stringify(quote));
  const saved = (await call('GET', `${A}/quotes/${quote.id}`)).body; const st = JSON.parse(saved.trip), more = JSON.parse(saved.more_trips);
  assert.equal(st.buses.length, 6); assert.equal(st.buses.filter((b) => b.vehicle_id === coach).length, 5); assert.equal(st.buses[5].label, 'Van A');
  assert.equal(st.itinerary[1].bus_ids, undefined, 'a stop served by every bus stores nothing'); assert.deepEqual(st.itinerary[2].bus_ids, ['b1', 'b2']); assert.deepEqual(st.itinerary[3].bus_ids, ['b1'], 'unknown buses are dropped');
  assert.equal(more.length, 1); assert.equal(more[0].buses.length, 2); assert.equal(more[0].buses[0].id, 'b1', 'bus ids are made when missing'); assert.equal(more[0].pickup, '9 Final Ave');
  // junk is cleaned
  await call('PUT', `${A}/quotes/${quote.id}`, { more_trips: [{ itinerary: [] }, { itinerary: [{ kind: 'pickup', address: 'A' }], buses: [{ id: 'x' }, { id: 'x' }, 'bad'] }] });
  const cleaned = JSON.parse((await call('GET', `${A}/quotes/${quote.id}`)).body.more_trips); assert.equal(cleaned.length, 1, 'a trip with no stops is dropped'); assert.equal(new Set(cleaned[0].buses.map((b) => b.id)).size, cleaned[0].buses.length, 'bus ids stay unique');
  await call('PUT', `${A}/quotes/${quote.id}`, { more_trips: MORE });

  // the customer's page data carries all of it, with vehicle names
  await call('POST', `${A}/quotes/${quote.id}/send`, { skip_sms: true });
  const tok = (await call('GET', `${A}/quotes/${quote.id}`)).body.token; const pv = await pub(`/api/public/quote/${tok}`);
  assert.equal(pv.trip.buses.length, 6); assert.equal(pv.more_trips.length, 1); assert.equal(pv.vehicles[coach], 'Full-size coach (56)'); assert.equal(pv.vehicles[van], 'Sprinter van (14)');
  // the email says how many of what, which buses serve a stop, and lists the second trip
  const mail = q("SELECT html FROM outbox WHERE subject LIKE 'Quote Q-%' ORDER BY id DESC LIMIT 1")[0].html;
  assert.match(mail, /5 x Full-size coach \(56\), 1 x Sprinter van \(14\)/); assert.match(mail, /Trip 1: Your itinerary/); assert.match(mail, /Trip 2: Return trip/); assert.match(mail, /2 x Full-size coach \(56\)/); assert.match(mail, /served by Bus 1 \(Full-size coach \(56\)\), Bus 2/);

  // accepting books one trip per trip in the quote, with the buses on each
  const acc = await call('POST', `${A}/quotes/${quote.id}/accept`, { reason: 'phone' }); assert.equal(acc.status, 200, JSON.stringify(acc.body)); assert.equal(acc.body.trip_ids.length, 2);
  const trips = (await call('GET', `${A}/trips`)).body.filter((t) => t.quote_id === quote.id); assert.equal(trips.length, 2);
  const t1 = (await call('GET', `${A}/trips/${acc.body.trip_ids[0]}`)).body, t2 = (await call('GET', `${A}/trips/${acc.body.trip_ids[1]}`)).body;
  assert.equal(JSON.parse(t1.buses).length, 6); assert.equal(t1.vehicle_id, coach); assert.equal(t1.price_cents, 90000 * 5 + 40000 + 160000); assert.equal(JSON.parse(t2.buses).length, 2); assert.equal(t2.price_cents, 0); assert.equal(t2.title, 'Return trip', 'an extra trip keeps the name you gave it'); assert.equal(t2.pickup, '9 Final Ave');
  assert.equal((await call('GET', `${A}/invoices`)).body.filter((i) => i.quote_id === quote.id).length, 1, 'one invoice for the whole quote');

  // the invoice shows every trip with its buses (page data, email and PDF), the vendor request lists the buses needed, the agreement lists all trips
  const invRow = (await call('GET', `${A}/invoices`)).body.find((i) => i.quote_id === quote.id);
  await call('POST', `${A}/invoices/${invRow.id}/send`, {}); const iv = await pub(`/api/public/invoice/${invRow.token}`);
  assert.equal(iv.trip.buses_text, '5 x Full-size coach (56), 1 x Sprinter van (14)'); assert.equal(iv.more_trips.length, 1); assert.equal(iv.more_trips[0].buses_text, '2 x Full-size coach (56)'); assert.equal(iv.more_trips[0].itinerary.length, 2);
  assert.ok(!JSON.stringify(iv).match(/driver_id|vendor_cost|driver_token/), 'nothing private on the invoice page');
  const imail = q("SELECT html FROM outbox WHERE subject LIKE 'Invoice %' ORDER BY id DESC LIMIT 1")[0].html; assert.match(imail, /Trip 2: Return trip/); assert.match(imail, /5 x Full-size coach/);
  const pdf = await fetch(`${base}${A}/invoices/${invRow.id}/pdf`, { headers: { cookie } }); assert.equal(pdf.status, 200); assert.ok((await pdf.arrayBuffer()).byteLength > 2000);
  const rv = (await call('POST', `${A}/vendors`, { name: 'RFQ Vendor', email: 'rfqv@example.com', active: 1 })).body.id;
  await call('POST', `${A}/rfqs`, { quote_id: quote.id, vendor_ids: [rv] });
  const rmail = q("SELECT html FROM outbox WHERE subject LIKE 'Quote request %' ORDER BY id DESC LIMIT 1")[0].html; assert.match(rmail, /Buses needed:<\/b> 5 x Full-size coach \(56\), 1 x Sprinter van \(14\)/); assert.match(rmail, /Trip 2: Return trip/); assert.ok(!/Fleet Customer|fc@example/.test(rmail));
  const con = await call('POST', `${A}/contracts`, { quote_id: quote.id }); assert.equal(con.status, 200, JSON.stringify(con.body)); const snap2 = JSON.parse(q(`SELECT body FROM contracts WHERE id=${con.body.id}`)[0].body);
  assert.equal(snap2.more_trips.length, 1); assert.equal(snap2.trip.buses_text, '5 x Full-size coach (56), 1 x Sprinter van (14)'); assert.equal(snap2.trip.bus_list.length, 6);

  // a trip: each bus gets its own driver and vendor; the first bus fills the single-bus fields
  const vendor = (await call('POST', `${A}/vendors`, { name: 'Hudson Coach', active: 1 })).body.id;
  const d1 = (await call('POST', `${A}/drivers`, { name: 'Driver One', phone: '5552220001', active: 1 })).body.id, d2 = (await call('POST', `${A}/drivers`, { name: 'Driver Two', phone: '5552220002', active: 1 })).body.id;
  const b = JSON.parse(t1.buses); b[0].driver_id = d1; b[0].vendor_id = vendor; b[0].vendor_cost_cents = 50000; b[1].driver_id = d2; b[1].vendor_cost_cents = 45000;
  const up = await call('PUT', `${A}/trips/${t1.id}`, { buses: b }); assert.equal(up.status, 200, JSON.stringify(up.body));
  const after = (await call('GET', `${A}/trips/${t1.id}`)).body; assert.equal(after.driver_id, d1); assert.equal(after.vendor_id, vendor); assert.equal(after.vendor_cost_cents, 95000, 'the trip cost is every bus added up'); assert.equal(JSON.parse(after.buses)[1].driver_id, d2);
  // each bus's driver is texted their own stops and their own link; a bus link shows only that bus
  const sms = () => q("SELECT to_phone, body FROM sms_log WHERE kind='driver_trip' ORDER BY id");
  const t3 = (await call('POST', `${A}/trips`, { customer_id: cust, purpose: 'Three buses', depart_at: '2099-10-01T08:00', itinerary: [{ kind: 'pickup', address: '1 A St' }, { kind: 'stop', address: '2 Side St', bus_ids: ['b2'] }, { kind: 'dropoff', address: '3 B St' }], buses: [{ id: 'b1', vehicle_id: coach }, { id: 'b2', vehicle_id: coach, label: 'Coach B' }, { id: 'b3', vehicle_id: van }], vendor_id: vendor })).body;
  const nb = sms().length;
  const bb = JSON.parse(t3.buses); bb[0].driver_id = d1; bb[1].driver_id = d2; bb[1].vendor_id = vendor; await call('PUT', `${A}/trips/${t3.id}`, { buses: bb }); await new Promise((r) => setTimeout(r, 500));
  const got = sms().slice(nb); assert.equal(got.length, 2, 'each bus with a driver is texted: ' + JSON.stringify(got));
  const m1 = got.find((x) => x.to_phone === '5552220001'), m2 = got.find((x) => x.to_phone === '5552220002');
  assert.match(m1.body, /Bus 1 of 3 \(Full-size coach \(56\)\)/); assert.ok(!/2 Side St/.test(m1.body), 'bus 1 does not serve the side stop'); assert.match(m2.body, /Coach B of 3/); assert.match(m2.body, /Vendor: Hudson Coach/);
  const tk1 = m1.body.match(/\/t\/([\w-]+)/)[1], tk2 = m2.body.match(/\/t\/([\w-]+)/)[1]; assert.notEqual(tk1, tk2);
  let v1 = await pub(`/api/driver/trip/${tk1}`), v2 = await pub(`/api/driver/trip/${tk2}`);
  assert.equal(v1.trips[0].itinerary.length, 2, 'bus 1 sees 2 stops'); assert.equal(v2.trips[0].itinerary.length, 3, 'Coach B sees all 3 stops'); assert.equal(v1.trips[0].bus_label, 'Bus 1 of 3'); assert.equal(v2.trips[0].vendor, 'Hudson Coach');
  assert.ok(!/@/.test(JSON.stringify(v1)) && !/Fleet Customer|5551110000/.test(JSON.stringify(v1)), 'no customer or email on a driver link');
  // statuses are per bus; the trip is complete only when every bus is
  const post = (tk, st) => fetch(`${base}/api/driver/trip/${tk}/status`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: st }) }).then((r) => r.status);
  assert.equal(await post(tk1, 'completed'), 200); v1 = await pub(`/api/driver/trip/${tk1}`); v2 = await pub(`/api/driver/trip/${tk2}`); assert.equal(v1.trips[0].driver_status, 'completed'); assert.ok(!v2.trips[0].driver_status, 'the other bus is unaffected');
  assert.notEqual((await call('GET', `${A}/trips/${t3.id}`)).body.status, 'completed', 'one bus done is not the trip done');
  // changing a bus's driver ends its old link and texts the new driver
  bb[1].driver_id = d1; bb[1].vendor_id = vendor; const bb2 = JSON.parse((await call('GET', `${A}/trips/${t3.id}`)).body.buses); bb2[1].driver_id = d1; await call('PUT', `${A}/trips/${t3.id}`, { buses: bb2 }); await new Promise((r) => setTimeout(r, 500));
  assert.equal((await fetch(`${base}/api/driver/trip/${tk2}`)).status, 404, 'the old driver link stops working'); assert.equal((await fetch(`${base}/api/driver/trip/${tk1}`)).status, 200, 'an unchanged bus keeps its link');
  assert.equal(sms().length, nb + 3, 'the new driver was texted');
  console.log('Bus checks passed.');
} finally { srv.kill(); }
