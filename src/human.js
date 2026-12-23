// Anti-bot verification for every public form. No third party, no keys, no puzzles for customers:
// the page asks for a challenge, solves a small proof-of-work in the background (a fraction of a second), and sends the result
// with the form. A token works once, only for a short while, and not instantly (a bot that posts the moment it is given a
// challenge is refused). The forms also keep their hidden "website" field, and every route keeps its rate limit.
import crypto from 'node:crypto';
import { signLink, linkOk } from './auth.js';

const BITS = 17;               // about 130,000 attempts: well under a second on a phone, costly for a bot posting in bulk
const MIN_AGE = 2000;          // a real person needs longer than this to fill in a form
const MAX_AGE = 30 * 60 * 1000;
const used = new Map();        // token id -> when it expires, so a solved token cannot be used twice

export const humanOn = () => process.env.HUMAN_CHECK !== 'off'; // only ever switched off by the automated tests

export function issueChallenge() {
  const c = crypto.randomBytes(12).toString('base64url'), t = Date.now();
  return { c, t, b: BITS, s: signLink(`h|${c}|${t}|${BITS}`) };
}
const zeroBits = (buf) => { let n = 0; for (const byte of buf) { if (byte === 0) { n += 8; continue; } n += Math.clz32(byte) - 24; break; } return n; };

/** Returns '' when the token is good, otherwise a short reason. */
export function verifyHuman(token) {
  const p = String(token || '').split('.');
  if (p.length !== 5) return 'missing';
  const [c, t, b, nonce, s] = p;
  if (!/^[\w-]{10,30}$/.test(c) || !/^\d{10,16}$/.test(t) || Number(b) !== BITS || !/^\d{1,12}$/.test(nonce)) return 'malformed';
  if (!linkOk(`h|${c}|${t}|${BITS}`, s)) return 'forged';
  const age = Date.now() - Number(t);
  if (age < MIN_AGE) return 'too fast';
  if (age > MAX_AGE) return 'expired';
  if (used.has(c)) return 'used';
  const h = crypto.createHash('sha256').update(`${c}.${t}.${nonce}`).digest();
  if (zeroBits(h) < BITS) return 'unsolved';
  used.set(c, Date.now() + MAX_AGE);
  if (used.size > 5000) { const now = Date.now(); for (const [k, v] of used) if (v < now) used.delete(k); }
  return '';
}

export const turnstileOn = () => !!(process.env.TURNSTILE_SECRET_KEY && process.env.TURNSTILE_SITE_KEY);
/** Cloudflare's own check: true when their server says the person passed. */
export async function verifyTurnstile(token, ip) {
  if (!token || String(token).length > 2100) return false;
  try {
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ secret: process.env.TURNSTILE_SECRET_KEY, response: String(token), ...(ip ? { remoteip: ip } : {}) }) });
    const j = await r.json().catch(() => ({}));
    return j.success === true;
  } catch { return false; }
}

export async function requireHuman(req, res, next) {
  if (!humanOn()) return next();
  const fail = () => res.status(403).json({ error: 'We could not verify that you are not a robot. Please tick the box and try again, or reload the page.', code: 'human' });
  if (verifyHuman(req.headers['x-human'])) return fail();
  if (turnstileOn() && !(await verifyTurnstile(req.headers['x-turnstile'], req.ip))) return fail();
  next();
}
