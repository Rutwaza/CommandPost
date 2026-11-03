'use strict';
const crypto = require('crypto');

const COOKIE = 'cp_session';

function sha(s) { return crypto.createHash('sha256').update(String(s)).digest(); }
function safeEq(a, b) { return crypto.timingSafeEqual(sha(a), sha(b)); }
const b64 = (buf) => Buffer.from(buf).toString('base64url');

// USERS="commander:secret1:commander,viewer:secret2:viewer"
function parseUsers(str) {
  const users = new Map();
  for (const part of String(str || '').split(',')) {
    const bits = part.trim().split(':');
    if (bits.length < 3) continue;
    const role = bits.pop();
    const name = bits.shift();
    const pass = bits.join(':');
    if (!name || !pass || !['commander', 'viewer'].includes(role)) continue;
    users.set(name, { pass, role });
  }
  return users;
}

class Auth {
  constructor({ users, secret, sessionHours = 12, maxFails = 8, failWindowMs = 10 * 60 * 1000 }) {
    this.users = users;
    this.secret = secret;
    this.ttl = sessionHours * 3600;
    this.maxFails = maxFails;
    this.failWindowMs = failWindowMs;
    this.fails = new Map();
  }

  login(name, pass) {
    const u = this.users.get(String(name || ''));
    // compare even when the user is unknown, so timing does not reveal valid names
    const ok = safeEq(pass || '', u ? u.pass : crypto.randomBytes(8).toString('hex'));
    return u && ok ? { user: String(name), role: u.role } : null;
  }

  _sign(payload) {
    return b64(crypto.createHmac('sha256', this.secret).update(payload).digest());
  }

  issue(user, role, nowSec = Math.floor(Date.now() / 1000)) {
    const payload = b64(JSON.stringify({ u: user, r: role, e: nowSec + this.ttl }));
    return `${payload}.${this._sign(payload)}`;
  }

  verify(token, nowSec = Math.floor(Date.now() / 1000)) {
    if (typeof token !== 'string') return null;
    const [payload, sig] = token.split('.');
    if (!payload || !sig) return null;
    const good = this._sign(payload);
    if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
    try {
      const o = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      if (!o || o.e < nowSec || !['commander', 'viewer'].includes(o.r)) return null;
      return { user: o.u, role: o.r, exp: o.e };
    } catch (_) {
      return null;
    }
  }

  fromReq(req) {
    const header = req.headers.cookie || '';
    for (const part of header.split(';')) {
      const i = part.indexOf('=');
      if (i > 0 && part.slice(0, i).trim() === COOKIE) return this.verify(decodeURIComponent(part.slice(i + 1).trim()));
    }
    return null;
  }

  cookie(token, secure) {
    return `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${this.ttl}` + (secure ? '; Secure' : '');
  }

  clearCookie(secure) {
    return `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` + (secure ? '; Secure' : '');
  }

  // brute-force throttle per IP
  blocked(ip) {
    const now = Date.now();
    const arr = (this.fails.get(ip) || []).filter((t) => now - t < this.failWindowMs);
    this.fails.set(ip, arr);
    return arr.length >= this.maxFails;
  }

  recordFail(ip) {
    const arr = this.fails.get(ip) || [];
    arr.push(Date.now());
    this.fails.set(ip, arr);
  }

  clearFails(ip) { this.fails.delete(ip); }
}

module.exports = { Auth, parseUsers, COOKIE };
