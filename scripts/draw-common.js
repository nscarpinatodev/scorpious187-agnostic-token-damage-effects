// Shared drawing helpers for the ground-decal styles (draw-blood.js and
// draw-derez.js). Nothing here touches Foundry: every function works on a
// PIXI.Graphics-like path target and a seeded rng, so the shapes can be drawn
// (and previewed) outside a running game.

export const TAU = Math.PI * 2;

export function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

export function easeOut(t, power = 2.2) {
  return 1 - Math.pow(1 - clamp01(t), power);
}

// Multiply a colour's channels by `factor` (clamped).
export function tint(color, factor = 1) {
  const r = Math.max(0, Math.min(255, Math.round(((color >> 16) & 0xff) * factor)));
  const g = Math.max(0, Math.min(255, Math.round(((color >> 8) & 0xff) * factor)));
  const b = Math.max(0, Math.min(255, Math.round((color & 0xff) * factor)));
  return ((r << 16) | (g << 8) | b) >>> 0;
}

// Linear blend from colour `a` to colour `b`.
export function mix(a, b, t) {
  const k = clamp01(t);
  const ch = (shift) => Math.round(((a >> shift) & 0xff) + ((((b >> shift) & 0xff) - ((a >> shift) & 0xff)) * k));
  return ((ch(16) << 16) | (ch(8) << 8) | ch(0)) >>> 0;
}

export function desaturate(color, amount) {
  const r = (color >> 16) & 0xff;
  const g = (color >> 8) & 0xff;
  const b = color & 0xff;
  const gray = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
  return mix(color, (gray << 16) | (gray << 8) | gray, amount);
}

// Roughly normal value (mean 0, deviation 1) from three uniform draws.
export function gauss(rng) {
  return (rng() + rng() + rng() - 1.5) * 2;
}

// A smooth closed outline through `pts` ({x, y} around a centre): each point is
// a quadratic control point and the segment midpoints are the anchors, so the
// outline has no corners. `k` scales the outline about (ox, oy).
export function blobPath(gg, pts, k = 1, ox = 0, oy = 0) {
  const n = pts.length;
  if (n < 3) return;
  const X = (i) => ox + (pts[i].x * k);
  const Y = (i) => oy + (pts[i].y * k);
  gg.moveTo((X(n - 1) + X(0)) / 2, (Y(n - 1) + Y(0)) / 2);
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    gg.quadraticCurveTo(X(i), Y(i), (X(i) + X(j)) / 2, (Y(i) + Y(j)) / 2);
  }
  gg.closePath();
}

// Points for a small, slightly uneven round drop of the given radius.
export function wobblePts(rng, radius, n = 9, wobble = 0.2) {
  const p1 = rng() * TAU;
  const p2 = rng() * TAU;
  const a1 = wobble * (0.4 + (rng() * 0.6));
  const a2 = wobble * 0.6 * rng();
  const pts = [];
  for (let i = 0; i < n; i++) {
    const th = (i / n) * TAU;
    const m = 1 + (a1 * Math.sin((2 * th) + p1)) + (a2 * Math.sin((3 * th) + p2)) + ((rng() - 0.5) * wobble * 0.5);
    pts.push({ x: Math.cos(th) * radius * m, y: Math.sin(th) * radius * m });
  }
  return pts;
}

// A teardrop centred on (cx, cy) lying along `ang`: a round back end and a
// point at the front. `len` is its full length, `w` its greatest half-width.
export function teardropPath(gg, cx, cy, ang, len, w) {
  const c = Math.cos(ang);
  const s = Math.sin(ang);
  const P = (lx, ly) => [cx + (lx * c) - (ly * s), cy + (lx * s) + (ly * c)];
  const front = len / 2;
  const back = -len / 2;
  // Sides that bow outward all the way to the tip (a stain is a stretched
  // ellipse, not a dart), and a back end that rounds off behind `back`.
  const bulge = Math.min(len * 0.2, w * 1.1);
  const [tx, ty] = P(front, 0);
  const [bx, by] = P(back, 0);
  const [a1x, a1y] = P(front - (len * 0.3), w * 0.95);
  const [a2x, a2y] = P(back - bulge, w * 1.45);
  const [b1x, b1y] = P(back - bulge, -w * 1.45);
  const [b2x, b2y] = P(front - (len * 0.3), -w * 0.95);
  gg.moveTo(tx, ty);
  gg.bezierCurveTo(a1x, a1y, a2x, a2y, bx, by);
  gg.bezierCurveTo(b1x, b1y, b2x, b2y, tx, ty);
  gg.closePath();
}

// A square of half-side `h` centred on (x, y), turned by `rot`.
export function squarePath(gg, x, y, h, rot = 0) {
  const c = Math.cos(rot) * h;
  const k = Math.sin(rot) * h;
  gg.moveTo(x - c + k, y - k - c);
  gg.lineTo(x + c + k, y + k - c);
  gg.lineTo(x + c - k, y + k + c);
  gg.lineTo(x - c - k, y - k + c);
  gg.closePath();
}
