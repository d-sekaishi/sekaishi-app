# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

世界史 年号ゴロ道場 — a Japanese world-history date-mnemonic (ゴロ合わせ) quiz app for university entrance exams. The entire app is one static file, `public/index.html` (inline CSS + JS, no dependencies, no build step, no tests). UI text, commit messages and the README are in Japanese; keep new user-facing text and commit messages in Japanese.

## Commands

- Preview locally: open `public/index.html` in a browser, or `npx wrangler dev` (serves `./public` as Workers static assets).
- Deploy: `npx wrangler deploy` (Cloudflare Workers, config in `wrangler.jsonc`, published on workers.dev). The Cloudflare build command is intentionally empty.

## Architecture of `public/index.html`

- **Several `<style>` blocks** are interleaved with the markup they style (header/controls, card, list, timeline dialog). The top block carries a design brief comment (chalkboard + ring-bound 単語カード, yellow chalk as lead accent, Klee One for headings/questions, Zen Kaku Gothic New for UI) and the CSS custom properties (`--board`, `--chalk`, `--paper`, `--yellow`, …) using `light-dark()`. Follow that brief when changing visuals; touch targets are kept ≥44px.
- **All JS is in one block-scoped `<script>{ … }</script>`.**
- **Data is pipe-delimited template strings**, parsed at startup:
  - `RAW`: one mnemonic per line, `時代|年号|出来事|ゴロ|地域`. Era must be in `ERAS`, region in `REG`. BC years are written `前770`. In the ゴロ, `**…**` marks the part that encodes the digits (rendered as `<b>` by `fmtG`). Each item's key `k` is `年号|出来事`, which is also what's stored in localStorage — renaming an event invalidates saved mistakes for it.
  - `EXTRA`: timeline-only context events with no mnemonic, `世紀番号|地域|年代表記|説明` (negative century = BC, `〃` = "same as above").
- **Region order matters**: CSS classes `.r0–.r8` (tags) and `.b0–.b8` (timeline borders) are indexed by position in `REG`. Adding/reordering regions requires updating those classes. The timeline uses its own column order `TR` and maps `世界` events into ヨーロッパ/南北アメリカ via `tr()`.
- **Quiz state** lives in the single object `st`; modes are keys of `MODE` (`card`, `year`, `event`, `sort`, `same`). Question generators: `makeOpts` (4択 with nearby-year distractors), `makeSort` (年代整序), `makeSame` (one event within ±15 years in another region vs. far ones), `near` (same-period events shown on cards). Flow: `start` → `load` → `render`(`draw`+`settle`) → `answer`/`check`/`judge` → `advance`.
- **Events** are handled by one delegated `document` click listener dispatching on `data-*` attributes and button ids, plus a keydown handler (1–4 to answer, Space/Enter to advance, ← on cards).
- **Wrong answers** persist only in `localStorage['goro-wrong']` (a set of `k` keys) for 復習 mode; nothing is sent to a server.
- **地域別年表** is a `<dialog>` opened from the 年表 button, built once at startup (centuries −9…20 × regions); it pushes a history state so the back button closes it.

## Gotchas

- The item count "314" is hard-coded in several places (README, `<meta name="claude:search">`, the `.sub` subtitle, the ゴロ一覧 summary). Update all of them when adding/removing `RAW` lines.
