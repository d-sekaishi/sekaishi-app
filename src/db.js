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
  // 解いた記録の集計。無料プランの D1 は1日の書き込み・読み込みの行数に上限があるので、
  // 1問ごとに answers へ1行足す（索引こみで4行の書き込み）のをやめ、合計だけを足していく。
  // 生徒×ゴロごとの合計（出題数・正解数・最後に解いた時刻）
  `CREATE TABLE IF NOT EXISTS st_goro(student_id INTEGER NOT NULL, goro_id INTEGER NOT NULL, n INTEGER NOT NULL, ok INTEGER NOT NULL, last_at INTEGER NOT NULL,
    PRIMARY KEY(student_id, goro_id)) WITHOUT ROWID`,
  // 日（日本時間）×生徒×モードごとの合計
  `CREATE TABLE IF NOT EXISTS st_day(day INTEGER NOT NULL, student_id INTEGER NOT NULL, mode TEXT NOT NULL, n INTEGER NOT NULL, ok INTEGER NOT NULL,
    PRIMARY KEY(day, student_id, mode)) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS st_day_student ON st_day(student_id, day)`,
];

// 日本時間の日付の通し番号（answers の at から日をまとめていたときと同じ式）
export const dayOf = t => Math.floor((t + 9 * 3600e3) / 864e5);

// あとから足した列。古いデータベースにもない列だけを足す（何度動いても同じ結果になる）
const COLUMNS = {
  students: [
    ['klass', `TEXT NOT NULL DEFAULT ''`],          // 組（例：3年1組）
    ['num', 'INTEGER'],                             // 番号
    ['must_change', 'INTEGER NOT NULL DEFAULT 0'],  // 1 のあいだは、最初にパスワードを変えてもらう
    ['welcome', 'INTEGER NOT NULL DEFAULT 0'],      // 初回ログイン記念ガチャを回した時刻（まだなら 0）
    ['n', 'INTEGER NOT NULL DEFAULT 0'],            // これまでに解いた問題の数
    ['ok', 'INTEGER NOT NULL DEFAULT 0'],           // そのうち正解した数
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
  // 前の版で answers にためた記録を、集計の表へ一度だけ足す。
  // 1つのバッチ（トランザクション）の中で、どの文も「まだ移していない」ときだけ動き、最後に印をつけるので、
  // 何度動いても、同時に動いても、二重には足されない。書き込みの上限などで失敗しても、次の起動でやり直す
  try {
    const todo = `(SELECT v FROM settings WHERE k='agg_v1') IS NULL`;
    // 移し終わっていれば何もしない（answers を毎回読み直さないよう、先に印だけ見る）
    if (!(await db.prepare(`SELECT v FROM settings WHERE k='agg_v1'`).first('v'))) await db.batch([
      db.prepare(`INSERT INTO st_goro(student_id,goro_id,n,ok,last_at)
        SELECT student_id, goro_id, COUNT(*), SUM(ok), MAX(at) FROM answers WHERE ${todo} GROUP BY student_id, goro_id
        ON CONFLICT(student_id,goro_id) DO UPDATE SET n=n+excluded.n, ok=ok+excluded.ok, last_at=max(last_at,excluded.last_at)`),
      db.prepare(`INSERT INTO st_day(day,student_id,mode,n,ok)
        SELECT CAST((at+32400000)/86400000 AS INTEGER) d, student_id, mode, COUNT(*), SUM(ok) FROM answers WHERE ${todo} GROUP BY d, student_id, mode
        ON CONFLICT(day,student_id,mode) DO UPDATE SET n=n+excluded.n, ok=ok+excluded.ok`),
      db.prepare(`UPDATE students SET n=students.n+a.n, ok=students.ok+a.ok
        FROM (SELECT student_id, COUNT(*) n, SUM(ok) ok FROM answers GROUP BY student_id) a
        WHERE a.student_id=students.id AND ${todo}`),
      db.prepare(`INSERT OR IGNORE INTO settings(k,v) VALUES('agg_v1',?)`).bind(String(Date.now())),
    ]);
  } catch (e) { console.error('agg_v1', e); }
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
