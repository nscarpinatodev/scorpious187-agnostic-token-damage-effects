// Digitized ("derez") ground decals, for worlds set on the Grid.
//
// A program does not bleed. Struck, it sheds lit fragments of itself: small
// glassy cubes in its circuit colour. Killed, it breaks up into a scatter of
// them, and the energy it held runs off into the floor along the grid lines.
// These mirror the organic decals in draw-blood.js one for one (mark, smear,
// spatter, death pool), with the same seeded-rng contract, so the rest of the
// module treats the two styles alike.

import { fillShape } from "./pixi-compat.js";
import { randWith } from "./rng.js";
import { TAU, clamp01, easeOut, mix, gauss, squarePath } from "./draw-common.js";

const WHITE = 0xffffff;
const BLACK = 0x000000;

export const PILE_STYLE = { alpha: 1, darken: 0.5, grow: 0.022 };

// Most fragments are the circuit colour, some paler, a few burnt out to white.
function pickShade(rng) {
  const v = rng();
  return v < 0.62 ? 0 : v < 0.86 ? 1 : 2;
}

// Draw fragments ({x, y, h, rot, shade}) as lit cubes: a soft halo, a pale
// edge, a darker glass body inside it, and a glint on the brighter ones. Done
// as a few batched fills with no strokes.
function drawCubes(g, color, cubes, alpha = 1) {
  if (!cubes.length || alpha <= 0) return;
  fillShape(g, color, 0.06 * alpha, (gg) => { for (const c of cubes) squarePath(gg, c.x, c.y, c.h * 2.2, c.rot); });
  fillShape(g, color, 0.13 * alpha, (gg) => { for (const c of cubes) squarePath(gg, c.x, c.y, c.h * 1.5, c.rot); });
  fillShape(g, mix(color, WHITE, 0.72), 0.95 * alpha, (gg) => { for (const c of cubes) squarePath(gg, c.x, c.y, c.h, c.rot); });

  const bodies = [mix(color, BLACK, 0.38), color, mix(color, WHITE, 0.55)];
  for (let shade = 0; shade < 3; shade++) {
    const group = cubes.filter((c) => c.shade === shade);
    if (!group.length) continue;
    fillShape(g, bodies[shade], 0.95 * alpha, (gg) => { for (const c of group) squarePath(gg, c.x, c.y, c.h * 0.72, c.rot); });
  }

  const bright = cubes.filter((c) => c.shade > 0 && c.h > 1.4);
  if (bright.length) {
    fillShape(g, WHITE, 0.7 * alpha, (gg) => {
      for (const c of bright) {
        const o = c.h * 0.3;
        const ox = (-Math.cos(c.rot) * o) + (Math.sin(c.rot) * o);
        const oy = (-Math.sin(c.rot) * o) - (Math.cos(c.rot) * o);
        squarePath(gg, c.x + ox, c.y + oy, c.h * 0.2, c.rot);
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Mark: a few fragments crumbled off a damaged program where it stood.
// ---------------------------------------------------------------------------

export function drawMark(g, color, rng = Math.random) {
  const r = (min, max) => randWith(rng, min, max);
  const cubes = [];
  const count = 2 + Math.floor(r(0, 4));
  for (let i = 0; i < count; i++) {
    const a = r(0, TAU);
    const d = r(0, 9) * (i === 0 ? 0.3 : 1);
    cubes.push({
      x: Math.cos(a) * d,
      y: Math.sin(a) * d,
      h: i === 0 ? r(2.2, 3.6) : r(1, 2.6),
      rot: r(0, Math.PI / 2),
      shade: pickShade(rng)
    });
  }
  drawCubes(g, color, cubes);
}

// ---------------------------------------------------------------------------
// Smear: fragments shed by a program on the move, strung out along +x (the
// caller rotates the graphic to the direction of travel), biggest first.
// ---------------------------------------------------------------------------

export function drawSmear(g, color, rng = Math.random) {
  const r = (min, max) => randWith(rng, min, max);
  const cubes = [];
  const count = 3 + Math.floor(r(0, 4));
  let x = -r(6, 10);
  for (let i = 0; i < count; i++) {
    const h = Math.max(0.9, r(2, 3.4) * (1 - (i / (count + 1))));
    cubes.push({ x, y: r(-3, 3), h, rot: r(0, Math.PI / 2), shade: pickShade(rng) });
    x += r(4, 9);
  }
  drawCubes(g, color, cubes);
}

// ---------------------------------------------------------------------------
// Spatter: fragments knocked off by a blow, thrown out in a cone away from the
// attacker. `progress` 0 → 1 flies them out from the token to where they land.
// ---------------------------------------------------------------------------

export function buildSplat(rng, { half = 50, amount = 0.3, angle = 0, directed = false } = {}) {
  const r = (min, max) => randWith(rng, min, max);
  const a01 = clamp01(amount);
  const weight = directed ? 0.85 : 0.6;
  const spread = directed ? 0.4 : 0.8;
  const throwFar = 0.6 + (2.4 * a01);

  const drops = [];
  const count = Math.round(4 + (a01 * 20));
  for (let i = 0; i < count; i++) {
    const inCone = rng() < weight;
    const a = inCone ? angle + (gauss(rng) * spread) : r(0, TAU);
    // Most stay close; a few go a long way.
    const d = half * (0.75 + (Math.pow(rng(), 2) * throwFar * (inCone ? 1 : 0.5)));
    const from = half * r(0.1, 0.55);
    drops.push({
      x: Math.cos(a) * d,
      y: Math.sin(a) * d,
      sx: Math.cos(a) * from,
      sy: Math.sin(a) * from,
      h: (1.1 + (a01 * 1.6)) * r(0.6, 1.7),
      rot: r(0, Math.PI / 2),
      spin: r(-5, 5),
      delay: r(0, 0.25),
      shade: pickShade(rng)
    });
  }
  return { drops };
}

export function drawSplat(g, color, shape, progress = 1) {
  const p = clamp01(progress);
  const cubes = [];
  for (const d of shape.drops) {
    if (d.hidden) continue;
    const e = easeOut((p - d.delay) / (1 - d.delay), 3);
    if (e <= 0) continue;
    cubes.push({
      x: d.sx + ((d.x - d.sx) * e),
      y: d.sy + ((d.y - d.sy) * e),
      h: d.h,
      rot: d.rot + (d.spin * (1 - e)),
      shade: d.shade
    });
  }
  drawCubes(g, color, cubes);
  // The strike itself: a brief white burst at the point of impact.
  if (p < 0.35) fillShape(g, WHITE, 0.55 * (1 - (p / 0.35)), (gg) => gg.drawCircle(0, 0, 4 + (p * 30)));
}

// ---------------------------------------------------------------------------
// Death: the program breaks up. Its fragments start inside its outline and are
// thrown out to lie in a scatter, thick in the middle and thin at the edge,
// while what energy it held runs off along the grid. The caller pulls fragments
// and traces back from walls.
// ---------------------------------------------------------------------------

export function buildPool(rng, baseRadius) {
  const r = (min, max) => randWith(rng, min, max);

  const cubes = [];
  const count = Math.max(26, Math.min(140, Math.round(baseRadius * 0.9)));
  for (let i = 0; i < count; i++) {
    const a = r(0, TAU);
    const from = baseRadius * 0.95 * Math.sqrt(rng());
    const out = a + r(-0.5, 0.5);
    const d = baseRadius * (0.12 + (Math.pow(rng(), 1.8) * 2));
    cubes.push({
      sx: Math.cos(a) * from,
      sy: Math.sin(a) * from,
      x: Math.cos(out) * d,
      y: Math.sin(out) * d,
      // Fragments are much the same size whatever broke up: a big program
      // leaves more of them, not bigger ones.
      h: Math.max(1.2, Math.min(5, baseRadius * (0.03 + ((rng() ** 2) * 0.085)))),
      rot: r(0, Math.PI / 2),
      spin: r(-6, 6),
      delay: r(0, 0.3),
      shade: pickShade(rng)
    });
  }

  // Energy running off along the grid: paths of straight runs with square turns.
  const traces = [];
  const traceCount = 5 + Math.floor(r(0, 5));
  const DX = [1, 0, -1, 0];
  const DY = [0, 1, 0, -1];
  for (let i = 0; i < traceCount; i++) {
    const dir = Math.floor(r(0, 4));
    const side = (dir + (rng() < 0.5 ? 1 : 3)) % 4;
    let x = (DX[dir] * baseRadius * r(0.1, 0.4)) + (DX[side] * baseRadius * r(-0.5, 0.5));
    let y = (DY[dir] * baseRadius * r(0.1, 0.4)) + (DY[side] * baseRadius * r(-0.5, 0.5));
    const pts = [{ x, y }];
    const runs = 2 + Math.floor(r(0, 3));
    for (let s = 0; s < runs; s++) {
      const heading = (s % 2) === 0 ? dir : side;
      const len = baseRadius * ((s % 2) === 0 ? r(0.3, 0.85) : r(0.12, 0.4));
      x += DX[heading] * len;
      y += DY[heading] * len;
      pts.push({ x, y });
    }
    traces.push({ pts });
  }

  return { baseRadius, cubes, traces };
}

function traceRects(gg, trace, drawn, width) {
  let left = drawn;
  let tip = trace.pts[0];
  for (let i = 0; (i < trace.pts.length - 1) && (left > 0); i++) {
    const a = trace.pts[i];
    const b = trace.pts[i + 1];
    const len = Math.abs(b.x - a.x) + Math.abs(b.y - a.y);
    if (len <= 0) continue;
    const t = Math.min(1, left / len);
    const ex = a.x + ((b.x - a.x) * t);
    const ey = a.y + ((b.y - a.y) * t);
    gg.drawRect(Math.min(a.x, ex) - (width / 2), Math.min(a.y, ey) - (width / 2),
      Math.abs(ex - a.x) + width, Math.abs(ey - a.y) + width);
    tip = { x: ex, y: ey };
    left -= len;
  }
  return tip;
}

function traceLength(trace) {
  let len = 0;
  for (let i = 0; i < trace.pts.length - 1; i++) {
    len += Math.abs(trace.pts[i + 1].x - trace.pts[i].x) + Math.abs(trace.pts[i + 1].y - trace.pts[i].y);
  }
  return len;
}

// Same signature as the organic drawPool; `cfg` is unused here.
export function drawPool(g, shape, color, _cfg, progress = 1) {
  const p = clamp01(progress);
  const { baseRadius } = shape;
  const settle = easeOut(p, 3);

  // A faint lit patch of floor under the wreckage.
  fillShape(g, color, 0.07 * settle, (gg) => gg.drawCircle(0, 0, baseRadius * 1.05 * settle));
  fillShape(g, color, 0.09 * settle, (gg) => gg.drawCircle(0, 0, baseRadius * 0.6 * settle));

  // Traces draw themselves outward once the fragments are on their way.
  const run = clamp01((p - 0.25) / 0.75);
  const traces = shape.traces.filter((t) => t.pts.length > 1);
  if (run > 0 && traces.length) {
    const width = Math.max(1, Math.min(1.8, baseRadius * 0.018));
    const tips = [];
    fillShape(g, color, 0.13, (gg) => { for (const t of traces) traceRects(gg, t, traceLength(t) * run, width * 3.4); });
    fillShape(g, mix(color, WHITE, 0.45), 0.6, (gg) => {
      for (const t of traces) tips.push(traceRects(gg, t, traceLength(t) * run, width));
    });
    fillShape(g, WHITE, 0.85, (gg) => { for (const tip of tips) squarePath(gg, tip.x, tip.y, width * 1.5, 0); });
  }

  const cubes = [];
  for (const c of shape.cubes) {
    const e = easeOut((p - c.delay) / (1 - c.delay), 3);
    cubes.push({
      x: c.sx + ((c.x - c.sx) * e),
      y: c.sy + ((c.y - c.sy) * e),
      h: c.h,
      rot: c.rot + (c.spin * (1 - e)),
      shade: c.shade
    });
  }
  drawCubes(g, color, cubes);

  // The moment of derezzing: a white burst that opens out and is gone.
  if (p < 0.3) {
    const age = p / 0.3;
    fillShape(g, WHITE, 0.6 * (1 - age), (gg) => gg.drawCircle(0, 0, baseRadius * (0.5 + (age * 1.1))));
  }
}
