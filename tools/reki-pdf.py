#!/usr/bin/env python3
"""歴史総合（日本史分野）の一問一答を、先生の【解答】PDF から作る。

使い方：python3 tools/reki-pdf.py <解答の.pdf> [public/rekishi/q.json]
pdftotext（poppler）が要る。標準のライブラリのほかは使わない。

できるもの：{"ch":[回の題], "q":[[通し番号, 回の位置, 節, "", 問い, 答え, 読み, "回-番号"]]}
（私大難関用語と同じ形に、読みと「回-番号」を足したもの）。回ごとに 1〜30 番の問いがそろわないと止まる。
"""
import json, re, subprocess, sys

def raw(path):
    return subprocess.run(['pdftotext', '-raw', path, '-'], capture_output=True, text=True, check=True).stdout.splitlines()

# pdftotext が数字と日本語のあいだに入れる空白（「18 世紀」「8 代将軍」）を取る
fix = lambda s: re.sub(r'(?<=[0-9０-９]) (?=[^\x00-\x7f])|(?<=[^\x00-\x7f]) (?=[0-9])', '', s)
KANA = re.compile(r'^[\u3041-\u309f\u30a0-\u30ffー・＝=（）()\s]+$')

def build(path):
    ch, qs, sec, unit, block, num = [], [], '', -1, None, 0
    def done():
        nonlocal block
        if not block: return
        n, lines = block; block = None
        # 最後の行がかなだけで、その前にまだ答えがあれば、それは読み（カタカナの答えなどは読みの行がない）
        read = ''
        if len(lines) > 1 and KANA.match(lines[-1]):
            t = '\n'.join(lines[:-1])
            if t[t.rfind('。') + 1:].strip(): read = lines.pop().strip()
        t = '\n'.join(lines); k = t.rfind('。')
        q, a = fix(t[:k + 1].replace('\n', '')), fix(t[k + 1:].replace('\n', '').strip())
        if not q or not a: sys.exit(f'{unit+1}-{n}：問いと答えをわけられない')
        qs.append([len(qs) + 1, unit, sec, '', q, a, read, f'{unit+1}-{n}'])
    for s in raw(path):
        s = s.strip()
        if not s or s.startswith(('No. 問題', '歴史総合 日本史分野')): continue
        m = re.match(r'^No\.(\d+) (.+?) 【解答】', s)
        if m:
            if int(m.group(1)) != unit + 1:  # 裏面の見出しは同じ回なのでとばす
                done(); unit = int(m.group(1)) - 1; ch.append(fix(m.group(2))); num = 0; sec = ''
            continue
        if s.startswith('［'): continue
        if s.startswith('■'): done(); sec = fix(re.sub(r'（p\.[^）]*）$', '', s[1:].strip())); continue
        if s == '□□': done(); continue
        end = s.endswith(' □□')
        if end: s = s[:-3]
        m = re.match(r'^(\d+)(?: (.*))?$', s)
        if m and block is None and int(m.group(1)) == num + 1:
            num += 1; block = (num, [m.group(2)] if m.group(2) else [])
        elif block is None: sys.exit(f'読めない行：{s}')
        else: block[1].append(s)
        if end: done()
    done()
    for u in range(len(ch)):
        if [q[7] for q in qs if q[1] == u] != [f'{u+1}-{i}' for i in range(1, 31)]:
            sys.exit(f'No.{u+1}：1〜30 番がそろわない')
    return {'ch': ch, 'q': qs}

if __name__ == '__main__':
    d = build(sys.argv[1])
    out = sys.argv[2] if len(sys.argv) > 2 else 'public/rekishi/q.json'
    with open(out, 'w', encoding='utf-8') as f:
        json.dump(d, f, ensure_ascii=False, separators=(',', ':'))
    print(f'{len(d["q"])}問・{len(d["ch"])}回 → {out}')
