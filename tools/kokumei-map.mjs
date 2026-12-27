// 国名テストの地図 public/kokumei/map.json を作る（ふだんは動かさない。境界を直したいときだけ）
//   1. Natural Earth（パブリックドメイン）の ne_50m_admin_0_countries.geojson を手に入れる
//      https://github.com/nvkelso/natural-earth-vector/tree/master/geojson
//   2. node tools/kokumei-map.mjs <その geojson>
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const KUNI = JSON.parse(fs.readFileSync(new URL('../public/kokumei/kuni.json', import.meta.url)));
const codes = new Set(KUNI.map(k => k[0]));
// 国として分けて描かない所を、日本政府の立場・教科書に合わせて本国にまとめる
const JOIN = { SOL: 'SOM', CYN: 'CYP', HKG: 'CHN', MAC: 'CHN', ALD: 'FIN' };
// 遠くの領土などを除いて、出題のときに見せる範囲（経度・緯度）
const FOCUS = { FRA: [-6, 41, 10, 52], NOR: [4, 57, 32, 72], KIR: [169, -3, 176, 4] };
const S = 100, LEFT = -30; // 1度＝100。左端は西経30度（太平洋を真ん中にして、ロシアやフィジーを切らない）

const E = [1e9, 1e9, -1e9, -1e9];
const union = bs => bs.reduce((o, b) => [Math.min(o[0], b[0]), Math.min(o[1], b[1]), Math.max(o[2], b[2]), Math.max(o[3], b[3])], E);
const box = r => union(r.map(([x, y]) => [x, y, x, y]));
const inside = (b, x0, y0, x1, y1) => b[0] >= x0 && b[1] >= y0 && b[2] <= x1 && b[3] <= y1;
// 緯度 lat の線で輪を切る（north なら北側を残す）
const cut = (r, lat, north) => {
  const keep = p => north ? p[1] >= lat : p[1] <= lat, o = [];
  for (let i = 0; i < r.length - 1; i++) {
    const a = r[i], b = r[i + 1];
    if (keep(a)) o.push(a);
    if (keep(a) !== keep(b)) o.push([a[0] + (b[0] - a[0]) * (lat - a[1]) / (b[1] - a[1]), lat]);
  }
  o.push(o[0]);
  return o;
};

const feats = [];
const add = (c, poly) => feats.push({ type: 'Feature', properties: { c }, geometry: { type: 'Polygon', coordinates: poly } });
let moved = 0;
for (const f of JSON.parse(fs.readFileSync(process.argv[2])).features) {
  const a3 = f.properties.ADM0_A3;
  if (a3 === 'ATA') continue;
  const g = f.geometry, own = JOIN[a3] || a3;
  for (const p of g.type === 'Polygon' ? [g.coordinates] : g.coordinates) {
    const b = box(p[0]), sh = (b[0] + b[2]) / 2 < LEFT ? 360 : 0;
    const poly = p.map(r => r.map(([x, y]) => [x + sh, y]));
    let c = codes.has(own) ? own : '_';
    if (a3 === 'RUS') {
      if (inside(b, 145, 43, 149, 45.56)) { c = 'JPN'; moved++; }           // 北方領土
      else if (inside(b, 149, 45.56, 157, 51)) { c = '_'; moved++; }        // 得撫島より北の千島列島（帰属未定）
      else if (inside(b, 32, 44, 37, 46.5)) { c = 'UKR'; moved++; }         // クリミア
      else if (inside(b, 141, 45.5, 145, 55)) {                             // 樺太の北緯50度より南（帰属未定）
        add('RUS', [cut(poly[0], 50, true)]); add('_', [cut(poly[0], 50, false)]); moved++; continue;
      }
    }
    // 元のデータは実効支配の線なので、西サハラ（北緯27度40分より南）をモロッコから分ける
    if (a3 === 'MAR' && b[1] < 27.667) { add('MAR', [cut(poly[0], 27.667, true)]); add('_', [cut(poly[0], 27.667, false)]); moved++; continue; }
    add(c, poly);
  }
}
if (moved !== 17) throw new Error(`境界を直した所の数が想定とちがう: ${moved}`);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kokumei-'));
fs.writeFileSync(dir + '/a.json', JSON.stringify({ type: 'FeatureCollection', features: feats }));
execFileSync('npx', ['-y', 'mapshaper@0.6.102', '-i', dir + '/a.json', 'snap', '-dissolve', 'c',
  // 島ごとに分けてから簡単にする（分けないと、国ごとに1つを残して小さい島が消える）。小さい島は形を残す
  '-explode', '-simplify', 'variable', 'weighted', 'keep-shapes', 'percentage=this.planarArea < 1.5 ? 1 : 0.35',
  '-o', dir + '/b.json', 'format=geojson', 'precision=0.001'], { stdio: ['ignore', 'inherit', 'inherit'] });

const X = x => Math.round((x - LEFT) * S);
const Y = y => Math.round(-Math.log(Math.tan(Math.PI / 4 + Math.min(y, 83.5) * Math.PI / 360)) * 180 / Math.PI * S); // メルカトル図法
const toPx = b => [X(b[0]), Y(b[3]), X(b[2]), Y(b[1])];
const out = {};
const polys = {};
for (const f of JSON.parse(fs.readFileSync(dir + '/b.json')).features) (polys[f.properties.c] ??= []).push(f.geometry.coordinates);
for (const [c, ps] of Object.entries(polys)) {
  let d = '';
  const parts = ps.map(p => {
    for (const r of p) {
      let [px, py] = [X(r[0][0]), Y(r[0][1])];
      const s = [];
      d += `M${px} ${py}l`;
      for (const q of r.slice(1, -1)) {
        const x = X(q[0]), y = Y(q[1]);
        if (x === px && y === py) continue;
        s.push(`${x - px} ${y - py}`); px = x; py = y;
      }
      d += (s.join(' ') || '1 1') + 'z';
    }
    const b = box(p[0]), r = p[0];
    let a = 0;
    for (let i = 1; i < r.length; i++) a += r[i - 1][0] * r[i][1] - r[i][0] * r[i - 1][1];
    return { b, a: Math.abs(a / 2) * Math.cos((b[1] + b[3]) / 2 * Math.PI / 180) };
  });
  if (c === '_') { out[c] = { d }; continue; }
  // 見せる範囲：いちばん大きい島と、その15%以上の大きさの所。小さい島国は近くの島を全部入れる
  const top = parts.reduce((m, p) => p.a > m.a ? p : m), z = FOCUS[c];
  const main = parts.filter(p => z ? inside(p.b, ...z) : p === top || (top.a < 1 ? Math.abs(p.b[0] - top.b[0]) < 15 : p.a >= top.a * .15 && Math.abs(p.b[0] - top.b[0]) < 90));
  if (!main.length) throw new Error('見せる範囲に島がない: ' + c);
  out[c] = { d, b: toPx(union(parts.map(p => p.b))), f: toPx(union(main.map(p => p.b))) };
}
fs.rmSync(dir, { recursive: true });
const none = [...codes].filter(c => !out[c]);
if (none.length) throw new Error('地図にない国: ' + none);
const file = new URL('../public/kokumei/map.json', import.meta.url);
fs.writeFileSync(file, JSON.stringify(out));
console.log(Object.keys(out).length - 1, 'か国', fs.statSync(file).size, 'バイト');
