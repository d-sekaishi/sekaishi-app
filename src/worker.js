// 世界史 年号ゴロ道場の Worker。
// 画面（public/ の静的ファイル）はそのまま配り、/api/* と /admin* だけをここで受け持つ。
import { ensureDb, getSettings, bumpDataVer, keyOf, ERAS, REGIONS } from './db.js';
import {
  hashPassword, verifyPassword, newPassword, createSession, clearCookie,
  currentStudent, endSession, checkAdmin, adminMode, adminLogin, adminLogout,
} from './auth.js';

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } });
const fail = (status, message) => json({ error: message }, status);
const html = (s, status = 200) => new Response(s, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } });

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = msg => { throw new HttpError(400, msg); };

async function body(req) {
  if (!(req.headers.get('content-type') || '').includes('application/json')) bad('JSON で送ってください');
  try { return await req.json(); } catch { bad('JSON が読めません'); }
}
// 別のサイトからフォーム送信などで操作されないよう、書き込みにはこの印を必ず付けてもらう
const sameApp = req => req.method === 'GET' || req.headers.get('x-goro') === '1';

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const p = url.pathname;
    try {
      if ((p.startsWith('/api/') || p.startsWith('/admin/api/')) && !env.DB) {
        // プレビューではデータベースをつないでいない
        return fail(503, 'このアドレス（プレビュー）ではデータベースを使えません');
      }
      if (p.startsWith('/api/')) {
        if (!sameApp(req)) return fail(403, 'forbidden');
        await ensureDb(env);
        return await studentApi(req, env, p.slice(5));
      }
      if (p === '/admin' || p.startsWith('/admin/')) {
        if (!env.DB) return html(PAGE('管理者画面は使えません', '<h1>管理者画面は使えません</h1><p>このアドレス（プレビュー）にはデータベースをつないでいないので、管理者画面は開けません。</p>'), 503);
        await ensureDb(env);
        // パスワードでのログイン（Cloudflare Access を使わないとき）
        if (p === '/admin/login' || p === '/admin/logout') {
          const mode = adminMode(env);
          if (p === '/admin/logout' && req.method === 'POST') {
            if (!sameApp(req)) return fail(403, 'forbidden');
            return json({ ok: true }, 200, { 'set-cookie': await adminLogout(req, env.DB) });
          }
          if (mode !== 'password') return Response.redirect(new URL('/admin/', url), 302);
          if (req.method === 'POST') {
            if (!sameApp(req)) return fail(403, 'forbidden');
            const b = await body(req);
            const r = await adminLogin(env.DB, env, b.password);
            return r.error ? fail(r.status, r.error) : json({ ok: true }, 200, { 'set-cookie': r.cookie });
          }
          return html(LOGIN_PAGE);
        }
        const a = await checkAdmin(req, env);
        const isApi = p.startsWith('/admin/api/');
        if (a.error) {
          if (isApi) return fail(401, a.error);
          if (a.error === 'password') return Response.redirect(new URL('/admin/login', url), 302);
          return html(a.error === 'login' ? DENIED_PAGE : a.error === 'short' ? SHORT_PAGE : SETUP_PAGE, a.error === 'login' ? 403 : 503);
        }
        if (!isApi) {
          if (p !== '/admin/') return Response.redirect(new URL('/admin/', url), 302);
          const r = await env.ASSETS.fetch(new Request(new URL('/admin/', url), req));
          const h = new Headers(r.headers);
          h.set('cache-control', 'no-store');
          h.set('x-robots-tag', 'noindex');
          return new Response(r.body, { status: r.status, headers: h });
        }
        if (!sameApp(req)) return fail(403, 'forbidden');
        await ensureDb(env);
        return await adminApi(req, env, p.slice(11), a.email);
      }
      return env.ASSETS.fetch(req);
    } catch (e) {
      if (e instanceof HttpError) return fail(e.status, e.message);
      console.error(e);
      return fail(500, 'サーバーでエラーが起きました');
    }
  },
};

// ================= 生徒側 =================
let cache = { ver: '', goro: null, timeline: null };

async function content(db, ver) {
  if (cache.ver === ver && cache.goro) return cache;
  const [g, c] = await db.batch([
    db.prepare(`SELECT id,key,era,y,ev,g,r,al FROM goro`),
    db.prepare(`SELECT data FROM chapters ORDER BY pos,id`),
  ]);
  cache = { ver, goro: g.results, timeline: c.results.map(r => JSON.parse(r.data)) };
  return cache;
}

async function studentApi(req, env, path) {
  const db = env.DB;
  const m = req.method;

  if (path === 'data' && m === 'GET') {
    const s = await getSettings(db);
    const me = await currentStudent(req, db);
    if (s.loginRequired && !me) return json({ loginRequired: true, notice: s.notice }, 401);
    const c = await content(db, s.dataVer);
    let wrong = null;
    if (me) {
      wrong = (await db.prepare(`SELECT goro_id FROM wrong WHERE student_id=?`).bind(me.id).all()).results.map(r => r.goro_id);
      await db.prepare(`UPDATE students SET last_seen=? WHERE id=?`).bind(Date.now(), me.id).run();
    }
    return json({ loginRequired: s.loginRequired, notice: s.notice, me: me && { name: me.name, login: me.login, welcome: !!me.welcome }, wrong, goro: c.goro, timeline: c.timeline });
  }

  if (path === 'login' && m === 'POST') {
    const b = await body(req);
    const login = String(b.login || '').trim(), pw = String(b.password || '');
    if (!login || !pw) bad('ID とパスワードを入れてください');
    const s = await db.prepare(`SELECT id,pass,disabled,fails,locked_until FROM students WHERE login=?`).bind(login).first();
    if (s && s.locked_until > Date.now()) {
      return fail(429, `何度もまちがえたので、${Math.ceil((s.locked_until - Date.now()) / 60000)}分ほど待ってからもう一度ためしてください`);
    }
    const ok = await verifyPassword(pw, s && s.pass);
    if (!s || !ok || s.disabled) {
      if (s) {
        const f = s.fails + 1;
        await db.prepare(`UPDATE students SET fails=?, locked_until=? WHERE id=?`).bind(f >= 5 ? 0 : f, f >= 5 ? Date.now() + 10 * 60e3 : 0, s.id).run();
      }
      return fail(401, s && ok && s.disabled ? 'このアカウントは今使えません。先生に聞いてください' : 'ID かパスワードがちがいます');
    }
    await db.prepare(`UPDATE students SET fails=0, locked_until=0, last_seen=? WHERE id=?`).bind(Date.now(), s.id).run();
    return json({ ok: true }, 200, { 'set-cookie': await createSession(db, s.id) });
  }

  if (path === 'logout' && m === 'POST') {
    await endSession(req, db);
    return json({ ok: true }, 200, { 'set-cookie': clearCookie });
  }

  // ここから先はログインしている生徒だけ
  const me = await currentStudent(req, db);
  if (!me) return fail(401, 'ログインしてください');

  if (path === 'answers' && m === 'POST') {
    const b = await body(req);
    const items = Array.isArray(b.items) ? b.items.slice(0, 100) : [];
    const now = Date.now();
    const st = items
      .filter(x => Number.isInteger(x.id) && typeof x.mode === 'string' && x.mode.length <= 10)
      .map(x => db.prepare(`INSERT INTO answers(student_id,goro_id,ok,mode,at) VALUES(?,?,?,?,?)`).bind(me.id, x.id, x.ok ? 1 : 0, x.mode, now));
    st.push(db.prepare(`UPDATE students SET last_seen=? WHERE id=?`).bind(now, me.id));
    await db.batch(st);
    return json({ ok: true });
  }

  // 初回ログイン記念ガチャを回した（1回だけ。2回目からは何もしない）
  if (path === 'welcome' && m === 'POST') {
    await db.prepare(`UPDATE students SET welcome=? WHERE id=? AND welcome=0`).bind(Date.now(), me.id).run();
    return json({ ok: true });
  }

  if (path === 'wrong' && m === 'PUT') {
    const b = await body(req);
    const ids = [...new Set((Array.isArray(b.ids) ? b.ids : []).filter(Number.isInteger))].slice(0, 5000);
    const st = [db.prepare(`DELETE FROM wrong WHERE student_id=?`).bind(me.id)];
    for (const id of ids) st.push(db.prepare(`INSERT OR IGNORE INTO wrong(student_id,goro_id) VALUES(?,?)`).bind(me.id, id));
    await db.batch(st);
    return json({ ok: true });
  }

  return fail(404, 'not found');
}

// ================= 管理者側 =================
const LOGIN_RE = /^[a-z0-9][a-z0-9_-]{1,23}$/i;
const Y_RE = /^前?\d{1,4}頃?$/;
const str = (v, max, name) => {
  const s = String(v ?? '').trim();
  if (!s) bad(`${name}を入れてください`);
  if (s.length > max) bad(`${name}が長すぎます（${max}文字まで）`);
  return s;
};

function goroInput(b) {
  const era = String(b.era || ''), r = String(b.r || '');
  if (!ERAS.includes(era)) bad('時代を選んでください');
  if (!REGIONS.includes(r)) bad('地域を選んでください');
  const y = str(b.y, 10, '年号').replace(/\s/g, '').replace(/年/g, '').replace(/^紀元前/, '前').replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  if (!Y_RE.test(y)) bad('年号は「1492」「前221」「1450頃」のように書いてください');
  const ev = str(b.ev, 120, '出来事'), g = str(b.g, 200, 'ゴロ');
  const al = String(b.al || '').split(/[／\/\n]/).map(s => s.trim()).filter(Boolean).join('／');
  if (al.length > 300) bad('別名が長すぎます');
  return { era, y, ev, g, r, al };
}

function chapterInput(b) {
  const d = b && b.data;
  if (!d || typeof d !== 'object') bad('年表のデータがありません');
  const title = str(d.title, 200, '章の名前');
  if (!Array.isArray(d.cols) || !d.cols.length || d.cols.length > 20) bad('列は1〜20個にしてください');
  const cols = d.cols.map(c => [str(Array.isArray(c) ? c[0] : c, 60, '列の名前'), String((Array.isArray(c) && c[1]) || '').trim().slice(0, 60)]);
  const n = cols.length;
  if (!Array.isArray(d.rows) || d.rows.length > 1000) bad('行が多すぎます');
  const rows = d.rows.map(r => {
    const b = String(r.b ?? '').trim().slice(0, 20);
    if (r.note !== undefined) return { note: str(r.note, 2000, 'まとめ'), c: Math.max(0, Math.min(n - 1, r.c | 0)), b };
    const cells = (Array.isArray(r.cells) ? r.cells : []).map(c => {
      const col = c.c | 0;
      if (col < 0 || col >= n) bad('列の番号がおかしいマスがあります');
      const y = String(c.y || '').trim().slice(0, 20);
      const t = String(c.t || '').trim();
      if (!t && !y) bad('年号も出来事もないマスがあります');
      if (t.length > 200) bad('マスの出来事が長すぎます（200文字まで）');
      const o = { c: col, s: Math.max(1, Math.min(n - col, c.s | 0 || 1)), t };
      if (y) o.y = y;
      if (c.h && 'brogp'.includes(c.h) && String(c.h).length === 1) o.h = c.h;
      if (c.era) o.era = 1;
      return o;
    }).sort((a, b) => a.c - b.c);
    return { b, cells };
  });
  return { title, cols, rows };
}

async function adminApi(req, env, path, email) {
  const db = env.DB, m = req.method;
  const seg = path.split('/');
  const id = seg[1] !== undefined ? Number(seg[1]) : null;
  if (id !== null && !Number.isInteger(id)) return fail(404, 'not found');
  const now = Date.now();

  if (path === 'me') return json({ email, mode: adminMode(env), eras: ERAS, regions: REGIONS });

  // ---- 設定・お知らせ ----
  if (path === 'settings') {
    if (m === 'GET') return json(await getSettings(db));
    if (m === 'PUT') {
      const b = await body(req);
      const notice = String(b.notice ?? '').slice(0, 1000);
      await db.batch([
        db.prepare(`INSERT OR REPLACE INTO settings(k,v) VALUES('notice',?)`).bind(notice),
        db.prepare(`INSERT OR REPLACE INTO settings(k,v) VALUES('login_required',?)`).bind(b.loginRequired ? '1' : '0'),
      ]);
      return json(await getSettings(db));
    }
  }

  // ---- 利用状況 ----
  if (path === 'stats' && m === 'GET') {
    const d7 = now - 7 * 864e5, d30 = now - 30 * 864e5;
    const [tot, week, days, modes, hard] = await db.batch([
      db.prepare(`SELECT (SELECT COUNT(*) FROM students) students, (SELECT COUNT(*) FROM students WHERE disabled=0) active_accounts, (SELECT COUNT(*) FROM answers) answers`),
      db.prepare(`SELECT COUNT(DISTINCT student_id) users, COUNT(*) n, COALESCE(SUM(ok),0) ok FROM answers WHERE at>?`).bind(d7),
      db.prepare(`SELECT CAST((at+32400000)/86400000 AS INTEGER) day, COUNT(*) n, COUNT(DISTINCT student_id) users FROM answers WHERE at>? GROUP BY day ORDER BY day`).bind(now - 14 * 864e5),
      db.prepare(`SELECT mode, COUNT(*) n, SUM(ok) ok FROM answers WHERE at>? GROUP BY mode ORDER BY n DESC`).bind(d30),
      db.prepare(`SELECT a.goro_id id, g.y, g.ev, g.r, COUNT(*) n, SUM(a.ok) ok FROM answers a JOIN goro g ON g.id=a.goro_id
                  WHERE a.at>? GROUP BY a.goro_id HAVING n>=3 ORDER BY (n-ok)*1.0/n DESC, n DESC LIMIT 20`).bind(d30),
    ]);
    return json({ total: tot.results[0], week: week.results[0], days: days.results, modes: modes.results, hard: hard.results });
  }

  // ---- 生徒アカウント ----
  if (path === 'students' && m === 'GET') {
    const d7 = now - 7 * 864e5;
    const { results } = await db.prepare(
      `SELECT s.id, s.login, s.name, s.disabled, s.created_at, s.last_seen,
        (SELECT COUNT(*) FROM answers a WHERE a.student_id=s.id) n,
        (SELECT COALESCE(SUM(ok),0) FROM answers a WHERE a.student_id=s.id) ok,
        (SELECT COUNT(*) FROM answers a WHERE a.student_id=s.id AND a.at>?) n7,
        (SELECT COUNT(*) FROM wrong w WHERE w.student_id=s.id) wrong
       FROM students s ORDER BY s.login`
    ).bind(d7).all();
    return json({ students: results });
  }

  if (path === 'students' && m === 'POST') {
    const b = await body(req);
    const rows = Array.isArray(b.rows) ? b.rows : [];
    if (!rows.length) bad('名前を1人以上入れてください');
    if (rows.length > 200) bad('一度に作れるのは200人までです');
    const existing = new Set((await db.prepare(`SELECT lower(login) l FROM students`).all()).results.map(r => r.l));
    let seq = 1;
    const nextId = () => { let l; do l = 's' + String(seq++).padStart(3, '0'); while (existing.has(l)); return l; };
    const plan = rows.map(r => {
      const name = str(r.name, 40, '名前');
      let login = String(r.login || '').trim();
      if (login) {
        if (!LOGIN_RE.test(login)) bad(`ID「${login}」は英数字・-・_ の2〜24文字にしてください`);
        if (existing.has(login.toLowerCase())) bad(`ID「${login}」はもう使われています`);
      } else login = nextId();
      existing.add(login.toLowerCase());
      return { login, name, password: newPassword() };
    });
    const st = [];
    for (const x of plan) st.push(db.prepare(`INSERT INTO students(login,name,pass,created_at) VALUES(?,?,?,?)`).bind(x.login, x.name, await hashPassword(x.password), now));
    await db.batch(st);
    return json({ created: plan });
  }

  if (seg[0] === 'students' && id !== null) {
    const s = await db.prepare(`SELECT id,login,name,disabled,created_at,last_seen FROM students WHERE id=?`).bind(id).first();
    if (!s) return fail(404, 'その生徒は見つかりません');
    if (seg[2] === 'reset' && m === 'POST') {
      const password = newPassword();
      await db.batch([
        db.prepare(`UPDATE students SET pass=?, fails=0, locked_until=0 WHERE id=?`).bind(await hashPassword(password), id),
        db.prepare(`DELETE FROM sessions WHERE student_id=?`).bind(id),
      ]);
      return json({ login: s.login, name: s.name, password });
    }
    if (m === 'GET') {
      const d30 = now - 30 * 864e5;
      const [modes, weak, wrong, recent] = await db.batch([
        db.prepare(`SELECT mode, COUNT(*) n, SUM(ok) ok FROM answers WHERE student_id=? GROUP BY mode ORDER BY n DESC`).bind(id),
        db.prepare(`SELECT g.id, g.y, g.ev, g.r, COUNT(*) n, SUM(a.ok) ok FROM answers a JOIN goro g ON g.id=a.goro_id
                    WHERE a.student_id=? GROUP BY a.goro_id HAVING n-ok>0 ORDER BY (n-ok) DESC, (n-ok)*1.0/n DESC LIMIT 15`).bind(id),
        db.prepare(`SELECT g.id, g.y, g.ev, g.r FROM wrong w JOIN goro g ON g.id=w.goro_id WHERE w.student_id=? ORDER BY g.id`).bind(id),
        db.prepare(`SELECT CAST((at+32400000)/86400000 AS INTEGER) day, COUNT(*) n, SUM(ok) ok FROM answers WHERE student_id=? AND at>? GROUP BY day ORDER BY day`).bind(id, d30),
      ]);
      return json({ student: s, modes: modes.results, weak: weak.results, wrong: wrong.results, days: recent.results });
    }
    if (m === 'PATCH') {
      const b = await body(req);
      const name = b.name !== undefined ? str(b.name, 40, '名前') : s.name;
      const disabled = b.disabled !== undefined ? (b.disabled ? 1 : 0) : s.disabled;
      const st = [db.prepare(`UPDATE students SET name=?, disabled=? WHERE id=?`).bind(name, disabled, id)];
      if (disabled) st.push(db.prepare(`DELETE FROM sessions WHERE student_id=?`).bind(id));
      await db.batch(st);
      return json({ ok: true });
    }
    if (m === 'DELETE') {
      await db.batch(['sessions', 'answers', 'wrong'].map(t => db.prepare(`DELETE FROM ${t} WHERE student_id=?`).bind(id))
        .concat(db.prepare(`DELETE FROM students WHERE id=?`).bind(id)));
      return json({ ok: true });
    }
  }

  // ---- ゴロ ----
  if (path === 'goro' && m === 'GET') {
    const { results } = await db.prepare(
      `SELECT g.*, (SELECT COUNT(*) FROM answers a WHERE a.goro_id=g.id) n, (SELECT COALESCE(SUM(ok),0) FROM answers a WHERE a.goro_id=g.id) ok FROM goro g`
    ).all();
    return json({ goro: results });
  }
  if (path === 'goro' && m === 'POST') {
    const x = goroInput(await body(req));
    const key = keyOf(x.y, x.ev);
    if (await db.prepare(`SELECT 1 FROM goro WHERE key=?`).bind(key).first()) bad('同じ年号・出来事のゴロがもうあります');
    const [r] = await db.batch([
      db.prepare(`INSERT INTO goro(key,era,y,ev,g,r,al,updated_at) VALUES(?,?,?,?,?,?,?,?) RETURNING id`).bind(key, x.era, x.y, x.ev, x.g, x.r, x.al, now),
      bumpDataVer(db),
    ]);
    return json({ id: r.results[0].id });
  }
  if (seg[0] === 'goro' && id !== null) {
    if (m === 'PUT') {
      const x = goroInput(await body(req));
      const r = await db.batch([
        db.prepare(`UPDATE goro SET era=?,y=?,ev=?,g=?,r=?,al=?,updated_at=? WHERE id=?`).bind(x.era, x.y, x.ev, x.g, x.r, x.al, now, id),
        bumpDataVer(db),
      ]);
      if (!r[0].meta.changes) return fail(404, 'そのゴロは見つかりません');
      return json({ ok: true });
    }
    if (m === 'DELETE') {
      await db.batch([
        db.prepare(`DELETE FROM goro WHERE id=?`).bind(id),
        db.prepare(`DELETE FROM wrong WHERE goro_id=?`).bind(id),
        db.prepare(`DELETE FROM answers WHERE goro_id=?`).bind(id),
        bumpDataVer(db),
      ]);
      return json({ ok: true });
    }
  }

  // ---- 年表（章ごと） ----
  if (path === 'chapters' && m === 'GET') {
    const { results } = await db.prepare(`SELECT id,pos,data,updated_at FROM chapters ORDER BY pos,id`).all();
    return json({ chapters: results.map(r => ({ id: r.id, pos: r.pos, updated_at: r.updated_at, data: JSON.parse(r.data) })) });
  }
  if (path === 'chapters' && m === 'POST') {
    const data = chapterInput(await body(req));
    const pos = ((await db.prepare(`SELECT MAX(pos) p FROM chapters`).first('p')) || 0) + 1;
    const [r] = await db.batch([
      db.prepare(`INSERT INTO chapters(pos,data,updated_at) VALUES(?,?,?) RETURNING id`).bind(pos, JSON.stringify(data), now),
      bumpDataVer(db),
    ]);
    return json({ id: r.results[0].id });
  }
  if (seg[0] === 'chapters' && id !== null) {
    if (m === 'PUT') {
      const b = await body(req);
      const data = chapterInput(b);
      // ほかの人（別のタブ）が先に保存していたら上書きしない
      const cur = await db.prepare(`SELECT updated_at FROM chapters WHERE id=?`).bind(id).first();
      if (!cur) return fail(404, 'その章は見つかりません');
      if (b.updated_at !== undefined && b.updated_at !== cur.updated_at) return fail(409, 'この章は別の画面で先に保存されています。読み込み直してから直してください');
      await db.batch([
        db.prepare(`UPDATE chapters SET data=?, updated_at=? WHERE id=?`).bind(JSON.stringify(data), now, id),
        bumpDataVer(db),
      ]);
      return json({ ok: true, updated_at: now });
    }
    if (m === 'DELETE') {
      await db.batch([db.prepare(`DELETE FROM chapters WHERE id=?`).bind(id), bumpDataVer(db)]);
      return json({ ok: true });
    }
    if (seg[2] === 'move' && m === 'POST') {
      const b = await body(req);
      const { results } = await db.prepare(`SELECT id FROM chapters ORDER BY pos,id`).all();
      const ids = results.map(r => r.id);
      const i = ids.indexOf(id), j = i + (b.dir < 0 ? -1 : 1);
      if (i < 0) return fail(404, 'その章は見つかりません');
      if (j >= 0 && j < ids.length) [ids[i], ids[j]] = [ids[j], ids[i]];
      await db.batch(ids.map((x, k) => db.prepare(`UPDATE chapters SET pos=? WHERE id=?`).bind(k + 1, x)).concat(bumpDataVer(db)));
      return json({ ok: true });
    }
  }

  return fail(404, 'not found');
}

const PAGE = (title, body) => `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#2b5243;color:#f3f0e6;font:16px/1.7 system-ui,sans-serif}main{max-width:560px;padding:32px 24px}h1{color:#ffd84a;font-size:22px}code{background:rgba(0,0,0,.25);padding:1px 6px;border-radius:4px}</style></head><body><main>${body}</main></body></html>`;
const SETUP_PAGE = PAGE('管理者画面の準備がまだです', `<h1>管理者画面の準備がまだです</h1><p>管理者のパスワードがまだ決まっていないので、だれも入れないようにしています。</p><p>Cloudflare のダッシュボードで、この Worker の「設定（Settings）」→「変数とシークレット（Variables and Secrets）」に、種類「シークレット（Secret）」、名前 <code>ADMIN_PASSWORD</code> で管理者のパスワード（10文字以上）を足してください。</p>`);
const SHORT_PAGE = PAGE('管理者のパスワードが短すぎます', `<h1>管理者のパスワードが短すぎます</h1><p>シークレット <code>ADMIN_PASSWORD</code> は10文字以上にしてください。短いあいだは、だれも入れないようにしています。</p>`);
const LOGIN_PAGE = PAGE('管理者ログイン', `<h1>管理者ログイン</h1><form id="f"><label for="pw">管理者のパスワード</label><input id="pw" type="password" autocomplete="current-password" required autofocus><p id="e" role="alert"></p><button>ログイン</button></form>
<style>form{display:grid;gap:10px}label{font-weight:700}input{min-height:48px;font-size:16px;padding:8px 12px;border-radius:10px;border:0}button{justify-self:start;min-height:48px;padding:10px 24px;border-radius:24px;border:0;background:#ffd84a;color:#1d3a2f;font-weight:700;font-size:16px;cursor:pointer}#e{margin:0;min-height:1.4em;color:#ffb3a8;font-weight:700}</style>
<script>document.getElementById('f').onsubmit=async e=>{e.preventDefault();const b=e.target.querySelector('button'),m=document.getElementById('e');b.disabled=true;m.textContent='';try{const r=await fetch('/admin/login',{method:'POST',headers:{'x-goro':'1','content-type':'application/json'},body:JSON.stringify({password:document.getElementById('pw').value})});if(r.ok){location.href='/admin/';return}m.textContent=(await r.json().catch(()=>({}))).error||'ログインできませんでした'}catch(x){m.textContent='通信できませんでした'}b.disabled=false}</script>`);
const DENIED_PAGE = PAGE('管理者画面に入れません', `<h1>管理者画面に入れません</h1><p>Cloudflare Access のログインを確認できませんでした。管理者として登録したメールアドレスでログインし直してください。</p>`);
