process.env.HUMAN_CHECK = 'on';
// When Cloudflare Turnstile keys are set, its answer is required on top of the built-in check (Cloudflare is mocked here).
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
const d0 = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-'));
Object.assign(process.env, { DB_PATH: path.join(d0, 't.db'), DATA_DIR: d0, SESSION_SECRET: 'x'.repeat(32), TURNSTILE_SECRET_KEY: 'sec', TURNSTILE_SITE_KEY: 'site' });
const calls = []; let answer = true;
globalThis.fetch = async (url, o) => { calls.push({ url: String(url), body: String(o?.body || '') }); if (answer === 'boom') throw new Error('network'); return new Response(JSON.stringify({ success: answer }), { status: 200 }); };
const H = await import('../src/human.js');
const zeroBits = (buf) => { let n = 0; for (const byte of buf) { if (byte === 0) { n += 8; continue; } n += Math.clz32(byte) - 24; break; } return n; };
const solved = async () => { const ch = H.issueChallenge(); ch.t -= 5000; /* old enough */ const { signLink } = await import('../src/auth.js'); ch.s = signLink(`h|${ch.c}|${ch.t}|${ch.b}`); let n = 0; while (zeroBits(crypto.createHash('sha256').update(`${ch.c}.${ch.t}.${n}`).digest()) < ch.b) n++; return [ch.c, ch.t, ch.b, n, ch.s].join('.'); };
const run = async (headers) => { let code = 0, out = null, next = false; const res = { status(c) { code = c; return this; }, json(b) { out = b; } }; await H.requireHuman({ headers, ip: '1.2.3.4' }, res, () => { next = true; }); return { code, out, next }; };

assert.equal(H.turnstileOn(), true);
let r = await run({ 'x-human': await solved() }); assert.equal(r.next, false); assert.equal(r.code, 403, 'the puzzle alone is not enough once Cloudflare is on');
answer = true; r = await run({ 'x-human': await solved(), 'x-turnstile': 'good-token' }); assert.equal(r.next, true, 'puzzle and Cloudflare both pass');
const sent = calls.pop(); assert.match(sent.url, /challenges\.cloudflare\.com\/turnstile\/v0\/siteverify/); assert.match(sent.body, /secret=sec/); assert.match(sent.body, /response=good-token/); assert.match(sent.body, /remoteip=1.2.3.4/);
answer = false; r = await run({ 'x-human': await solved(), 'x-turnstile': 'bad-token' }); assert.equal(r.code, 403, 'Cloudflare says no');
answer = 'boom'; r = await run({ 'x-human': await solved(), 'x-turnstile': 'any' }); assert.equal(r.code, 403, 'if Cloudflare cannot be reached nothing gets through');
answer = true; r = await run({ 'x-turnstile': 'good-token' }); assert.equal(r.code, 403, 'Cloudflare alone is not enough either');
// without keys it is the built-in check only
delete process.env.TURNSTILE_SECRET_KEY; assert.equal(H.turnstileOn(), false); r = await run({ 'x-human': await solved() }); assert.equal(r.next, true);
console.log('Turnstile checks passed.');
