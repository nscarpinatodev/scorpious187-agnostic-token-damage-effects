// Organic ground decals: drips, smears, impact spatter and death pools.
//
// Every shape is built from a seeded rng, so a persisted decal redraws as the
// identical stain on every client and after a reload. The build* functions
// return plain data (so the caller can cut it off at walls) and the draw*
// functions turn that data into fills. Coordinates are local to the decal;
// marks, smears and spatter are designed at 100 px per grid square and scaled
// by the caller.

import { fillShape } from "./pixi-compat.js";
import { randWith } from "./rng.js";
import { TAU, clamp01, easeOut, tint, mix, desaturate, gauss, blobPath, wobblePts, teardropPath } from "./draw-common.js";

// Per-creature-type death decal looks. Each tweaks the pool's opacity, wet
// highlight, how dark it dries, how fast it spreads and its colour, so undead
// leave dust, constructs leave oil, plants leave sap, and so on.
export const POOL_STYLES = {
  blood: { alpha: 0.86, highlight: 0.20, darken: 0.62, grow: 0.0010, desaturate: 0,    tintFactor: 1,    depth: 1,   scatter: false, sheen: false },
  dust:  { alpha: 0.52, highlight: 0.00, darken: 0.50, grow: 0.0016, desaturate: 0.85, tintFactor: 1,    depth: 0.3, scatter: true,  sheen: false },
  oil:   { alpha: 0.92, highlight: 0.34, darken: 0.20, grow: 0.0007, desaturate: 0,    tintFactor: 0.35, depth: 0.8, scatter: false, sheen: true  },
  sap:   { alpha: 0.84, highlight: 0.30, darken: 0.38, grow: 0.0010, desaturate: 0,    tintFactor: 1,    depth: 0.7, scatter: false, sheen: true  },
  ooze:  { alpha: 0.82, highlight: 0.28, darken: 0.42, grow: 0.0012, desaturate: 0,    tintFactor: 1,    depth: 0.6, scatter: false, sheen: false }
};

function styleColor(color, cfg) {
  let c = color;
  if (cfg.tintFactor !== 1) c = tint(c, cfg.tintFactor);
  if (cfg.desaturate > 0)   c = desaturate(c, cfg.desaturate);
  return c;
}

// Draw a set of path closures as a stain: a darker rim just outside each shape
// (blood dries dark at its edge), then the wet body over it.
function stain(g, color, paths, alpha = 0.9, rim = 0.7) {
  if (!paths.length) return;
  fillShape(g, tint(color, 0.55), 0.6 * alpha, (gg) => { for (const p of paths) p(gg, rim); });
  fillShape(g, color, alpha, (gg) => { for (const p of paths) p(gg, 0); });
}

function glint(g, color, x, y, len, w, alpha, ang = -0.5) {
  if (alpha <= 0) return;
  fillShape(g, mix(color, 0xffffff, 0.4), alpha, (gg) => teardropPath(gg, x, y, ang, len, w));
}

// ---------------------------------------------------------------------------
// Drip: a drop that fell from a height. A round stain with an uneven edge,
// sometimes a second drop run into it, and a crown of fine spatter around it.
// ---------------------------------------------------------------------------

export function drawMark(g, color, rng = Math.random) {
  const r = (min, max) => randWith(rng, min, max);
  const R = r(3.2, 6.8) * (rng() < 0.15 ? 1.45 : 1);
  const paths = [];

  const main = wobblePts(rng, R, 10, 0.2);
  paths.push((gg, e) => blobPath(gg, main, 1 + (e / R)));

  const lobes = Math.floor(r(0, 2.4));
  for (let i = 0; i < lobes; i++) {
    const a = r(0, TAU);
    const d = R * r(0.65, 1.05);
    const rr = R * r(0.35, 0.6);
    const pts = wobblePts(rng, rr, 8, 0.2);
    const ox = Math.cos(a) * d;
    const oy = Math.sin(a) * d;
    paths.push((gg, e) => blobPath(gg, pts, 1 + (e / rr), ox, oy));
  }

  const sats = 2 + Math.floor(r(0, 5));
  for (let i = 0; i < sats; i++) {
    const a = r(0, TAU);
    const d = R * r(1.5, 3.0);
    const rr = Math.max(0.55, R * r(0.07, 0.19));
    const x = Math.cos(a) * d;
    const y = Math.sin(a) * d;
    if (rng() < 0.4) {
      const len = rr * r(3, 5);
      paths.push((gg, e) => teardropPath(gg, x, y, a, len + e, rr + (e * 0.5)));
    } else {
      paths.push((gg, e) => gg.drawCircle(x, y, rr + (e * 0.5)));
    }
  }

  stain(g, color, paths);
  glint(g, color, -R * 0.25, -R * 0.3, R * 0.7, R * 0.16, 0.26);
}

// ---------------------------------------------------------------------------
// Smear: a drop that fell from something moving. Drawn along +x (the caller
// rotates the graphic to the direction of travel): a long stain, blunt where it
// landed and drawn out ahead of itself, with smaller drops thrown on in front.
// ---------------------------------------------------------------------------

export function drawSmear(g, color, rng = Math.random) {
  const r = (min, max) => randWith(rng, min, max);
  const len = r(15, 27);
  const w = r(2.4, 4.6);
  const paths = [];

  paths.push((gg, e) => teardropPath(gg, 0, 0, 0, len + (e * 2), w + e));

  // Smaller drops carried on ahead of the first.
  let x = len * 0.5;
  const follow = 1 + Math.floor(r(0, 2.5));
  for (let i = 0; i < follow; i++) {
    const fw = w * r(0.3, 0.55) * (1 - (i * 0.22));
    const fl = fw * r(2.6, 4.6);
    x += r(1.5, 5) + (fl * 0.5);
    const y = r(-w * 0.5, w * 0.5);
    const ang = r(-0.16, 0.16);
    const cx = x;
    paths.push((gg, e) => teardropPath(gg, cx, y, ang, fl + e, fw + (e * 0.5)));
    x += fl * 0.5;
  }

  const dots = 1 + Math.floor(r(0, 4));
  for (let i = 0; i < dots; i++) {
    const dx = x + r(1, 12);
    const dy = r(-w * 1.6, w * 1.6);
    const rr = r(0.5, 1.3);
    paths.push((gg, e) => gg.drawCircle(dx, dy, rr + (e * 0.5)));
  }

  stain(g, color, paths, 0.88);
  glint(g, color, -len * 0.22, -w * 0.32, len * 0.3, w * 0.16, 0.24, 0);
}

// ---------------------------------------------------------------------------
// Impact spatter: what a blow throws off. Drops fly out in a cone away from
// the attacker (or a random way when there is no telling), landing as stains
// that get smaller and more drawn out the further they travel, each pointing
// the way it was going, with a fine mist beyond them.
// ---------------------------------------------------------------------------

// half: half the token's size in local units; amount: damage as a share of max
// HP (0..1); angle: the direction of the spray; directed: whether that
// direction is known (a tight cone) or a guess (a loose one).
export function buildSplat(rng, { half = 50, amount = 0.3, angle = 0, directed = false } = {}) {
  const r = (min, max) => randWith(rng, min, max);
  const a01 = clamp01(amount);
  const weight = directed ? 0.82 : 0.6;
  const spread = directed ? 0.42 : 0.8;
  const throwFar = 0.6 + (2.6 * a01);
  const farthest = half * (0.7 + throwFar);

  const drops = [];
  const count = Math.round(5 + (a01 * 20));
  for (let i = 0; i < count; i++) {
    const inCone = rng() < weight;
    const a = inCone ? angle + (gauss(rng) * spread) : r(0, TAU);
    const d = half * (0.7 + (Math.pow(rng(), 1.6) * throwFar * (inCone ? 1 : 0.5)));
    const f = d / farthest;
    const w = (1.6 + (a01 * 1.9)) * (1.2 - (0.8 * f)) * r(0.5, 1.3);
    const len = w * 2 * (1 + (f * r(0.6, 2.2) * (inCone ? 1 : 0.5)));
    const tail = rng() < 0.45 ? r(0.7, 1.5) : 0;
    drops.push({ x: Math.cos(a) * d, y: Math.sin(a) * d, a, w: Math.max(0.6, w), len, tail, tr: r(0.28, 0.5) });
  }

  const mist = [];
  const fine = Math.round(8 + (a01 * 44));
  for (let i = 0; i < fine; i++) {
    const inCone = rng() < weight;
    const a = inCone ? angle + (gauss(rng) * spread * 1.25) : r(0, TAU);
    const d = half * (0.8 + (rng() * throwFar * 1.2 * (inCone ? 1 : 0.5)));
    mist.push({ x: Math.cos(a) * d, y: Math.sin(a) * d, r: r(0.4, 1.25) });
  }

  // A heavy blow also leaves a small puddle by the victim's feet.
  let core = null;
  if (a01 > 0.2) {
    const rad = 3.5 + (a01 * 9);
    const d = half * r(0.55, 0.9);
    const a = angle + (gauss(rng) * spread * 0.5);
    core = { x: Math.cos(a) * d, y: Math.sin(a) * d, r: rad, pts: wobblePts(rng, rad, 11, 0.3) };
  }

  return { drops, mist, core };
}

export function drawSplat(g, color, shape) {
  const paths = [];
  for (const d of shape.drops) {
    if (d.hidden) continue;
    paths.push((gg, e) => teardropPath(gg, d.x, d.y, d.a, d.len + (e * 1.4), d.w + (e * 0.7)));
    if (d.tail) {
      const tx = d.x + (Math.cos(d.a) * d.len * (0.5 + d.tail));
      const ty = d.y + (Math.sin(d.a) * d.len * (0.5 + d.tail));
      paths.push((gg, e) => gg.drawCircle(tx, ty, Math.max(0.45, d.w * d.tr) + (e * 0.4)));
    }
  }
  if (shape.core && !shape.core.hidden) {
    const c = shape.core;
    paths.push((gg, e) => blobPath(gg, c.pts, 1 + (e / c.r), c.x, c.y));
  }
  stain(g, color, paths, 0.9, 0.6);

  const mist = shape.mist.filter((m) => !m.hidden);
  if (mist.length) fillShape(g, tint(color, 0.85), 0.8, (gg) => { for (const m of mist) gg.drawCircle(m.x, m.y, m.r); });
}

// ---------------------------------------------------------------------------
// Death pool: a puddle that spreads out from under the body. Its outline is a
// sum of slow waves (so it has no corners), pushed out further in a few broad
// lobes where the floor let it run and in a few narrow runnels, with a spray
// of drops around it from the fall. The caller clamps `arms` to walls.
// ---------------------------------------------------------------------------

const ARMS = 56;

export function buildPool(rng, baseRadius) {
  const r = (min, max) => randWith(rng, min, max);

  const waves = [];
  for (let k = 2; k <= 6; k++) waves.push({ k, a: r(0.04, 0.13) / (k - 1), p: r(0, TAU) });

  const lobes = [];
  const lobeCount = 2 + Math.floor(r(0, 3));
  for (let i = 0; i < lobeCount; i++) lobes.push({ th: r(0, TAU), w: r(0.35, 0.7), a: r(0.15, 0.42) });

  const runnels = [];
  const runnelCount = 1 + Math.floor(r(0, 3));
  for (let i = 0; i < runnelCount; i++) runnels.push({ th: r(0, TAU), w: r(0.15, 0.24), a: r(0.2, 0.5) });

  const bump = (list, th) => {
    let sum = 0;
    for (const b of list) {
      let d = Math.abs(th - b.th) % TAU;
      if (d > Math.PI) d = TAU - d;
      sum += b.a * Math.exp(-((d / b.w) ** 2));
    }
    return sum;
  };

  const arms = [];
  for (let i = 0; i < ARMS; i++) {
    const th = (i / ARMS) * TAU;
    let body = 0.84;
    for (const wv of waves) body += wv.a * Math.sin((wv.k * th) + wv.p);
    body += bump(lobes, th);
    const extra = bump(runnels, th);
    arms.push({
      angle: th,
      cos: Math.cos(th),
      sin: Math.sin(th),
      body: baseRadius * Math.max(0.35, body),
      extra: baseRadius * extra,
      start: r(0, 0.22),
      limit: Infinity
    });
  }

  // Drops thrown clear of the pool when the body fell.
  const sats = [];
  const satCount = 5 + Math.floor(r(0, 8));
  for (let i = 0; i < satCount; i++) {
    const idx = Math.floor(r(0, ARMS));
    const arm = arms[idx];
    const d = (arm.body + arm.extra) * r(1.12, 1.7);
    sats.push({
      x: arm.cos * d,
      y: arm.sin * d,
      r: Math.max(0.8, baseRadius * r(0.018, 0.06)),
      at: r(0, 0.35)
    });
  }

  const glints = [];
  const glintCount = 2 + Math.floor(r(0, 2));
  for (let i = 0; i < glintCount; i++) {
    glints.push({
      x: baseRadius * r(-0.42, 0.12),
      y: baseRadius * r(-0.4, 0.08),
      len: baseRadius * r(0.16, 0.36),
      w: baseRadius * r(0.025, 0.055),
      ang: r(-0.75, -0.25)
    });
  }

  // Specks for the "dust" look, placed relative to baseRadius.
  const specks = [];
  const speckCount = 6 + Math.floor(r(0, 7));
  for (let i = 0; i < speckCount; i++) {
    specks.push({ ang: r(0, TAU), dist: r(0.95, 1.9), rad: r(1.5, 4.5), a: r(0.18, 0.5) });
  }

  return { baseRadius, arms, sats, glints, specks, hx: r(-0.22, 0.08), hy: r(-0.18, 0.04) };
}

// progress runs 0 → 1 as the pool spreads; 1 is the settled pool.
export function drawPool(g, shape, baseColor, cfg, progress = 1) {
  const color = styleColor(baseColor, cfg);
  const dark = tint(color, 0.6);
  const { baseRadius } = shape;
  const p = clamp01(progress);
  const runnel = easeOut((p - 0.3) / 0.7);

  // The body spreads first, each stretch of its edge setting off at its own
  // moment; the runnels creep out of it afterwards.
  const pts = shape.arms.map((arm) => {
    const body = arm.body * easeOut((p - arm.start) / (0.82 - arm.start));
    const rad = Math.max(0, Math.min(arm.limit, body + (arm.extra * runnel)));
    return { x: arm.cos * rad, y: arm.sin * rad };
  });

  fillShape(g, dark, 0.4, (gg) => blobPath(gg, pts, 1.06));
  fillShape(g, color, cfg.alpha, (gg) => blobPath(gg, pts, 1));

  // Deeper in the middle: two smaller copies of the outline, each darker.
  if (cfg.depth > 0) {
    fillShape(g, tint(color, 0.82), 0.28 * cfg.depth, (gg) => blobPath(gg, pts, 0.76));
    fillShape(g, tint(color, 0.7), 0.26 * cfg.depth, (gg) => blobPath(gg, pts, 0.5));
  }

  const sats = shape.sats.filter((s) => !s.hidden && p > s.at);
  if (sats.length) {
    const size = (s) => s.r * clamp01((p - s.at) / 0.08);
    fillShape(g, dark, 0.5, (gg) => { for (const s of sats) gg.drawCircle(s.x, s.y, size(s) + 0.8); });
    fillShape(g, color, cfg.alpha, (gg) => { for (const s of sats) gg.drawCircle(s.x, s.y, size(s)); });
  }

  // Wet highlights, lying the same way as if lit from one side.
  if (cfg.highlight > 0) {
    const e = easeOut(p);
    const lit = mix(color, 0xffffff, 0.38);
    const glints = shape.glints.filter((gl) => !gl.hidden);
    if (glints.length) {
      fillShape(g, lit, cfg.highlight, (gg) => {
        for (const gl of glints) teardropPath(gg, gl.x * e, gl.y * e, gl.ang, gl.len * e, gl.w * e);
      });
    }
  }

  // Oil / sap "sheen": a second, cooler highlight opposite the first.
  if (cfg.sheen) {
    const shx = -shape.hx * baseRadius * 0.5 * p;
    const shy = -shape.hy * baseRadius * 0.4 * p;
    const sheenColor = ((color & 0x0000ff) < 0xcc ? color + 0x000033 : color);
    fillShape(g, tint(sheenColor, 1.4), 0.16, (gg) =>
      gg.drawEllipse(shx, shy, baseRadius * 0.12 * p, baseRadius * 0.08 * p));
  }

  // Dust "scatter": faded specks flung out around the pile.
  if (cfg.scatter) {
    for (const sp of shape.specks) {
      const d = sp.dist * baseRadius * p;
      fillShape(g, dark, sp.a * p, (gg) =>
        gg.drawCircle(Math.cos(sp.ang) * d, Math.sin(sp.ang) * d, sp.rad * (0.5 + (0.5 * p))));
    }
  }
}
