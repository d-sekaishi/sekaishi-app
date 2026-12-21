// データベース（D1）の表づくりと初期データの投入。
// マイグレーションのコマンドを打たなくて済むよう、Worker が起動したときに自分で表を作る。
import { GORO, TIMELINE } from './seed-data.js';

export const ERAS = ['古代', '中世', '近世', '近代', '現代'];
export const REGIONS = ['東アジア', '東南アジア', '南アジア', '西アジア', 'アフリカ', 'ヨーロッパ', '南北アメリカ', '世界', '中央アジア'];

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS goro(
    id INTEGER PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,        -- 「年号|出来事」。あとで出来事名を直しても変えない（つながりや復習リストの目印）
    era TEXT NOT NULL, y TEXT NOT NULL, ev TEXT NOT NULL, g TEXT NOT NULL, r TEXT NOT NULL,
    al TEXT NOT NULL DEFAULT '',     -- 年表の表記ゆれ（／区切り）
    updated_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS chapters(id INTEGER PRIMARY KEY, pos INTEGER NOT NULL, data TEXT NOT NULL, updated_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS students(
    id INTEGER PRIMARY KEY,
    login TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    pass TEXT NOT NULL,
    disabled INTEGER NOT NULL DEFAULT 0,
    fails INTEGER NOT NULL DEFAULT 0,
    locked_until INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    last_seen INTEGER)`,
  `CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, student_id INTEGER NOT NULL, expires_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS sessions_student ON sessions(student_id)`,
  `CREATE TABLE IF NOT EXISTS answers(id INTEGER PRIMARY KEY, student_id INTEGER NOT NULL, goro_id INTEGER NOT NULL, ok INTEGER NOT NULL, mode TEXT NOT NULL, at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS answers_student ON answers(student_id, at)`,
  `CREATE INDEX IF NOT EXISTS answers_goro ON answers(goro_id, at)`,
  `CREATE INDEX IF NOT EXISTS answers_at ON answers(at)`,
  `CREATE TABLE IF NOT EXISTS admin_sessions(token TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS wrong(student_id INTEGER NOT NULL, goro_id INTEGER NOT NULL, PRIMARY KEY(student_id, goro_id))`,
  // 指紋・顔認証（パスキー）。id は認証器が決める ID（base64url）、jwk は公開鍵
  `CREATE TABLE IF NOT EXISTS passkeys(id TEXT PRIMARY KEY, student_id INTEGER NOT NULL, jwk TEXT NOT NULL, alg INTEGER NOT NULL, sign_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, last_used INTEGER)`,
  `CREATE INDEX IF NOT EXISTS passkeys_student ON passkeys(student_id)`,
  // パスキーの登録・ログインのときに一度だけ使う乱数
  `CREATE TABLE IF NOT EXISTS challenges(challenge TEXT PRIMARY KEY, kind TEXT NOT NULL, student_id INTEGER, expires_at INTEGER NOT NULL)`,
];

// あとから足した列。古いデータベースにもない列だけを足す（何度動いても同じ結果になる）
const COLUMNS = {
  students: [
    ['klass', `TEXT NOT NULL DEFAULT ''`],          // 組（例：3年1組）
    ['num', 'INTEGER'],                             // 番号
    ['must_change', 'INTEGER NOT NULL DEFAULT 0'],  // 1 のあいだは、最初にパスワードを変えてもらう
    ['welcome', 'INTEGER NOT NULL DEFAULT 0'],      // 初回ログイン記念ガチャを回した時刻（まだなら 0）
  ],
};

export const keyOf = (y, ev) => y.replace(/頃$/, '') + '|' + ev;

let ready = null;
export function ensureDb(env) {
  if (!ready) ready = init(env.DB).catch(e => { ready = null; throw e; });
  return ready;
}

async function init(db) {
  await db.batch(SCHEMA.map(s => db.prepare(s)));
  for (const [table, cols] of Object.entries(COLUMNS)) {
    const have = new Set((await db.prepare(`PRAGMA table_info(${table})`).all()).results.map(r => r.name));
    for (const [c, t] of cols) {
      if (have.has(c)) continue;
      // 別の isolate が同時に足していたら duplicate column になるので、それは気にしない
      try { await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${c} ${t}`).run(); }
      catch (e) { if (!/duplicate column/i.test(String(e && e.message))) throw e; }
    }
  }
  const seeded = await db.prepare(`SELECT v FROM settings WHERE k='seeded'`).first('v');
  if (seeded) return;
  const now = Date.now();
  const st = [];
  for (const [era, y, ev, g, r, al] of GORO) {
    st.push(db.prepare(`INSERT OR IGNORE INTO goro(key,era,y,ev,g,r,al,updated_at) VALUES(?,?,?,?,?,?,?,?)`).bind(keyOf(y, ev), era, y, ev, g, r, al, now));
  }
  TIMELINE.forEach((ch, i) => {
    st.push(db.prepare(`INSERT OR IGNORE INTO chapters(id,pos,data,updated_at) VALUES(?,?,?,?)`).bind(i + 1, i + 1, JSON.stringify(ch), now));
  });
  for (let i = 0; i < st.length; i += 100) await db.batch(st.slice(i, i + 100));
  await db.batch([
    db.prepare(`INSERT OR IGNORE INTO settings(k,v) VALUES('notice','')`),
    db.prepare(`INSERT OR IGNORE INTO settings(k,v) VALUES('login_required','0')`),
    db.prepare(`INSERT OR IGNORE INTO settings(k,v) VALUES('data_ver','1')`),
    db.prepare(`INSERT OR REPLACE INTO settings(k,v) VALUES('seeded',?)`).bind(String(now)),
  ]);
}

export async function getSettings(db) {
  const { results } = await db.prepare(`SELECT k,v FROM settings`).all();
  const s = Object.fromEntries(results.map(r => [r.k, r.v]));
  return { notice: s.notice || '', loginRequired: s.login_required === '1', dataVer: s.data_ver || '1' };
}

export const bumpDataVer = db =>
  db.prepare(`UPDATE settings SET v=CAST(CAST(v AS INTEGER)+1 AS TEXT) WHERE k='data_ver'`);
