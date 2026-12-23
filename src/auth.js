// 生徒のログイン（パスワードとセッション）と、管理者画面の Cloudflare Access の確認。

const enc = new TextEncoder();
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
export const b64url = buf => b64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const unb64url = s => unb64(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));

// ---------- パスワード ----------
const ITER = 100000; // Workers の PBKDF2 の上限

async function pbkdf2(password, salt, iter) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, key, 256);
}

// 初期パスワードは一度きり（最初のログインで生徒が変える）で、まとめて何百人分も作るので、回数を少なくする
export const INITIAL_ITER = 1000;
export async function hashPassword(password, iter = ITER) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2$${iter}$${b64(salt)}$${b64(await pbkdf2(password, salt, iter))}`;
}

const DUMMY = 'pbkdf2$100000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
export async function verifyPassword(password, stored) {
  const [, iter, salt, hash] = (stored || DUMMY).split('$');
  const got = new Uint8Array(await pbkdf2(password, unb64(salt), +iter));
  const want = unb64(hash);
  if (got.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff |= got[i] ^ want[i];
  return stored ? diff === 0 : false;
}

// 紛らわしい文字（0/O, 1/l/I など）を除いた、配りやすい初期パスワード
const ALPHA = 'abcdefghijkmnpqrstuvwxyz23456789';
export function newPassword(n = 8) {
  const r = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(r, x => ALPHA[x % ALPHA.length]).join('');
}
// ランダムな生徒 ID（英字で始まる6文字。例：k7m2pa）
const LETTERS = 'abcdefghijkmnpqrstuvwxyz';
export const newLogin = () => LETTERS[crypto.getRandomValues(new Uint8Array(1))[0] % LETTERS.length] + newPassword(5);

// ---------- 生徒のセッション ----------
export const SESSION_COOKIE = 'goro_sid';
const SESSION_DAYS = 60;

export const sha256 = async s => b64url(await crypto.subtle.digest('SHA-256', enc.encode(s)));

export async function createSession(db, studentId) {
  const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const exp = Date.now() + SESSION_DAYS * 864e5;
  await db.batch([
    db.prepare(`DELETE FROM sessions WHERE expires_at<?`).bind(Date.now()),
    db.prepare(`INSERT INTO sessions(token,student_id,expires_at) VALUES(?,?,?)`).bind(await sha256(token), studentId, exp),
  ]);
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`;
}

export const clearCookie = `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

const cookie = (req, name) => {
  const m = (req.headers.get('cookie') || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? m[1] : null;
};

export async function currentStudent(req, db) {
  const t = cookie(req, SESSION_COOKIE);
  if (!t) return null;
  return db.prepare(
    `SELECT s.id, s.login, s.name, s.klass, s.num, s.must_change, s.welcome, s.last_seen FROM sessions x JOIN students s ON s.id=x.student_id
     WHERE x.token=? AND x.expires_at>? AND s.disabled=0`
  ).bind(await sha256(t), Date.now()).first();
}

export async function endSession(req, db) {
  const t = cookie(req, SESSION_COOKIE);
  if (t) await db.prepare(`DELETE FROM sessions WHERE token=?`).bind(await sha256(t)).run();
}

// ---------- 管理者（Cloudflare Access） ----------
// Access が付ける JWT を Worker の中でも確かめる。設定がないときは誰も入れない。
let certs = { url: '', at: 0, keys: [] };

async function accessKeys(team) {
  const url = `${team}/cdn-cgi/access/certs`;
  if (certs.url === url && Date.now() - certs.at < 3600e3) return certs.keys;
  const r = await fetch(url);
  if (!r.ok) throw new Error('certs ' + r.status);
  const { keys } = await r.json();
  certs = { url, at: Date.now(), keys };
  return keys;
}

export function teamDomain(env) {
  let t = (env.ACCESS_TEAM_DOMAIN || '').trim().replace(/\/+$/, '');
  if (!t) return '';
  if (!/^https:\/\//.test(t)) t = 'https://' + t.replace(/^http:\/\//, '');
  if (!/\.cloudflareaccess\.com$/.test(t)) t += '.cloudflareaccess.com';
  return t;
}

// ---------- 管理者（パスワード） ----------
// Access を使わないときは、Worker のシークレット ADMIN_PASSWORD を知っている人だけが入れる。
export const ADMIN_COOKIE = 'goro_admin';
const ADMIN_HOURS = 12;
const MIN_ADMIN_PW = 10;

// 'access'（Cloudflare Access） / 'password'（ADMIN_PASSWORD） / 'short'（パスワードが短すぎる） / 'setup'（どちらもない）
export function adminMode(env) {
  if (teamDomain(env) && (env.ACCESS_AUD || '').trim()) return 'access';
  const pw = env.ADMIN_PASSWORD || '';
  if (pw.length >= MIN_ADMIN_PW) return 'password';
  return pw ? 'short' : 'setup';
}

const sameBytes = (a, b) => {
  a = new Uint8Array(a); b = new Uint8Array(b);
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
};

// 戻り値: { cookie } または { error, status }
export async function adminLogin(db, env, password) {
  const now = Date.now();
  const s = Object.fromEntries((await db.prepare(`SELECT k,v FROM settings WHERE k IN ('admin_fails','admin_locked_until')`).all()).results.map(r => [r.k, r.v]));
  const locked = +(s.admin_locked_until || 0);
  if (locked > now) return { status: 429, error: `何度もまちがえたので、${Math.ceil((locked - now) / 60000)}分ほど待ってからもう一度ためしてください` };
  const ok = sameBytes(await crypto.subtle.digest('SHA-256', enc.encode(String(password || ''))), await crypto.subtle.digest('SHA-256', enc.encode(env.ADMIN_PASSWORD || '')));
  if (!ok) {
    const f = +(s.admin_fails || 0) + 1;
    await db.batch([
      db.prepare(`INSERT OR REPLACE INTO settings(k,v) VALUES('admin_fails',?)`).bind(String(f >= 5 ? 0 : f)),
      db.prepare(`INSERT OR REPLACE INTO settings(k,v) VALUES('admin_locked_until',?)`).bind(String(f >= 5 ? now + 15 * 60e3 : 0)),
    ]);
    return { status: 401, error: 'パスワードがちがいます' };
  }
  const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
  await db.batch([
    db.prepare(`DELETE FROM admin_sessions WHERE expires_at<?`).bind(now),
    db.prepare(`INSERT INTO admin_sessions(token,expires_at) VALUES(?,?)`).bind(await sha256(token), now + ADMIN_HOURS * 3600e3),
    db.prepare(`INSERT OR REPLACE INTO settings(k,v) VALUES('admin_fails','0')`),
  ]);
  return { cookie: `${ADMIN_COOKIE}=${token}; Path=/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=${ADMIN_HOURS * 3600}` };
}

export async function adminLogout(req, db) {
  const t = cookie(req, ADMIN_COOKIE);
  if (t) await db.prepare(`DELETE FROM admin_sessions WHERE token=?`).bind(await sha256(t)).run();
  return `${ADMIN_COOKIE}=; Path=/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

// 戻り値: { email, mode } または { error }（error は 'setup' / 'short' / 'password' / 'login'）
export async function checkAdmin(req, env) {
  const host = new URL(req.url).hostname;
  if (env.DEV_ADMIN_EMAIL && (host === 'localhost' || host === '127.0.0.1')) return { email: env.DEV_ADMIN_EMAIL, mode: 'dev' };
  const mode = adminMode(env);
  if (mode === 'setup' || mode === 'short') return { error: mode };
  if (mode === 'password') {
    const t = cookie(req, ADMIN_COOKIE);
    if (!t) return { error: 'password' };
    const row = await env.DB.prepare(`SELECT 1 FROM admin_sessions WHERE token=? AND expires_at>?`).bind(await sha256(t), Date.now()).first();
    return row ? { email: '管理者', mode } : { error: 'password' };
  }
  const team = teamDomain(env), aud = (env.ACCESS_AUD || '').trim();
  const jwt = req.headers.get('cf-access-jwt-assertion') || cookie(req, 'CF_Authorization');
  if (!jwt) return { error: 'login' };
  try {
    const [h, p, s] = jwt.split('.');
    const head = JSON.parse(new TextDecoder().decode(unb64url(h)));
    const body = JSON.parse(new TextDecoder().decode(unb64url(p)));
    if (head.alg !== 'RS256') return { error: 'login' };
    let jwk = (await accessKeys(team)).find(k => k.kid === head.kid);
    if (!jwk) { certs.at = 0; jwk = (await accessKeys(team)).find(k => k.kid === head.kid); }
    if (!jwk) return { error: 'login' };
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, unb64url(s), enc.encode(h + '.' + p));
    const auds = Array.isArray(body.aud) ? body.aud : [body.aud];
    const now = Date.now() / 1000;
    if (!ok || !auds.includes(aud) || body.iss !== team || !(body.exp > now) || (body.nbf && body.nbf > now + 60)) return { error: 'login' };
    return { email: body.email || body.common_name || '管理者', mode };
  } catch {
    return { error: 'login' };
  }
}
