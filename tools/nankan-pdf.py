#!/usr/bin/env python3
"""私大難関用語（早慶の難関用語）の問題を、先生の PDF（問題・解答）から作る。

使い方：python3 tools/nankan-pdf.py <問題の.pdf> <解答の.pdf> [public/nankan/q.json]
pdftotext（poppler）が要る。標準のライブラリのほかは使わない。

できるもの：{"ch":[章の名前], "q":[[番号, 章の位置, 節の名前, 早慶("早"|"慶"|"早慶"|""), 説明, 用語]]}
説明の中の (27) のような番号は、ほかの問いの答えをさす（画面で用語に置きかえる）。
問題と解答で番号や早慶が食いちがうときは止まる。
"""
import json, re, subprocess, sys, unicodedata

def raw(path):
    t = subprocess.run(['pdftotext', '-raw', path, '-'], capture_output=True, text=True, check=True).stdout
    # 半角カタカナ（ﾏﾚｰ など）だけを全角にする
    return re.sub(r'[\uff61-\uff9f]+', lambda m: unicodedata.normalize('NFKC', m.group(0)), t).splitlines()

CH = re.compile(r'^(序|第\d+章|終)\s')
HEAD = ('難関用語', '番号')

def questions(lines):
    ch, qs, sec, nxt, cur = [], [], '', 1, None
    for i, s in enumerate(lines):
        s = s.strip()
        if not s or s.startswith(HEAD): continue
        if CH.match(s):
            if not ch or ch[-1] != s: ch.append(s)
            sec = ''; cur = None; continue
        m = re.match(r'^(\d+)(?: (早慶|早|慶))?(?: (.*))?$', s)
        if m and int(m.group(1)) == nxt:
            # ページ番号（数字だけの行で、次の行がページの見出し）はとばす
            if not m.group(2) and not m.group(3) and i + 1 < len(lines) and lines[i + 1].startswith('難関用語'):
                continue
            cur = [nxt, len(ch) - 1, sec, m.group(2) or '', m.group(3) or '']; qs.append(cur); nxt += 1; continue
        if re.fullmatch(r'\d+', s): continue  # ページ番号
        m = re.match(r'^(\d+) (\S.*)$', s)
        if m and int(m.group(1)) < 10 and not (cur and cur[4] == ''):
            sec = m.group(2); cur = None; continue  # 節の見出し（「2 古代オリエント文明とその周辺」）
        if cur is None: sys.exit(f'読めない行：{s}')
        cur[4] += s
    return ch, qs

def answers(lines):
    a, nxt = {}, 1
    for s in lines:
        m = re.match(r'^(\d+)(?: (早慶|早|慶))? (.+)$', s.strip())
        if m and int(m.group(1)) == nxt:
            a[nxt] = (m.group(2) or '', m.group(3).strip()); nxt += 1
    return a

if __name__ == '__main__':
    ch, qs = questions(raw(sys.argv[1]))
    ans = answers(raw(sys.argv[2]))
    if len(ans) != len(qs): sys.exit(f'問題{len(qs)}問・解答{len(ans)}問で数が合わない')
    for q in qs:
        t, w = ans[q[0]]
        if t != q[3]: sys.exit(f'{q[0]}：早慶の印が合わない（問題 {q[3]}・解答 {t}）')
        q.append(w)
    out = sys.argv[3] if len(sys.argv) > 3 else 'public/nankan/q.json'
    with open(out, 'w', encoding='utf-8') as f:
        json.dump({'ch': ch, 'q': qs}, f, ensure_ascii=False, separators=(',', ':'))
    print(f'{len(qs)}問・{len(ch)}章 → {out}')
