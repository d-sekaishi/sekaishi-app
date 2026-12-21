// 指紋・顔認証（パスキー / WebAuthn）。外部ライブラリなしで、登録とログインの確認をする。
// 証明書（attestation）は求めない（'none'）。公開鍵は ES256（P-256）と RS256 に対応する。
import { b64url, unb64url } from './auth.js';

const enc = new TextEncoder();
const CHALLENGE_MIN = 5;
const RP_NAME = '世界史 年号ゴロ道場';

class PasskeyError extends Error {}
const no = msg => { throw new PasskeyError(msg); };
export { PasskeyError };

// ---------- CBOR（必要なぶんだけ） ----------
function cbor(u, p = 0) {
  const ib = u[p++], mt = ib >> 5, ai = ib & 31;
  let n = ai;
  if (ai === 24) n = u[p++];
  else if (ai === 25) { n = (u[p] << 8) | u[p + 1]; p += 2; }
  else if (ai === 26) { n = ((u[p] << 24) >>> 0) + (u[p + 1] << 16) + (u[p + 2] << 8) + u[p + 3]; p += 4; }
  else if (ai === 27) { n = 0; for (let i = 0; i < 8; i++) n = n * 256 + u[p + i]; p += 8; }
  else if (ai > 27) no('CBOR が読めません');
  switch (mt) {
    case 0: return [n, p];
    case 1: return [-1 - n, p];
    case 2: return [u.slice(p, p + n), p + n];
    case 3: return [new TextDecoder().decode(u.subarray(p, p + n)), p + n];
    case 4: { const a = []; for (let i = 0; i < n; i++) { const [v, q] = cbor(u, p); a.push(v); p = q; } return [a, p]; }
    case 5: { const m = new Map(); for (let i = 0; i < n; i++) { const [k, q] = cbor(u, p); const [v, r] = cbor(u, q); m.set(k, v); p = r; } return [m, p]; }
    case 7: return [ai === 20 ? false : ai === 21 ? true : null, p];
    default: no('CBOR が読めません');
  }
}

const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const u32 = (u, p) => ((u[p] << 24) >>> 0) + (u[p + 1] << 16) + (u[p + 2] << 8) + u[p + 3];

function coseToJwk(m) {
  const kty = m.get(1), alg = m.get(3);
  if (kty === 2 && alg === -7 && m.get(-1) === 1) return { alg: -7, jwk: { kty: 'EC', crv: 'P-256', x: b64url(m.get(-2)), y: b64url(m.get(-3)) } };
  if (kty === 3 && alg === -257) return { alg: -257, jwk: { kty: 'RSA', n: b64url(m.get(-1)), e: b64url(m.get(-2)) } };
  no('この端末の認証方式には対応していません');
}
const importKey = (jwk, alg) => alg === -7
  ? crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
  : crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);

// ECDSA の署名（DER）を WebCrypto の形（r と s を32バイトずつ）にする
function derToRaw(der) {
  if (der[0] !== 0x30) no('署名が読めません');
  let p = 2;
  if (der[1] & 0x80) p += der[1] & 0x7f;
  const out = new Uint8Array(64);
  for (let k = 0; k < 2; k++) {
    if (der[p++] !== 0x02) no('署名が読めません');
    const len = der[p++];
    let v = der.subarray(p, p + len);
    p += len;
    while (v.length > 32 && v[0] === 0) v = v.subarray(1);
    if (v.length > 32) no('署名が読めません');
    out.set(v, k * 32 + 32 - v.length);
  }
  return out;
}

// ---------- 一度きりの乱数 ----------
async function newChallenge(db, kind, studentId) {
  const c = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const now = Date.now();
  await db.batch([
    db.prepare(`DELETE FROM challenges WHERE expires_at<?`).bind(now),
    db.prepare(`INSERT INTO challenges(challenge,kind,student_id,expires_at) VALUES(?,?,?,?)`).bind(c, kind, studentId ?? null, now + CHALLENGE_MIN * 60e3),
  ]);
  return c;
}

// clientDataJSON を確かめ、使った乱数は消す（二度使えない）
async function checkClient(db, clientDataJSON, type, origin, kind, studentId) {
  let cd;
  try { cd = JSON.parse(new TextDecoder().decode(unb64url(clientDataJSON))); } catch { no('認証の結果が読めません'); }
  if (cd.type !== type) no('認証の種類がちがいます');
  if (cd.origin !== origin) no('このページからの認証ではありません');
  const r = await db.prepare(`DELETE FROM challenges WHERE challenge=? AND kind=? AND expires_at>? AND (student_id IS ? ) RETURNING challenge`)
    .bind(String(cd.challenge || ''), kind, Date.now(), studentId ?? null).first();
  if (!r) no('時間が切れました。もう一度ためしてください');
}

async function checkAuthData(ad, rpId) {
  if (ad.length < 37) no('認証の結果が読めません');
  const want = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(rpId)));
  if (!same(ad.subarray(0, 32), want)) no('このサイト用の認証ではありません');
  const flags = ad[32];
  if (!(flags & 1) || !(flags & 4)) no('指紋・顔認証（または画面ロック）での確認ができませんでした');
  return { flags, count: u32(ad, 33) };
}

const where = req => { const u = new URL(req.url); return { origin: u.origin, rpId: u.hostname }; };

// ---------- 登録 ----------
export async function registerOptions(req, db, me) {
  const { rpId } = where(req);
  const have = (await db.prepare(`SELECT id FROM passkeys WHERE student_id=?`).bind(me.id).all()).results;
  return {
    challenge: await newChallenge(db, 'reg', me.id),
    rp: { name: RP_NAME, id: rpId },
    user: { id: b64url(enc.encode('goro-' + me.id)), name: me.login, displayName: me.label },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
    authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
    excludeCredentials: have.map(r => ({ type: 'public-key', id: r.id })),
    attestation: 'none',
    timeout: 120000,
  };
}

export async function registerVerify(req, db, me, b) {
  const { origin, rpId } = where(req);
  await checkClient(db, String(b.clientDataJSON || ''), 'webauthn.create', origin, 'reg', me.id);
  let att;
  try { [att] = cbor(unb64url(String(b.attestationObject || ''))); } catch (e) { if (e instanceof PasskeyError) throw e; no('認証の結果が読めません'); }
  const ad = att instanceof Map && att.get('authData');
  if (!(ad instanceof Uint8Array)) no('認証の結果が読めません');
  const { flags, count } = await checkAuthData(ad, rpId);
  if (!(flags & 0x40) || ad.length < 55) no('鍵が入っていません');
  const idLen = (ad[53] << 8) | ad[54];
  const credId = ad.subarray(55, 55 + idLen);
  const id = b64url(credId);
  if (String(b.id || '') !== id) no('鍵の ID がちがいます');
  const [cose] = cbor(ad, 55 + idLen);
  const { alg, jwk } = coseToJwk(cose);
  await importKey(jwk, alg);
  const other = await db.prepare(`SELECT student_id FROM passkeys WHERE id=?`).bind(id).first();
  if (other && other.student_id !== me.id) no('この鍵はほかのアカウントで登録されています');
  await db.prepare(`INSERT OR REPLACE INTO passkeys(id,student_id,jwk,alg,sign_count,created_at) VALUES(?,?,?,?,?,?)`)
    .bind(id, me.id, JSON.stringify(jwk), alg, count, Date.now()).run();
}

// ---------- ログイン ----------
export async function loginOptions(req, db) {
  const { rpId } = where(req);
  return { challenge: await newChallenge(db, 'auth', null), rpId, userVerification: 'required', allowCredentials: [], timeout: 120000 };
}

// 戻り値：生徒の id
export async function loginVerify(req, db, b) {
  const { origin, rpId } = where(req);
  const id = String(b.id || '');
  const pk = id && await db.prepare(`SELECT p.jwk, p.alg, p.sign_count, s.id sid, s.disabled FROM passkeys p JOIN students s ON s.id=p.student_id WHERE p.id=?`).bind(id).first();
  if (!pk) no('この指紋・顔認証は登録されていません。ID とパスワードでログインしてください');
  if (pk.disabled) no('このアカウントは今使えません。先生に聞いてください');
  const cdRaw = unb64url(String(b.clientDataJSON || ''));
  await checkClient(db, String(b.clientDataJSON || ''), 'webauthn.get', origin, 'auth', null);
  const ad = unb64url(String(b.authenticatorData || ''));
  const { count } = await checkAuthData(ad, rpId);
  const signed = new Uint8Array(ad.length + 32);
  signed.set(ad);
  signed.set(new Uint8Array(await crypto.subtle.digest('SHA-256', cdRaw)), ad.length);
  let sig = unb64url(String(b.signature || ''));
  const key = await importKey(JSON.parse(pk.jwk), pk.alg);
  let ok;
  if (pk.alg === -7) ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, derToRaw(sig), signed);
  else ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, sig, signed);
  if (!ok) no('認証を確かめられませんでした');
  // 回数が戻っていたら、鍵が写された疑いがある
  if ((count || pk.sign_count) && count <= pk.sign_count) no('認証を確かめられませんでした。ID とパスワードでログインしてください');
  await db.prepare(`UPDATE passkeys SET sign_count=?, last_used=? WHERE id=?`).bind(count, Date.now(), id).run();
  return pk.sid;
}
