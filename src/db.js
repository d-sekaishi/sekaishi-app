// データベース（D1）の表づくりと初期データの投入。
// マイグレーションのコマンドを打たなくて済むよう、Worker が起動したときに自分で表を作る。
import { GORO, TIMELINE } from './seed-data.js';
import { PEOPLE } from './seed-people.js';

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
  // 人物カード
  `CREATE TABLE IF NOT EXISTS people(
    id INTEGER PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,        -- 作ったときの人物名。あとで名前を直しても変えない（復習リストの目印）
    era TEXT NOT NULL, r TEXT NOT NULL, name TEXT NOT NULL,
    al TEXT NOT NULL DEFAULT '',     -- 別名（／区切り）。出来事名にこれが入っているゴロをカードに出す
    life TEXT NOT NULL,              -- 生没年・在位（並べる順番もここの最初の年で決める）
    role TEXT NOT NULL DEFAULT '',   -- 肩書き
    feats TEXT NOT NULL DEFAULT '',  -- 主な業績（1行に1つ）
    img TEXT NOT NULL DEFAULT '',        -- 肖像画・銅像などの画像の URL（ふつうは Wikimedia Commons）
    img_credit TEXT NOT NULL DEFAULT '', -- 画像の作者・ライセンスの表示
    img_page TEXT NOT NULL DEFAULT '',   -- 画像の出典ページ
    updated_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS person_answers(id INTEGER PRIMARY KEY, student_id INTEGER NOT NULL, person_id INTEGER NOT NULL, ok INTEGER NOT NULL, at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS person_answers_student ON person_answers(student_id, at)`,
  `CREATE INDEX IF NOT EXISTS person_answers_person ON person_answers(person_id)`,
  `CREATE INDEX IF NOT EXISTS person_answers_at ON person_answers(at)`,
  `CREATE TABLE IF NOT EXISTS person_wrong(student_id INTEGER NOT NULL, person_id INTEGER NOT NULL, PRIMARY KEY(student_id, person_id))`,
  // 利用状況の集計用：ゴロの解答と人物カードの解答をまとめて見る
  `CREATE VIEW IF NOT EXISTS all_answers AS
    SELECT student_id, ok, mode, at FROM answers
    UNION ALL SELECT student_id, ok, 'person' AS mode, at FROM person_answers`,
];

export const keyOf = (y, ev) => y.replace(/頃$/, '') + '|' + ev;

let ready = null;
export function ensureDb(env) {
  if (!ready) ready = init(env.DB).catch(e => { ready = null; throw e; });
  return ready;
}

async function init(db) {
  await db.batch(SCHEMA.map(s => db.prepare(s)));
  const seeded = await db.prepare(`SELECT v FROM settings WHERE k='seeded'`).first('v');
  if (!seeded) await seedFirst(db);
  const seededPeople = await db.prepare(`SELECT v FROM settings WHERE k='seeded_people'`).first('v');
  if (!seededPeople) await seedPeople(db);
}

// 人物カードは後から足したので、すでに動いている本番にも1回だけ入れる
async function seedPeople(db) {
  const now = Date.now();
  const st = PEOPLE.map(([era, r, name, al, life, role, feats]) =>
    db.prepare(`INSERT OR IGNORE INTO people(key,era,r,name,al,life,role,feats,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`)
      .bind(name, era, r, name, al, life, role, feats.join('\n'), now));
  for (let i = 0; i < st.length; i += 100) await db.batch(st.slice(i, i + 100));
  await db.batch([
    db.prepare(`INSERT OR REPLACE INTO settings(k,v) VALUES('seeded_people',?)`).bind(String(now)),
    bumpDataVer(db),
  ]);
}

async function seedFirst(db) {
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
