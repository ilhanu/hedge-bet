// Renders the raster brand imagery into assets/brand/ from the procedural topiary in hedge-topiary.js.
// Usage: node scripts/brand/render-imagery.cjs [job ...]   (needs Playwright + Chromium; fetches Geist, OFL, from Google Fonts)
const { chromium } = require('playwright'); const fs = require('fs'); const path = require('path');
const OUT = path.join(__dirname, '../../assets/brand');
const GEIST_URL = 'https://fonts.gstatic.com/s/geist/v5/gyByhwUxId8gMEwcGFU.woff2';
const WM = JSON.parse(fs.readFileSync(path.join(__dirname, 'wordmark-path.json')));

const JOBS = {
  'topiary-die': [1600, 1600, `S.dieAt(800, 1420, 640);`],
  'topiary-heart': [800, 800, `S.suit('heart', 400, 740, 640);`],
  'topiary-spade': [800, 800, `S.suit('spade', 400, 740, 640);`],
  'topiary-diamond': [800, 800, `S.suit('diamond', 400, 740, 640);`],
  'topiary-club': [800, 800, `S.suit('club', 400, 740, 640);`],
  'banner-suits-day': [1500, 500, `S.studio('day'); S.row(750, 430, 1);`],
  'banner-suits-night': [1500, 500, `S.studio('night'); S.row(750, 430, 1);`],
  'og-image': [1200, 630, `S.studio('night', 880, 330); S.word(72, 300, 560, '#e8eee5'); S.text('A perp and its hedge, opened as one.', 76, 372, 30, '#9aab9d');
     S.text('Phoenix perp  ·  PREDICT pm-AMM hedge  ·  Solana', 76, 416, 20, '#9aab9d', 500);
     ['heart','spade','diamond','club'].forEach((n,i)=>S.suit(n, 110 + i*86, 548, 74, {shadowAlpha:.5})); S.dieAt(905, 560, 225);`],
  'social-github': [1280, 640, `S.studio('day', 640, 420); S.word(640 - 300, 190, 600, '#142017'); S.text('A perp and its hedge, opened as one.', 640, 250, 28, '#4f5e52', 400, 'center'); S.row(640, 560, 0.82);`],
  'title-1920x1080': [1920, 1080, `S.studio('night', 1380, 560); S.word(140, 470, 900, '#e8eee5'); S.text('A perp and its hedge, opened as one.', 146, 570, 46, '#9aab9d');
     S.text('Phoenix perp  ·  PREDICT pm-AMM hedge  ·  Solana', 146, 636, 28, '#9aab9d', 500);
     S.dieAt(1400, 860, 330); S.suit('heart', 1010, 960, 190); S.suit('spade', 1190, 990, 170); S.suit('diamond', 1640, 990, 170); S.suit('club', 1810, 960, 190);`],
  'icon-1024': [1024, 1024, `S.studio('icon', 512, 470); S.dieAt(520, 846, 372, {shadowAlpha:.55});`]
};
const PAGE = `<canvas id=c></canvas><script>
const S = {};
S.setup = (w, h) => { const c = document.getElementById('c'); c.width = w; c.height = h; S.g = c.getContext('2d'); S.w = w; S.h = h; };
S.dieAt = (X, Ybottom, s, o) => Hedge.die(S.g, X - 0.06 * s, Ybottom - 1.76 * s, s, o);
S.suit = (n, X, Ybottom, size, o) => Hedge.topiary(S.g, n, [X - size / 2, Ybottom - 0.95 * size, size], o);
S.row = (X, Ybottom, k) => { const s = 220 * k, d = 205 * k; S.suit('heart', X - 2 * d - 80 * k, Ybottom - 10 * k, s); S.suit('spade', X - d - 40 * k, Ybottom, s); S.dieAt(X, Ybottom + 20 * k, 150 * k);
  S.suit('diamond', X + d + 40 * k, Ybottom, s); S.suit('club', X + 2 * d + 80 * k, Ybottom - 10 * k, s); };
S.studio = (mode, gx, gy) => { const g = S.g; gx = gx || S.w / 2; gy = gy || S.h * 0.6;
  const base = mode === 'day' ? '#f5f6f0' : '#0d130e', glow = mode === 'day' ? '#ffffff' : mode === 'icon' ? '#1f3213' : '#18241a';
  g.fillStyle = base; g.fillRect(0, 0, S.w, S.h); const r = g.createRadialGradient(gx, gy, 10, gx, gy, Math.max(S.w, S.h) * 0.6);
  r.addColorStop(0, glow); r.addColorStop(1, base); g.fillStyle = r; g.fillRect(0, 0, S.w, S.h); };
S.word = (x, baseline, width, ink) => { const g = S.g, b = WM.b, k = width / (b[2] - b[0]); g.save(); g.translate(x - b[0] * k, baseline); g.scale(k, k); g.fillStyle = ink; g.fill(new Path2D(WM.d)); g.restore(); };
S.text = (t, x, y, size, ink, weight, align) => { const g = S.g; g.font = (weight || 400) + ' ' + size + 'px Geist'; g.fillStyle = ink; g.textAlign = align || 'left'; g.fillText(t, x, y); };
</script>`;
(async () => {
  const geist = Buffer.from(await (await fetch(GEIST_URL)).arrayBuffer()).toString('base64');
  const b = await chromium.launch(); const p = await b.newPage();
  await p.setContent(PAGE); await p.addScriptTag({ path: path.join(__dirname, 'hedge-topiary.js') });
  await p.evaluate(async ([wm, font]) => { window.WM = wm; const f = new FontFace('Geist', 'url(data:font/woff2;base64,' + font + ')', { weight: '100 900' }); await f.load(); document.fonts.add(f); }, [WM, geist]);
  const only = process.argv.slice(2);
  for (const [name, [w, h, code]] of Object.entries(JOBS)) {
    if (only.length && !only.includes(name)) continue;
    const url = await p.evaluate(([w, h, code]) => { S.setup(w, h); new Function('S', code)(S); return document.getElementById('c').toDataURL('image/png'); }, [w, h, code]);
    const dir = name.startsWith('topiary') ? 'illustrations' : name.startsWith('icon') ? 'icons' : 'banners';
    fs.writeFileSync(path.join(OUT, dir, name + '.png'), Buffer.from(url.split(',')[1], 'base64')); console.log(name, w + 'x' + h);
  }
  await b.close();
})();
