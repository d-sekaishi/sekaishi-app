// 生徒のログイン（パスワードとセッション）と、管理者画面の Cloudflare Access の確認。

const enc = new TextEncoder();
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const b64url = buf => b64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = s => unb64(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));

// ---------- パスワード ----------
const ITER = 100000; // Workers の PBKDF2 の上限

async function pbkdf2(password, salt, iter) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, key, 256);
}

export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2$${ITER}$${b64(salt)}$${b64(await pbkdf2(password, salt, ITER))}`;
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

// ---------- 生徒のセッション ----------
export const SESSION_COOKIE = 'goro_sid';
const SESSION_DAYS = 60;

const sha256 = async s => b64url(await crypto.subtle.digest('SHA-256', enc.encode(s)));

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
    `SELECT s.id, s.login, s.name FROM sessions x JOIN students s ON s.id=x.student_id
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

// 戻り値: { email } または { error }
export async function checkAdmin(req, env) {
  const host = new URL(req.url).hostname;
  if (env.DEV_ADMIN_EMAIL && (host === 'localhost' || host === '127.0.0.1')) return { email: env.DEV_ADMIN_EMAIL };
  const team = teamDomain(env), aud = (env.ACCESS_AUD || '').trim();
  if (!team || !aud) return { error: 'setup' };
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
    return { email: body.email || body.common_name || '管理者' };
  } catch {
    return { error: 'login' };
  }
}
