# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 概要

世界史 年号ゴロ道場：大学入試向けの世界史年号ゴロ合わせ暗記アプリと、先生用の管理者画面。Cloudflare Workers ＋ D1 で動く。外部ライブラリなし、ビルドなし、テストなし。画面の文字・コミットメッセージ・README は日本語なので、新しく書くものも日本語にする。

## コマンド

- ローカルで確認：`npx wrangler dev`（`http://localhost:8787/` が生徒用、`/admin/` が管理者画面。D1 もローカルに作られる）。`.dev.vars` に `DEV_ADMIN_EMAIL=...` があると localhost からだけ Access なしで管理者画面に入れる。
- デプロイ：`npx wrangler deploy`（Cloudflare の Git 連携で main から自動。ビルドコマンドは空欄）。バンドルの確認だけなら `npx wrangler deploy --dry-run --outdir <dir>`。
- ローカルの DB を初期状態に戻す：`.wrangler/` を消す。
- プルリクのプレビュー（`npx wrangler preview`）には `wrangler.jsonc` の `previews` ブロックが必要。プレビューには D1 をつないでいないので、API と管理者画面は 503 を返す。

## 構成

- `src/worker.js`：`/api/*`（生徒用）と `/admin*`（管理者用）だけを受け持つ。それ以外は `env.ASSETS` で `public/` をそのまま配る（`wrangler.jsonc` の `run_worker_first`）。書き込み系のリクエストには `x-goro: 1` ヘッダーを必須にしている（CSRF 対策）。
- `src/db.js`：表の定義（`CREATE TABLE IF NOT EXISTS`）と初期データ投入。マイグレーションのコマンドは使わず、Worker が isolate ごとに一度 `ensureDb()` で表を作る。表を変えるときはここに追記し、既存の本番データを壊さない形（`ALTER TABLE` を冪等に）にする。`ERAS`・`REGIONS` もここにある（クライアントの `ERAS`・`REG` と揃える）。
- `src/seed-data.js`：最初の1回だけ入れる初期データ（ゴロ500個・年表10章）。`settings.seeded` があれば二度と入れない。本番のデータはもう D1 が正なので、ここを直しても本番には反映されない。
- `src/seed-people.js`：人物カードの初期データ。`settings.seeded_people` があれば二度と入れない（後から足したので、ゴロとは別の目印で本番にも1回だけ入る）。
- `src/auth.js`：生徒のパスワード（PBKDF2）とセッション（HttpOnly クッキー、トークンは SHA-256 で保存）、管理者の認証。`ACCESS_TEAM_DOMAIN`・`ACCESS_AUD` があれば Cloudflare Access の JWT を検証し（静的アセットつき Worker では `ctx.access` が渡らないので自分で検証）、なければシークレット `ADMIN_PASSWORD`（10文字以上）でのログイン（`/admin/login`、`admin_sessions` 表、Path=/admin のクッキー）。どちらもなければ誰も入れない。
- `public/index.html`：生徒用アプリ。起動時に `/api/data` からゴロ・年表・お知らせ・ログイン状態を読む（ログイン必須で未ログインなら 401 → ログイン画面）。データ以外のロジックは1つの `(async()=>{ … })()` の中。
- `public/admin/index.html`：管理者画面（利用状況・生徒アカウント・ゴロ・年表・お知らせ/設定のタブ）。`/admin/api/*` を呼ぶ。

## データの決まり

- ゴロ（`goro` 表）：`era|y|ev|g|r|al`。紀元前は `前770`、おおよその年は `1450頃`。ゴロの中の `**…**` は年号を表す部分で `fmtG` が `<b>` にする。`al` は年表の表記ゆれ（`／` 区切り）で、年表のマスとゴロを結びつける（`goroOf`）。
- `key` 列は作成時の「年号（頃を除く）|出来事」で、**あとで出来事名や年号を直しても変えない**。クライアントの `d.k` はこれで、localStorage の復習リスト（`goro-wrong`）と `THEMES`（つながり）の目印になっている。サーバー側の記録（`answers`・`wrong` 表）は `goro.id` で持つ。
- 年表（`chapters` 表）：章ごとの JSON `{title, cols:[[列名, 上の見出し]], rows:[{b:世紀, cells:[{c:列, s:横に何列, t, y, h:色(b/r/o/g/p), era}]} | {b, note, c}]}`。検証は `worker.js` の `chapterInput`。
- 管理者がデータを変えると `settings.data_ver` が上がり、Worker の中のキャッシュ（`content()`）が読み直される。
- 地域タグの CSS クラス `.r0〜.r8` は `REG` の中での順番で決まる。地域を足したり並べ替えたりするときは、クライアントの `REG`、`src/db.js` の `REGIONS`、CSS をそろえて直す。
- 個数（ゴロ一覧の「〇個」）は `DATA.length` から出すので、手で書かない。人物一覧の「〇人」も `PEOPLE.length` から出す。
- 人物（`people` 表）：`name`・`al`（別名、／区切り）・`life`（生没年・在位。最初の年で並べる。`前`・`世紀` も読む）・`role`・`feats`（業績、改行区切り）・`img`/`img_credit`/`img_page`（画像・作者とライセンス・出典ページ）。`key` は作成時の名前で変えない（クライアントの復習リスト `person-wrong` の目印）。サーバー側の記録は `person_answers`・`person_wrong` 表で、利用状況の集計はゴロの `answers` とあわせた `all_answers` ビューから出す。
- 人物カードの「かかわる年号ゴロ」は、人物名か別名が出来事名（またはゴロの `al`）に入っているゴロを自動でつなぐ（`hitName`）。名前のすぐあとに数字・＝が続くもの、カタカナの名前にカタカナが続くものはつながない。
- 人物の画像は `findImage`（`worker.js`）が日本語版 Wikipedia の記事の代表画像（自由に使える画像だけ）を探し、Commons から作者とライセンスを読む。Wikimedia には一般的な User-Agent を送る。管理者画面から呼ぶときだけ外へ出る。画像を付けるなら作者・ライセンスの表示が必須。
