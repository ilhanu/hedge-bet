// Procedural topiary renderer: boxwood leaves clipped to shapes, lit from the top-left.
(function () {
  function rng(seed) { return function () { seed |= 0; seed = seed + 0x6D2B79F5 | 0; var t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
  var S = 1000; // face/shape space units
  // ---- shapes in a 1000x1000 box ----
  function roundRect(p, x, y, w, h, r) { p.moveTo(x + r, y); p.arcTo(x + w, y, x + w, y + h, r); p.arcTo(x + w, y + h, x, y + h, r); p.arcTo(x, y + h, x, y, r); p.arcTo(x, y, x + w, y, r); p.closePath(); }
  var SHAPES = {
    square: function (p) { roundRect(p, 0, 0, S, S, 150); },
    face: function (p) { roundRect(p, -14, -14, S + 28, S + 28, 150); },
    heart: function (p) { p.moveTo(500, 930); p.bezierCurveTo(330, 790, 60, 610, 60, 360); p.bezierCurveTo(60, 170, 200, 70, 330, 70); p.bezierCurveTo(420, 70, 480, 120, 500, 190); p.bezierCurveTo(520, 120, 580, 70, 670, 70); p.bezierCurveTo(800, 70, 940, 170, 940, 360); p.bezierCurveTo(940, 610, 670, 790, 500, 930); p.closePath(); },
    diamond: function (p) { p.moveTo(500, 50); p.quadraticCurveTo(640, 300, 870, 500); p.quadraticCurveTo(640, 700, 500, 950); p.quadraticCurveTo(360, 700, 130, 500); p.quadraticCurveTo(360, 300, 500, 50); p.closePath(); },
    spade: function (p) { p.moveTo(500, 50); p.bezierCurveTo(400, 200, 70, 380, 70, 590); p.bezierCurveTo(70, 740, 190, 820, 300, 820); p.bezierCurveTo(380, 820, 440, 790, 470, 740); p.bezierCurveTo(460, 830, 420, 900, 340, 950); p.lineTo(660, 950); p.bezierCurveTo(580, 900, 540, 830, 530, 740); p.bezierCurveTo(560, 790, 620, 820, 700, 820); p.bezierCurveTo(810, 820, 930, 740, 930, 590); p.bezierCurveTo(930, 380, 600, 200, 500, 50); p.closePath(); },
    club: function (p) { p.moveTo(700, 500); p.arc(500, 280, 205, 0, Math.PI * 2); p.moveTo(475, 610); p.arc(280, 600, 205, 0, Math.PI * 2); p.moveTo(925, 600); p.arc(720, 600, 205, 0, Math.PI * 2); p.moveTo(640, 540); p.arc(500, 540, 140, 0, Math.PI * 2); p.moveTo(440, 600); p.lineTo(560, 600); p.bezierCurveTo(560, 760, 600, 880, 690, 950); p.lineTo(310, 950); p.bezierCurveTo(400, 880, 440, 760, 440, 600); p.closePath(); }
  };
  var PIPS = { 1: [[.5, .5]], 2: [[.28, .28], [.72, .72]], 3: [[.27, .27], [.5, .5], [.73, .73]], 4: [[.28, .28], [.72, .28], [.28, .72], [.72, .72]], 5: [[.27, .27], [.73, .27], [.5, .5], [.27, .73], [.73, .73]], 6: [[.28, .25], [.72, .25], [.28, .5], [.72, .5], [.28, .75], [.72, .75]] };

  function shapePath(name, pips, pipR) {
    var p = new Path2D(); (SHAPES[name] || SHAPES.square)(p);
    return p;
  }
  // blurred mask -> bulge map (0..1) for volume shading
  function maskMap(path, blur, pips, pipR) {
    var N = 250, c = document.createElement('canvas'); c.width = c.height = N; var g = c.getContext('2d');
    if (blur) g.filter = 'blur(' + blur + 'px)'; g.scale(N / S, N / S); g.fillStyle = '#fff'; g.fill(path);
    g.globalCompositeOperation = 'destination-out'; (pips || []).forEach(function (q) { g.beginPath(); g.arc(q[0], q[1], pipR, 0, 7); g.fill(); });
    var d = g.getImageData(0, 0, N, N).data;
    return function (x, y) { var i = Math.max(0, Math.min(N - 1, Math.round(x * N / S))), j = Math.max(0, Math.min(N - 1, Math.round(y * N / S))); return d[(j * N + i) * 4 + 3] / 255; };
  }
  function leaf(g, x, y, len, wid, ang, fill, edge) {
    g.save(); g.translate(x, y); g.rotate(ang);
    g.beginPath(); g.moveTo(-len / 2, 0); g.quadraticCurveTo(0, -wid, len / 2, 0); g.quadraticCurveTo(0, wid, -len / 2, 0);
    g.fillStyle = fill; g.fill(); g.lineWidth = len * 0.05; g.strokeStyle = edge; g.stroke();
    g.restore();
  }
  // Fill a shape (in shape space; caller sets the transform) with layered leaves.
  function hedge(g, opt) {
    var R = rng(opt.seed || 7), pipR = opt.pipR || 95;
    var path = shapePath(opt.shape || 'square', opt.pips, pipR);
    var pipList = (opt.pips ? PIPS[opt.pips] : []).map(function (c) { return [c[0] * S, c[1] * S]; });
    var bulge = maskMap(path, opt.blur || 18, pipList, pipR), inside = maskMap(path, 0, pipList, pipR * 0.92), lx = -0.62, ly = -0.78, d = 60;
    var light = opt.light === undefined ? 1 : opt.light;
    // dark base: the gaps between leaves and the pip hollows
    g.fillStyle = opt.base || '#0f1c07'; g.fill(path);
    if (opt.pips) { pipList.forEach(function (c) { var rg = g.createRadialGradient(c[0] - 15, c[1] - 20, 5, c[0], c[1], pipR * 1.15); rg.addColorStop(0, '#020501'); rg.addColorStop(1, '#16260b'); g.fillStyle = rg; g.beginPath(); g.arc(c[0], c[1], pipR * 1.1, 0, 7); g.fill(); }); }
    var len = opt.leaf || 32, layers = opt.layers || 5, dens = opt.density || 1;
    var bx = opt.bounds || [-30, -30, S + 30, S + 30];
    for (var L = 0; L < layers; L++) {
      var n = Math.round(2600 * dens * (bx[2] - bx[0]) * (bx[3] - bx[1]) / (S * S));
      for (var k = 0; k < n; k++) {
        var x = bx[0] + R() * (bx[2] - bx[0]), y = bx[1] + R() * (bx[3] - bx[1]);
        if (inside(x, y) < 0.5) continue;
        var b = bulge(x, y), em = bulge(x + lx * d, y + ly * d) - bulge(x - lx * d, y - ly * d);
        var occ = 0; pipList.forEach(function (c) { var q = Math.hypot(x - c[0], y - c[1]) / pipR; if (q < 1.9) occ = Math.max(occ, (1.9 - q) / 0.9); });
        var gx = (x - S / 2) / S, gy = (y - S / 2) / S; // broad top-left light across the form
        var Lt = 5 + 22 * Math.pow(b, 1.4) + 40 * em * light + L * 3.2 - 9 * (gx * 0.6 + gy * 0.8) * light - 16 * occ + (R() - .5) * 11;
        Lt = Lt * (opt.tone || 1);
        var hue = 84 + R() * 18 - (Lt > 45 ? 8 : 0), sat = 42 + R() * 22;
        if (L === layers - 1 && b > 0.6 && R() < 0.045 * light) { Lt += 14; hue = 74; sat = 58; } // fresh growth tips
        Lt = Math.max(6, Math.min(72, Lt));
        var ll = len * (0.75 + R() * 0.55) * (opt.leafScale || 1);
        leaf(g, x, y, ll, ll * 0.36, R() * Math.PI * 2, 'hsl(' + hue.toFixed(0) + ' ' + sat.toFixed(0) + '% ' + Lt.toFixed(1) + '%)', 'rgba(5,14,2,' + (0.35 + 0.25 * R()).toFixed(2) + ')');
      }
    }
    // leaves curling into each pip rim
    pipList.forEach(function (c, i) {
      var R2 = rng((opt.seed || 7) * 31 + i);
      for (var k = 0; k < 46; k++) { var a = R2() * Math.PI * 2, r = pipR * (0.95 + R2() * 0.2); var x = c[0] + Math.cos(a) * r, y = c[1] + Math.sin(a) * r; var Lt = 10 + 9 * R2() + 10 * Math.max(0, -Math.sin(a + 0.6)) * -1 + 8; leaf(g, x, y, len * 0.8, len * 0.3, a + Math.PI / 2 + (R2() - .5) * .8, 'hsl(' + (86 + R2() * 12).toFixed(0) + ' 45% ' + Math.max(7, Lt).toFixed(0) + '%)', 'rgba(2,8,1,.5)'); }
    });
  }
  function shadow(g, cx, cy, rx, ry, alpha) {
    g.save(); g.filter = 'blur(' + Math.round(ry * 0.6) + 'px)'; g.fillStyle = 'rgba(0,0,0,' + alpha + ')'; g.beginPath(); g.ellipse(cx, cy, rx, ry, 0, 0, 7); g.fill(); g.restore();
  }
  // A topiary shape standing upright, front view. box = [x, y, size]
  function topiary(g, name, box, opt) {
    opt = opt || {}; var s = box[2];
    if (opt.shadow !== false) shadow(g, box[0] + s * 0.56, box[1] + s * 0.97, s * 0.36, s * 0.05, opt.shadowAlpha || 0.35);
    g.save(); g.translate(box[0], box[1]); g.scale(s / S, s / S);
    if (opt.depth !== false) { g.save(); g.translate(46, -26); hedge(g, Object.assign({ shape: name, seed: (opt.seed || name.length * 13) + 5, blur: 34, layers: 3 }, opt, { tone: 0.5, light: 0.25 })); g.restore(); }
    hedge(g, Object.assign({ shape: name, seed: opt.seed || name.length * 13, blur: 34 }, opt));
    g.restore();
  }
  // Isometric topiary die. c = [cx, top y], s = edge length in px
  function die(g, cx, cy, s, opt) {
    opt = opt || {};
    var ax = [0.84 * s, 0.36 * s], az = [-0.72 * s, 0.42 * s], ay = [0, -0.98 * s];
    var O = [cx - ax[0] - az[0] - ay[0], cy - ax[1] - az[1] - ay[1] + 0.0]; // place nearest-top corner logic below
    // choose origin so that the top face's back corner sits at (cx, cy)
    O = [cx - ay[0], cy - ay[1]];
    var P = function (x, y, z) { return [O[0] + x * ax[0] + z * az[0] + y * ay[0], O[1] + x * ax[1] + z * az[1] + y * ay[1]]; };
    var c0 = P(0, 0, 0), c1 = P(1, 0, 1);
    if (opt.shadow !== false) shadow(g, (c0[0] + c1[0]) / 2 + s * 0.32, (c0[1] + c1[1]) / 2 + s * 0.08, s * 1.0, s * 0.28, opt.shadowAlpha || 0.45);
    var hex = [P(0, 1, 0), P(1, 1, 0), P(1, 0, 0), P(1, 0, 1), P(0, 0, 1), P(0, 1, 1)];
    var cxm = hex.reduce(function (a, q) { return a + q[0]; }, 0) / 6, cym = hex.reduce(function (a, q) { return a + q[1]; }, 0) / 6;
    hex = hex.map(function (q) { return [cxm + (q[0] - cxm) * 0.94, cym + (q[1] - cym) * 0.94]; });
    g.save(); g.beginPath(); hex.forEach(function (q, i) { i ? g.lineTo(q[0], q[1]) : g.moveTo(q[0], q[1]); }); g.closePath();
    g.fillStyle = '#0f1c07'; g.lineJoin = 'round'; g.lineWidth = s * 0.1; g.strokeStyle = '#0f1c07'; g.fill(); g.restore();
    var face = function (base, u, v, f) {
      g.save(); g.setTransform(u[0] / S * (opt.dpr || 1), u[1] / S * (opt.dpr || 1), v[0] / S * (opt.dpr || 1), v[1] / S * (opt.dpr || 1), base[0] * (opt.dpr || 1), base[1] * (opt.dpr || 1));
      hedge(g, Object.assign({ shape: 'face', blur: 22 }, f)); g.restore();
    };
    var top = P(0, 1, 0), right = P(1, 1, 0), left = P(0, 1, 1);
    face(left, ax, [-ay[0], -ay[1]], { pips: opt.left || 3, seed: 11, tone: 1.0, leafScale: 1.0 });
    face(right, az, [-ay[0], -ay[1]], { pips: opt.right || 5, seed: 23, tone: 0.72, light: 0.55, leafScale: 1.1 });
    face(top, ax, az, { pips: opt.top || 1, seed: 37, tone: 1.22, leafScale: 0.95 });
  }
  window.Hedge = { hedge: hedge, topiary: topiary, die: die, shadow: shadow, rng: rng };
})();
