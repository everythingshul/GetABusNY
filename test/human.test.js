// Anti-bot verification: every public form submission needs a solved, fresh, single-use token.
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-'));
const port = 6300 + Math.floor(Math.random() * 90), base = `http://localhost:${port}`;
const env = { ...process.env, PORT: String(port), DB_PATH: path.join(dir, 't.db'), DATA_DIR: dir, UPLOAD_DIR: dir, ADMIN_EMAIL: 't@t.com', ADMIN_PASSWORD: 'testpassword123', BASE_URL: base, SESSION_SECRET: 'x'.repeat(32) };
delete env.HUMAN_CHECK; delete env.BREVO_API_KEY; delete env.RESEND_API_KEY; delete env.SMS_API_BASE; // the check is ON here
const srv = spawn('node', ['--disable-warning=ExperimentalWarning', 'server.js'], { env, stdio: ['ignore', 'ignore', 'inherit'] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const zeroBits = (buf) => { let n = 0; for (const byte of buf) { if (byte === 0) { n += 8; continue; } n += Math.clz32(byte) - 24; break; } return n; };
const challenge = async () => (await fetch(`${base}/api/public/human`)).json();
const solve = (ch) => { for (let n = 0; ; n++) if (zeroBits(crypto.createHash('sha256').update(`${ch.c}.${ch.t}.${n}`).digest()) >= ch.b) return n; };
const tokenOf = (ch, nonce = solve(ch), sig = ch.s) => [ch.c, ch.t, ch.b, nonce, sig].join('.');
let ipn = 10; const post = async (p, body, token) => { const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.9.8.${ipn++}`, ...(token ? { 'x-human': token } : {}) }, body: JSON.stringify(body || {}) }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
const REQ = { name: 'Human Person', email: 'h@example.com', phone: '5551112222', purpose: 'Camp trip', passengers: 20, depart_at: '2099-07-07T08:00', itinerary: [{ kind: 'pickup', address: '1 A St' }, { kind: 'dropoff', address: '2 B St' }] };
try {
  await sleep(4500);
  const ch = await challenge(); assert.ok(ch.c && ch.t && ch.b >= 12 && ch.s, 'a challenge is issued');
  assert.notEqual((await challenge()).c, ch.c, 'every challenge is new');

  // no token, junk token: refused, nothing is created
  let r = await post('/api/public/request', REQ); assert.equal(r.status, 403); assert.equal(r.body.code, 'human');
  assert.equal((await post('/api/public/request', REQ, 'junk')).status, 403);
  assert.equal((await post('/api/public/request', REQ, 'a.b.c.d.e')).status, 403);

  // a token used too soon is refused, then works once it is old enough, and only once
  const t1 = tokenOf(ch); assert.equal((await post('/api/public/request', REQ, t1)).status, 403, 'a bot posting at once is refused');
  await sleep(2200);
  r = await post('/api/public/request', REQ, t1); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.ok(r.body.ref, 'the request was created');
  assert.equal((await post('/api/public/request', REQ, t1)).status, 403, 'a token works once');

  // wrong answer, forged signature, edited timestamp
  const c2 = await challenge(); await sleep(2200);
  assert.equal((await post('/api/public/request', REQ, tokenOf(c2, solve(c2) + 1))).status, 403, 'a wrong answer is refused');
  assert.equal((await post('/api/public/request', REQ, tokenOf(c2, undefined, 'a'.repeat(24)))).status, 403, 'a forged signature is refused');
  assert.equal((await post('/api/public/request', REQ, [c2.c, c2.t - 600000, c2.b, solve({ ...c2, t: c2.t - 600000 }), c2.s].join('.'))).status, 403, 'an edited time is refused');
  assert.equal((await post('/api/public/request', REQ, tokenOf({ ...c2, b: 1 }, 0))).status, 403, 'an easier puzzle is refused');
  assert.equal((await post('/api/public/request', REQ, tokenOf(c2))).status, 200, 'the honest token still works');

  // every public submission route asks for it
  for (const [p, b] of [['/api/public/contact', { name: 'A', email: 'a@b.com', body: 'hi hi hi' }], ['/api/public/invoice-lookup', { number: 'INV-1', email: 'a@b.com' }], ['/api/public/quote/x/question', { message: 'hi' }], ['/api/public/quote/x/accept', {}], ['/api/public/quote/x/decline', {}], ['/api/public/rfq/x', { price: 5 }], ['/api/public/contract/x/sign', {}], ['/api/public/invoice/x/pay', { mode: 'full' }], ['/api/public/invoice/x/hold', {}], ['/api/public/save-card/1/x/intent', {}]]) {
    const x = await post(p, b); assert.equal(x.status, 403, `${p} needs the check`); assert.equal(x.body.code, 'human');
  }
  const ch3 = await fetch(`${base}/api/public/chesky/handoff`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); assert.ok([403, 404].includes(ch3.status), 'the chat refuses unchecked messages (or is not switched on)');
  // with a good token the request goes past the check (it is then judged on its own merits)
  const c4 = await challenge(); await sleep(2200); const x = await post('/api/public/contact', { name: 'Real Person', email: 'real@example.com', subject: 'Hello', body: 'A real message here.' }, tokenOf(c4)); assert.equal(x.status, 200, JSON.stringify(x.body));
  // the hidden website field still catches a bot that solved the puzzle
  const c5 = await challenge(); await sleep(2200); const hp = await post('/api/public/request', { ...REQ, website: 'http://spam.example' }, tokenOf(c5)); assert.equal(hp.status, 200); assert.equal(hp.body.ref, 'REQ-0000', 'the honeypot still answers without creating anything');

  // things that are not forms are not asked
  assert.notEqual((await post('/api/public/t', { p: '/' })).status, 403, 'the page-view beacon is not a form');
  assert.equal((await fetch(`${base}/api/public/config`)).status, 200); assert.equal((await fetch(`${base}/api/public/human`)).status, 200);
  // admin sign-in has its own protection and is unaffected
  assert.equal((await post('/api/admin/login', { email: 't@t.com', password: 'testpassword123' })).status, 200);

  // every page that submits a form uses the check (static: a page that posts must load the helper)
  const pub = path.join(process.cwd(), 'public'); const skip = new Set(['driver.html']);
  for (const f of fs.readdirSync(pub).filter((n) => n.endsWith('.html') && !skip.has(n))) {
    const html = fs.readFileSync(path.join(pub, f), 'utf8');
    if (/method:\s*'POST'/.test(html)) assert.ok(/humanHeaders/.test(html), `${f} posts without the anti-bot check`);
  }
  const site = fs.readFileSync(path.join(pub, 'js', 'site.js'), 'utf8'); assert.match(site, /humanHeaders\(\)/, 'the shared api() sends the check');
  // the visible box: every page's forms get it, and the server asks for Cloudflare's check as well when its keys are set
  const hjs = fs.readFileSync(path.join(pub, 'js', 'human.js'), 'utf8'); assert.match(hjs, /I\\'m not a robot/); assert.match(hjs, /protectAll\(\)/); assert.match(hjs, /stopImmediatePropagation/, 'a form cannot be sent before the box is verified');
  assert.match(fs.readFileSync(path.join(pub, 'js', 'site.js'), 'utf8'), /js\/human\.js/, 'every page that loads the site script gets the box');
  for (const f of ['book.html', 'contact.html', 'quote.html', 'contract.html', 'pay.html', 'save-card.html', 'rfq-reply.html']) assert.match(fs.readFileSync(path.join(pub, f), 'utf8'), /\/js\/site\.js/, `${f} loads the shared script`);
  assert.equal((await (await fetch(`${base}/api/public/config`)).json()).turnstile_site_key, null, 'no Cloudflare key set, so only the built-in check');
  console.log('Anti-bot checks passed.');
} finally { srv.kill(); }
