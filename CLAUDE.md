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
- `src/auth.js`：生徒のパスワード（PBKDF2）とセッション（HttpOnly クッキー、トークンは SHA-256 で保存）、管理者の認証。`ACCESS_TEAM_DOMAIN`・`ACCESS_AUD` があれば Cloudflare Access の JWT を検証し（静的アセットつき Worker では `ctx.access` が渡らないので自分で検証）、なければシークレット `ADMIN_PASSWORD`（10文字以上）でのログイン（`/admin/login`、`admin_sessions` 表、Path=/admin のクッキー）。どちらもなければ誰も入れない。
- `public/index.html`：生徒用アプリ。起動時に `/api/data` からゴロ・年表・お知らせ・ログイン状態を読む（ログイン必須で未ログインなら 401 → ログイン画面）。データ以外のロジックは1つの `(async()=>{ … })()` の中。
- `public/admin/qr.js`・`public/admin/xlsx.js`：QR コード（SVG）と Excel（.xlsx の読み書き）を作る自前の道具。`/admin/*.js` は管理者のログインを確かめてから配る。
- `public/kokumei/`：国名テスト（モード `kuni`）のデータ。`kuni.json` は `[コード, 国名, 地域, 主な国なら1]` の一覧で、国名や「主な国」はここを直すだけでよい。`map.json` は地図の SVG パスで、`tools/kokumei-map.mjs` が Natural Earth から作る（手で直さない。北方領土・千島・樺太・クリミアの扱いもこのスクリプトで決めている）。どちらもモードを開いたときだけ読む。
- `public/admin/index.html`：管理者画面（利用状況・生徒アカウント・ゴロ・年表・お知らせ/設定のタブ）。`/admin/api/*` を呼ぶ。

## データの決まり

- ゴロ（`goro` 表）：`era|y|ev|g|r|al`。紀元前は `前770`、おおよその年は `1450頃`。ゴロの中の `**…**` は年号を表す部分で `fmtG` が `<b>` にする。`al` は年表の表記ゆれ（`／` 区切り）で、年表のマスとゴロを結びつける（`goroOf`）。
- `key` 列は作成時の「年号（頃を除く）|出来事」で、**あとで出来事名や年号を直しても変えない**。クライアントの `d.k` はこれで、localStorage の復習リスト（`goro-wrong`）と `THEMES`（つながり）の目印になっている。サーバー側の記録（`answers`・`wrong` 表）は `goro.id` で持つ。
- 年表（`chapters` 表）：章ごとの JSON `{title, cols:[[列名, 上の見出し]], rows:[{b:世紀, cells:[{c:列, s:横に何列, t, y, h:色(b/r/o/g/p), era}]} | {b, note, c}]}`。検証は `worker.js` の `chapterInput`。
- 管理者がデータを変えると `settings.data_ver` が上がり、Worker の中のキャッシュ（`content()`）が読み直される。
- 地域タグの CSS クラス `.r0〜.r8` は `REG` の中での順番で決まる。地域を足したり並べ替えたりするときは、クライアントの `REG`、`src/db.js` の `REGIONS`、CSS をそろえて直す。
- 個数（ゴロ一覧の「〇個」）は `DATA.length` から出すので、手で書かない。
- 生徒アカウント（`students` 表）は名前を持たない。ふつうは先生が Excel の「番号」列で決めた番号がそのまま ID（`login`）で、その番号で呼ぶ（`labelOf`。英数字と - _ . の2〜24文字、`LOGIN_RE`）。前の版の形（`klass` 組・`num` 番号、ID は空ならランダム）も読める。初期パスワードは `must_change=1` で、最初のログインで生徒が変えるまで `/api/data` は 403 `{mustChange}` を返す。初期パスワードは何百人分もまとめて作るので PBKDF2 の回数を少なくしている（`INITIAL_ITER`）。作成・作り直しは1リクエスト100人まで（画面が分けて送る）。
- ログイン用紙の QR コードは `https://<ホスト>/#i=ID&p=初期パスワード`。生徒用ページが読んだらすぐ URL から消す。
- 東大一問一答（アプリ `todai`、トップの 04）：問題は `public/todai/q.json`（`{cats:[{n,t,y,tip}], q:[[系統, 番号, 問い, [選択肢4つ], 正解の位置0〜3, 解説, 教科書]]}`）で、開いたときだけ読む。先生の Word の【解答・解説】から `python3 tools/todai-docx.py <docx>` で作り直す（手で直さない）。選択肢は毎回まぜて出す。記録は国名テストと同じく `answers` に id なしの `{mode:'todai', ok}` を送るだけで、まちがえた問題（`系統-番号`）は端末の localStorage（`goro-todai-wrong`、ログイン中は `:ID` つき）に持つ。
- 私大難関用語（アプリ `nankan`、トップの 06）：問題は `public/nankan/q.json`（`{ch:[章], q:[[番号, 章の位置, 節, 早慶, 説明, 用語]]}`）で、開いたときだけ読む。先生の PDF（問題・解答）から `python3 tools/nankan-pdf.py <問題.pdf> <解答.pdf>` で作り直す（手で直さない。pdftotext が要る）。説明の `(27)` は27番の用語に置きかえて出す。答え方は「自分で答える」だけ（答えを見て、覚えたかを自分で決める）。早・慶の印は問題の横に出すだけで、しぼりこみには使わない。記録は `{mode:'nankan', ok}`、まちがえた問題（番号）は localStorage の `goro-nankan-wrong`（ログイン中は `:ID` つき）。
- 各国史（アプリ `kaku`、トップの 05）：国ごとのまとめプリントを見せるだけ（記録なし）。`public/kakkoku/<id>.pdf` と、ページの画像 `<id>-<ページ>.webp`（PDF を 170dpi で画像にしたもの、幅1406px）を置き、`index.html` の `KAKU` に `{id, n:国名, t:題, pages}` を1行足す。
- 歴史総合（アプリ `reki`、トップの 07）：「一問一答」と「歴史総合プリント（日本史分野）」の2つのボタン。一問一答は私大難関用語と同じ「自分で答える」形で、`index.html` の `selfQuiz` を2つのアプリで使い回している。問題は `public/rekishi/q.json`（`{ch:[回], q:[[通し番号, 回の位置, 節, '', 問い, 答え, 読み, '回-番号']]}`）で、先生の【解答】PDF から `python3 tools/reki-pdf.py <解答.pdf>` で作り直す（手で直さない）。記録は `{mode:'reki', ok}`、まちがえた問題（`回-番号`）は localStorage の `goro-reki-wrong`（ログイン中は `:ID` つき）。プリントは `public/rekishi/print.pdf`（まとめプリント）と `print-ans.pdf`（答え入り）を置き、`REKI.print`・`REKI.ans` がその場所（null なら「準備中」）。
- 国名テストはゴロと別もの：`answers` には id なしの `{mode:'kuni', ok}` を送り、`st_day` と `students` の合計だけに足す。まちがえた国のリストは端末の localStorage（`goro-kuni-wrong`、ログイン中は `:ID` つき）だけに持つ。人物カードはたまらず、代わりに国別カードのガチャ（`G.kuni`、50問正解ごとに1回、`goro-gacha-kuni`）がたまる。カードは絵が届いた国だけを `KUNI_CARDS` に足し、絵を `public/cards/k-<国コード>.webp`（864×1152）と `-s.webp`（96×128）に置く。
