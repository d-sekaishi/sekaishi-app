#!/usr/bin/env python3
"""東大一問一答（東大第3問対策・用語4択）の問題を、Word の【解答・解説】ファイルから作る。

使い方：python3 tools/todai-docx.py <解答・解説の.docx> [public/todai/q.json]

できるもの：{"cats":[{n:系統の番号, t:系統名, y:第3問に出た年度, tip:覚え方のポイント}],
             "q":[[系統, 番号, 問い, [選択肢4つ], 正解の位置(0〜3), 解説, 教科書]]}
Word の中の「答えの一覧」と、表の答えが食いちがうときは止まる。標準のライブラリだけで動く。
"""
import json, re, sys, zipfile

def items(path):
    x = zipfile.ZipFile(path).read('word/document.xml').decode()
    body = re.search(r'<w:body>(.*)</w:body>', x, re.S).group(1)
    txt = lambda s: ''.join(re.findall(r'<w:t[^>]*>([^<]*)</w:t>', s))
    for m in re.finditer(r'<w:tbl>.*?</w:tbl>|<w:p[ >].*?</w:p>', body, re.S):
        s = m.group(0)
        if s.startswith('<w:tbl>'):
            yield 'tbl', [[[txt(p) for p in re.findall(r'<w:p[ >].*?</w:p>', tc, re.S)]
                           for tc in re.findall(r'<w:tc>.*?</w:tc>', tr, re.S)]
                          for tr in re.findall(r'<w:tr[ >].*?</w:tr>', s, re.S)]
        else:
            yield 'p', txt(s)

def build(path):
    cats, qs, key, cur = [], [], {}, None
    for t, v in items(path):
        if t == 'p':
            m = re.match(r'^(\d{1,2})\u3000(.+)$', v)
            if m and len(v) < 20:
                cur = {'n': int(m.group(1)), 't': m.group(2)}; cats.append(cur); continue
            if cur and v.startswith('第3問に出た年度'): cur['y'] = v.split('\u3000', 1)[1]
            if cur and v.startswith('覚え方のポイント'): cur['tip'] = v.split('\u3000', 1)[1]
        elif v[0][1:2] == [['問いと選択肢']] and cur:  # 系統ごとの問題の表
            for r in v[1:]:
                ch = [c.strip(' \u3000') for c in re.split(r'[①②③④]', ' '.join(r[1][1:]))[1:]]
                a = '①②③④'.index(r[2][0].strip())
                if len(ch) != 4 or ch[a] != ''.join(r[2][1:]).strip():
                    sys.exit(f'読めない問題：{cur["n"]}-{r[0][0]}')
                qs.append([cur['n'], int(r[0][0]), r[1][0], ch, a, ''.join(r[3]).strip(), ''.join(r[4]).strip()])
        elif v[0][0] == ['系統'] and '〜' in v[0][1][0]:  # 答えの一覧
            for r in v[1:]:
                n = int(r[0][0].split('\u3000')[0]); key[n] = key.get(n, '') + ''.join(''.join(c) for c in r[1:])
    for n, k in key.items():
        if ''.join('①②③④'[q[4]] for q in qs if q[0] == n) != k:
            sys.exit(f'答えの一覧と表の答えが合わない：系統{n}')
    return {'cats': cats, 'q': qs}

if __name__ == '__main__':
    d = build(sys.argv[1])
    out = sys.argv[2] if len(sys.argv) > 2 else 'public/todai/q.json'
    with open(out, 'w', encoding='utf-8') as f:
        json.dump(d, f, ensure_ascii=False, separators=(',', ':'))
    print(f'{len(d["q"])}問・{len(d["cats"])}系統 → {out}')
