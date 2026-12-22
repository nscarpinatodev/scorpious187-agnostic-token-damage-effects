import { MODULE_ID } from "./presets.js";
import { fillShape, textureFromCanvas, makeDisplacementFilter, makeBlurFilter } from "./pixi-compat.js";
import { mulberry32, makeSeed } from "./rng.js";
import { TAU, clamp01, easeOut, tint, mix } from "./draw-common.js";
import * as Blood from "./draw-blood.js";
import * as Derez from "./draw-derez.js";

export const RUNTIME = {
  bleeding: new Map(),
  bloodPools: new Map(),
  bloodTrails: new Map(),
  lastTrailDrop: new Map()
};

// Two visual styles share everything below: "blood" (organic stains) and
// "derez" (digitized fragments, for worlds set on the Grid). A decal's style is
// its `fx`; death pools carry it as their `style` alongside dust, oil and so on.
function styleOf(fx) {
  return fx === "derez" ? Derez : Blood;
}

// ---------------------------------------------------------------------------
// Ground decal layers
// ---------------------------------------------------------------------------

// Ground decals (pools, trails, spatter) live in containers inside the
// PrimaryCanvasGroup, alongside tiles and token art, so scene lighting applies
// and tokens draw on top. The TokenLayer is not an option: it sits in the
// InterfaceCanvasGroup, which renders ABOVE fog, so decals there leak through.
//
// Decals are only shown inside current token vision. Explored-but-unseen areas
// are drawn from the live primary texture, so without a mask players would
// watch blood appear in rooms they can't see. Foundry's VisionMaskFilter (the
// same one it uses for region highlights) cuts the container to the vision
// mask; it switches itself off when there is no active vision (e.g. a GM with
// no token selected), so the GM still sees everything.
//
// Foundry v14 scenes are made of Levels, each with its own floor elevation. A
// decal belongs to the level its token stood on, so there is one container per
// level: it sits at that level's floor (above the level's background and
// ground tiles, below its tokens) and is shown only while that level is. A
// decal with no level (a record saved before v14.3 of this module) goes on the
// level being viewed.
//
// The containers are destroyed when the canvas tears down, so they are
// recreated lazily on first use after each canvas draw.
const _layers = new Map();

export function getDecalLayer(levelId = null) {
  if (!canvas?.primary) return null;

  const level = (levelId ? canvas.scene?.levels?.get?.(levelId) : null) ?? canvas.level ?? null;
  const key = level?.id ?? "";
  const existing = _layers.get(key);
  if (existing && !existing.destroyed && existing.parent === canvas.primary) return existing;

  const Container = foundry.canvas?.primary?.PrimaryCanvasContainer;
  const Group     = foundry.canvas?.groups?.PrimaryCanvasGroup;
  if (!Container || !Group) return canvas.tokens ?? null;

  const c = new Container();
  c.name = `${MODULE_ID}.decals${key ? `.${key}` : ""}`;
  c.eventMode = "none";
  c.interactiveChildren = false;
  const floor = Number(level?.elevation?.base);
  c.elevation = Number.isFinite(floor) ? floor : (Group.BACKGROUND_ELEVATION ?? 0);
  c.sortLayer = Group.SORT_LAYERS.TILES + 50;
  if (level && (level !== canvas.level) && (typeof level.isVisible === "boolean")) c.visible = level.isVisible;

  const VisionMaskFilter = foundry.canvas?.rendering?.filters?.VisionMaskFilter;
  if (VisionMaskFilter && canvas.masks?.vision) {
    c.filters = [VisionMaskFilter.create()];
    c.filterArea = canvas.app.screen;
  }

  canvas.primary.addChild(c);
  _layers.set(key, c);
  return c;
}

function rand(min, max) {
  return min + (Math.random() * (max - min));
}

function hexToNumber(value) {
  if (typeof value !== "string") return 0x8b0000;
  return Number.parseInt(value.replace("#", ""), 16) || 0x8b0000;
}

function getBloodColor() {
  return hexToNumber(game.settings.get(MODULE_ID, "bloodColor"));
}

function getBloodColors(overrideColor = null) {
  const primary = overrideColor ?? getBloodColor();
  return { primary, secondary: tint(primary, 0.72) };
}

// Marks, smears and spatter are drawn for a 100 px grid square and scaled to
// the scene's, so they keep their size relative to tokens on any map.
function unitScale() {
  const size = Number(canvas?.grid?.size ?? canvas?.dimensions?.size ?? 100) || 100;
  return Math.max(0.4, Math.min(4, size / 100));
}

// Run `step(t)` every frame with t going 0 → 1 over `durationMs`. Returning
// false from `step` stops it early.
function animate(durationMs, step) {
  const start = performance.now();
  const fn = () => {
    const t = Math.min(1, (performance.now() - start) / durationMs);
    if (step(t) === false || t >= 1) PIXI.Ticker.shared.remove(fn);
  };
  PIXI.Ticker.shared.add(fn);
}

// ---------------------------------------------------------------------------
// Walls
// ---------------------------------------------------------------------------

// Wall segments ([x0, y0, x1, y1]) that stop movement on the given level and
// are not open doors: what a liquid (or a thrown fragment) cannot pass.
function blockingWalls(levelId = null) {
  const walls = canvas?.walls?.placeables;
  if (!walls?.length) return [];
  const level = levelId ?? canvas.level?.id ?? null;
  const out = [];
  for (const w of walls) {
    const doc = w.document;
    if ((doc.move ?? 0) === 0) continue;
    if (doc.door && w.isOpen) continue;
    if (level && (typeof doc.includedInLevel === "function") && !doc.includedInLevel(level)) continue;
    out.push(w.coords);
  }
  return out;
}

// Only the walls that come within `radius` of a point, so a decal is tested
// against a handful of segments and not the whole map.
function wallsNear(levelId, x, y, radius) {
  return blockingWalls(levelId).filter((c) =>
    (Math.max(c[0], c[2]) >= x - radius) && (Math.min(c[0], c[2]) <= x + radius)
    && (Math.max(c[1], c[3]) >= y - radius) && (Math.min(c[1], c[3]) <= y + radius));
}

// How much of the straight line from (ox, oy) to (tx, ty) is clear of walls:
// 1 when nothing is in the way, less when a wall cuts it.
function clearFraction(walls, ox, oy, tx, ty) {
  let min = 1;
  const a = { x: ox, y: oy };
  const b = { x: tx, y: ty };
  for (const c of walls) {
    const hit = foundry.utils.lineSegmentIntersection(a, b, { x: c[0], y: c[1] }, { x: c[2], y: c[3] });
    if (hit && hit.t0 > 0.001 && hit.t0 <= 1 && hit.t1 >= 0 && hit.t1 <= 1 && hit.t0 < min) min = hit.t0;
  }
  return min;
}

// ---------------------------------------------------------------------------
// Bleeding overlay — teardrop drops falling vertically top-to-bottom
// ---------------------------------------------------------------------------

function spawnDrop(token, colors, halfW, halfH, texSize) {
  const w = texSize * (0.006 + Math.random() * 0.008);
  const h = texSize * (0.022 + Math.random() * 0.028);
  const color = Math.random() < 0.65 ? colors.primary : colors.secondary;

  const g = new PIXI.Graphics();
  fillShape(g, color, 0.8 + Math.random() * 0.2, (gg) => {
    gg.moveTo(0, -h * 0.3);
    gg.bezierCurveTo( w, -h * 0.05,  w,  h * 0.35,  0,  h * 0.6);
    gg.bezierCurveTo(-w,  h * 0.35, -w, -h * 0.05,  0, -h * 0.3);
  });

  const speed   = 0.25 + Math.random() * 0.45;
  const startAlpha = 0.9 + Math.random() * 0.1;
  const travelFrames = (halfH * 2) / speed;

  g._speed     = speed;
  g._halfH     = halfH;
  g._fadeRate  = startAlpha / travelFrames;
  g.x          = rand(-halfW * 0.85, halfW * 0.85);
  g.y          = -halfH;
  g.rotation   = 0;
  g.alpha      = startAlpha;

  return g;
}

function buildNoiseSprite(halfW, halfH) {
  const size = 128;
  const noiseCanvas = document.createElement("canvas");
  noiseCanvas.width = size;
  noiseCanvas.height = size;
  const ctx = noiseCanvas.getContext("2d");
  const img = ctx.createImageData(size, size);
  for (let i = 0; i < img.data.length; i += 4) {
    const v = Math.floor(Math.random() * 255);
    img.data[i]     = v;
    img.data[i + 1] = v;
    img.data[i + 2] = 128;
    img.data[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);

  const sprite = new PIXI.Sprite(textureFromCanvas(noiseCanvas));
  sprite.width  = halfW * 2;
  sprite.height = halfH * 2;
  sprite.x      = -halfW;
  sprite.y      = -halfH;
  return sprite;
}

// The masked container both overlay styles draw into: centred on the token and
// cut to an ellipse matching its footprint.
function overlayContainer(token, fx, colorOverride) {
  const halfW = token.w / 2;
  const halfH = token.h / 2;

  const container = new PIXI.Container();
  container._hvBleeding = true;
  container._hvFx = fx;
  container.x = halfW;
  container.y = halfH;

  const mask = new PIXI.Graphics();
  fillShape(mask, 0xFFFFFF, 1, (g) => g.drawEllipse(0, 0, halfW * 1.05, halfH * 1.05));
  container.addChild(mask);
  container.mask = mask;

  container._hvHalfW         = halfW;
  container._hvHalfH         = halfH;
  container._hvTexSize       = Math.max(token.w, token.h);
  container._hvColorOverride = colorOverride;
  return container;
}

export function ensureBleedingOverlay(token, colorOverride = null, fx = "blood") {
  // If an overlay of this style exists, just update its stored colour so the
  // next spawn picks it up. A change of style rebuilds it.
  const existing = RUNTIME.bleeding.get(token.id);
  if (existing) {
    if (existing._hvFx === fx) {
      existing._hvColorOverride = colorOverride;
      return;
    }
    removeBleedingOverlay(token.id);
  }

  if (fx === "derez") return ensureGlitchOverlay(token, colorOverride);

  const container = overlayContainer(token, fx, colorOverride);
  const halfW   = container._hvHalfW;
  const halfH   = container._hvHalfH;
  const texSize = container._hvTexSize;
  const colors  = getBloodColors(colorOverride);
  const count   = Number(game.settings.get(MODULE_ID, "bleedingDropCount") ?? 12);

  // Noise sprite for displacement filter
  const noiseSprite = buildNoiseSprite(halfW, halfH);
  container.addChild(noiseSprite);
  container._noiseSprite = noiseSprite;

  // Apply liquid filters (displacement + soft blur)
  const filters = [];
  try {
    filters.push(makeDisplacementFilter(noiseSprite, 3));
  } catch (_) {}
  try {
    filters.push(makeBlurFilter(1, 2));
  } catch (_) {}
  if (filters.length) container.filters = filters;

  // Spawn drops and stagger their initial vertical positions
  const drops = [];
  for (let i = 0; i < count; i++) {
    const drop = spawnDrop(token, colors, halfW, halfH, texSize);
    const stagger = Math.random() * halfH * 2;
    const framesElapsed = stagger / drop._speed;
    drop.y     = -halfH + stagger;
    drop.alpha = Math.max(0.05, drop.alpha - drop._fadeRate * framesElapsed);
    container.addChild(drop);
    drops.push(drop);
  }

  container._hvDrops = drops;

  token.addChild(container);
  RUNTIME.bleeding.set(token.id, container);
  animateBleedingOverlay(token.id, token);
}

export function removeBleedingOverlay(tokenId) {
  const overlay = RUNTIME.bleeding.get(tokenId);
  if (!overlay) return;

  if (overlay._hvTicker) PIXI.Ticker.shared.remove(overlay._hvTicker);
  if (overlay.parent) overlay.parent.removeChild(overlay);
  if (!overlay.destroyed) overlay.destroy({ children: true });
  RUNTIME.bleeding.delete(tokenId);
}

function animateBleedingOverlay(tokenId, token) {
  const overlay = RUNTIME.bleeding.get(tokenId);
  if (!overlay) return;

  const halfW   = overlay._hvHalfW;
  const halfH   = overlay._hvHalfH;
  const texSize = overlay._hvTexSize;

  const tickerFn = () => {
    const current = RUNTIME.bleeding.get(tokenId);
    if (!current || current !== overlay || token.destroyed) {
      PIXI.Ticker.shared.remove(tickerFn);
      return;
    }

    // Scroll noise texture to animate the displacement wobble
    if (current._noiseSprite) {
      current._noiseSprite.x += 0.04;
      current._noiseSprite.y += 0.07;
    }

    const colors = getBloodColors(current._hvColorOverride);
    const drops  = current._hvDrops;

    for (let i = drops.length - 1; i >= 0; i--) {
      const d = drops[i];

      // Fall straight down, elongate, fade
      d.y       += d._speed;
      d.scale.y += 0.02;
      d.alpha   -= d._fadeRate;

      if (d.alpha <= 0 || d.y >= halfH) {
        current.removeChild(d);
        d.destroy();
        const fresh = spawnDrop(token, colors, halfW, halfH, texSize);
        current.addChild(fresh);
        drops[i] = fresh;
      }
    }
  };

  overlay._hvTicker = tickerFn;
  PIXI.Ticker.shared.add(tickerFn);
}

// ---------------------------------------------------------------------------
// Corruption overlay — the derez counterpart of the bleeding overlay
// ---------------------------------------------------------------------------

// A damaged program's surface breaks down. Blocks of it drop out around a few
// wound sites: each flashes white, shows for a moment as a dark gap with a lit
// edge (or a block of raw light), then closes up again. Scan lines tear across
// it now and then, and the odd fragment falls away. Redrawn in steps, not every
// frame, so it stutters like a signal and not like a liquid.
function ensureGlitchOverlay(token, colorOverride) {
  const container = overlayContainer(token, "derez", colorOverride);
  const halfW = container._hvHalfW;
  const halfH = container._hvHalfH;
  const cell  = Math.max(3, container._hvTexSize / 14);
  const count = Math.max(2, Number(game.settings.get(MODULE_ID, "bleedingDropCount") ?? 12));

  const gfx = new PIXI.Graphics();
  container.addChild(gfx);

  const wounds = [];
  for (let i = 0; i < 3; i++) {
    const a = Math.random() * TAU;
    const d = Math.sqrt(Math.random()) * 0.7;
    wounds.push({ x: Math.cos(a) * d * halfW, y: Math.sin(a) * d * halfH });
  }

  const snap = (v) => Math.round(v / cell) * cell;
  const spawnCell = (now, stagger = 0) => {
    let x;
    let y;
    if (Math.random() < 0.7) {
      const w = wounds[Math.floor(Math.random() * wounds.length)];
      x = w.x + ((Math.random() + Math.random() - 1) * halfW * 0.4);
      y = w.y + ((Math.random() + Math.random() - 1) * halfH * 0.4);
    } else {
      const a = Math.random() * TAU;
      const d = Math.sqrt(Math.random());
      x = Math.cos(a) * d * halfW;
      y = Math.sin(a) * d * halfH;
    }
    return {
      x: snap(x),
      y: snap(y),
      w: cell * (Math.random() < 0.3 ? 2 : 1),
      h: cell * (Math.random() < 0.2 ? 2 : 1),
      t0: now - stagger,
      life: 500 + (Math.random() * 1200),
      lit: Math.random() < 0.3
    };
  };

  const start = performance.now();
  const cells = [];
  for (let i = 0; i < count; i++) cells.push(spawnCell(start, Math.random() * 900));
  const bars = [];
  const bits = [];
  let nextBar = start + 300 + (Math.random() * 900);
  let last = 0;

  const tickerFn = () => {
    const current = RUNTIME.bleeding.get(token.id);
    if (!current || current !== container || token.destroyed) {
      PIXI.Ticker.shared.remove(tickerFn);
      return;
    }
    const now = performance.now();
    if (now - last < 45) return;
    const dt = last ? now - last : 45;
    last = now;

    const color = current._hvColorOverride ?? getBloodColor();
    const pale = mix(color, 0xffffff, 0.6);

    for (let i = 0; i < cells.length; i++) {
      if (now - cells[i].t0 < cells[i].life) continue;
      cells[i] = spawnCell(now);
      if (Math.random() < 0.35) {
        bits.push({ x: cells[i].x + (cells[i].w / 2), y: cells[i].y, v: cell * (0.02 + (Math.random() * 0.03)), h: cell * (0.18 + (Math.random() * 0.2)), t0: now, life: 500 + (Math.random() * 500) });
      }
    }
    if (now >= nextBar) {
      bars.push({ y: (Math.random() - 0.5) * 2 * halfH, h: cell * (0.25 + (Math.random() * 0.45)), t0: now, life: 90 + (Math.random() * 140) });
      nextBar = now + 250 + (Math.random() * 1300);
    }
    for (let i = bars.length - 1; i >= 0; i--) if (now - bars[i].t0 >= bars[i].life) bars.splice(i, 1);
    for (let i = bits.length - 1; i >= 0; i--) {
      if (now - bits[i].t0 >= bits[i].life) bits.splice(i, 1);
      else bits[i].y += bits[i].v * dt;
    }

    gfx.clear();
    const age = (c) => (now - c.t0) / c.life;
    const fade = (c) => { const a = age(c); return a > 0.75 ? 1 - ((a - 0.75) / 0.25) : 1; };
    const rect = (gg, c, inset = 0) => gg.drawRect(c.x + inset, c.y + inset, c.w - (inset * 2), c.h - (inset * 2));

    const flashing = cells.filter((c) => age(c) < 0.12);
    const gaps = cells.filter((c) => age(c) >= 0.12 && !c.lit);
    const lit = cells.filter((c) => age(c) >= 0.12 && c.lit);
    for (const c of gaps) {
      fillShape(gfx, pale, 0.85 * fade(c), (gg) => rect(gg, c));
      fillShape(gfx, 0x03080d, 0.92 * fade(c), (gg) => rect(gg, c, Math.max(0.75, cell * 0.12)));
    }
    for (const c of lit) fillShape(gfx, color, (0.35 + (Math.random() * 0.3)) * fade(c), (gg) => rect(gg, c));
    if (flashing.length) fillShape(gfx, 0xffffff, 0.9, (gg) => { for (const c of flashing) rect(gg, c); });

    for (const b of bars) {
      const k = 1 - ((now - b.t0) / b.life);
      fillShape(gfx, color, 0.45 * k, (gg) => gg.drawRect(-halfW, b.y - (b.h / 2), halfW * 2, b.h));
      fillShape(gfx, 0xffffff, 0.5 * k, (gg) => gg.drawRect(-halfW, b.y - 0.5, halfW * 2, 1));
    }
    for (const bit of bits) {
      const k = 1 - ((now - bit.t0) / bit.life);
      fillShape(gfx, pale, 0.9 * k, (gg) => gg.drawRect(bit.x - bit.h, bit.y - bit.h, bit.h * 2, bit.h * 2));
    }
  };

  container._hvTicker = tickerFn;
  token.addChild(container);
  RUNTIME.bleeding.set(token.id, container);
  PIXI.Ticker.shared.add(tickerFn);
}

// ---------------------------------------------------------------------------
// Hit flash — brief colour pulse over the token on damage / heal
// ---------------------------------------------------------------------------

export function playHitFlash(token, color, fx = "blood") {
  if (!token || token.destroyed) return;

  const halfW = token.w / 2;
  const halfH = token.h / 2;

  const g = new PIXI.Graphics();
  g._hvHitFlash = true;
  g.x = halfW;
  g.y = halfH;
  token.addChild(g);

  const finish = () => {
    if (g.destroyed) return;
    if (g.parent) g.parent.removeChild(g);
    g.destroy();
  };

  // Derez: the token's signal tears. A dim wash of its colour with slices of it
  // knocked sideways, redrawn in steps so it stutters.
  if (fx === "derez") {
    let last = 0;
    animate(360, (t) => {
      if (g.destroyed || token.destroyed) return false;
      if (t >= 1) { finish(); return false; }
      const now = performance.now();
      if (now - last < 40) return true;
      last = now;
      const k = 1 - t;
      g.clear();
      fillShape(g, color, 0.3 * k, (gg) => gg.drawEllipse(0, 0, halfW * 0.98, halfH * 0.98));
      const slices = 3 + Math.floor(Math.random() * 4);
      for (let i = 0; i < slices; i++) {
        const y = (Math.random() - 0.5) * 1.8 * halfH;
        const h = rand(1.5, Math.max(2.5, halfH * 0.16));
        const chord = halfW * Math.sqrt(Math.max(0, 1 - ((y / halfH) ** 2)));
        const off = (Math.random() - 0.5) * halfW * 0.5 * k;
        fillShape(g, Math.random() < 0.3 ? 0xffffff : color, 0.75 * k, (gg) => gg.drawRect(-chord + off, y - (h / 2), chord * 2, h));
      }
      return true;
    });
    return;
  }

  fillShape(g, color, 1, (gg) => gg.drawEllipse(0, 0, halfW * 0.98, halfH * 0.98));
  g.alpha = 0;
  const peak = 0.5;
  animate(420, (t) => {
    if (g.destroyed || token.destroyed) return false;
    if (t >= 1) { finish(); return false; }
    // Ease up then back down over the lifetime.
    g.alpha = Math.sin(t * Math.PI) * peak;
    return true;
  });
}

// ---------------------------------------------------------------------------
// Shared cleanup
// ---------------------------------------------------------------------------

export function clearRuntimeEffects(tokenId) {
  removeBleedingOverlay(tokenId);
  removeBloodPool(tokenId);
  clearBloodTrails(tokenId);
}

// Wipes all live ground blood (death pools, trails, and damage splatter) for
// the current scene on this client. Leaves the on-token bleeding overlays,
// which reflect current HP and would just reappear. Used by "Clear Scene Blood"
// so freshly-created runtime marks are removed too, not just persisted decals.
export function clearAllRuntimeBlood() {
  for (const id of [...RUNTIME.bloodPools.keys()]) removeBloodPool(id);
  for (const id of [...RUNTIME.bloodTrails.keys()]) clearBloodTrails(id);
}

// Drops every live effect and its timers. Called as the canvas tears down
// (scene change, level change, redraw): the graphics are about to be destroyed
// with it, and anything left in RUNTIME would point at dead objects.
export function clearAllRuntime() {
  for (const id of [...RUNTIME.bleeding.keys()]) removeBleedingOverlay(id);
  clearAllRuntimeBlood();
  RUNTIME.lastTrailDrop.clear();
  _layers.clear();
}

// ---------------------------------------------------------------------------
// Ground marks — drips, smears and spatter
// ---------------------------------------------------------------------------

// How a mark looks as it ages, as a tint: blood dries darker and browner, a
// derezzed fragment's light dies down. `ageMs` is how long ago it was made.
export function decalAgeTint(ageMs, fx) {
  if (fx === "derez") {
    const v = Math.round((1 - (0.45 * clamp01(ageMs / 45_000))) * 255);
    return (v << 16) | (v << 8) | v;
  }
  const t = clamp01(ageMs / 90_000);
  const r = Math.round((1 - (0.32 * t)) * 255);
  const gb = Math.round((1 - (0.46 * t)) * 255);
  return (r << 16) | (gb << 8) | gb;
}

// One timer ages every live mark, once a second, and stops when none are left.
let _agingTimer = null;
function startAging() {
  if (_agingTimer) return;
  _agingTimer = setInterval(() => {
    if (RUNTIME.bloodTrails.size === 0) {
      clearInterval(_agingTimer);
      _agingTimer = null;
      return;
    }
    const now = performance.now();
    for (const set of RUNTIME.bloodTrails.values()) {
      for (const entry of set) {
        if (entry.graphic && !entry.graphic.destroyed) entry.graphic.tint = decalAgeTint(now - entry.born, entry.fx);
      }
    }
  }, 1000);
}

// Hide the parts of a spatter that a wall would have stopped.
function cullSplat(shape, rec) {
  const s = rec.s ?? 1;
  const items = [...(shape.drops ?? []), ...(shape.mist ?? [])];
  if (shape.core) items.push(shape.core);
  let reach = 0;
  for (const it of items) reach = Math.max(reach, Math.hypot(it.x, it.y));
  const walls = wallsNear(rec.level, rec.x, rec.y, (reach * s) + 4);
  if (!walls.length) return;
  for (const it of items) {
    if (clearFraction(walls, rec.x, rec.y, rec.x + (it.x * s), rec.y + (it.y * s)) < 1) it.hidden = true;
  }
}

// Build the graphic for a mark / smear / splat record and add it to its level's
// decal layer. Used for live marks and for redrawing saved ones, so both come
// out identical.
function buildMarkGraphic(rec) {
  const layer = getDecalLayer(rec.level);
  if (!layer) return null;

  const D = styleOf(rec.fx);
  const color = rec.color ?? getBloodColor();
  const rng = mulberry32(rec.seed >>> 0);

  const g = new PIXI.Graphics();
  g.x = rec.x;
  g.y = rec.y;
  g.scale.set(rec.s ?? 1);
  g.alpha = rec.fx === "derez" ? 1 : 0.84;
  g._hvColor = color;

  if (rec.kind === "splat") {
    const shape = D.buildSplat(rng, {
      half: rec.half ?? 50,
      amount: rec.amount ?? 0.3,
      angle: rec.angle ?? 0,
      directed: rec.directed === true
    });
    cullSplat(shape, rec);
    g._hvShape = shape;
    D.drawSplat(g, color, shape, 1);
  } else if (rec.kind === "smear") {
    g.rotation = rec.angle ?? 0;
    D.drawSmear(g, color, rng);
  } else {
    D.drawMark(g, color, rng);
  }

  layer.addChild(g);
  return g;
}

// Draw a new live mark and track it against its token so it fades out at the
// end of the trail lifetime. Returns its graphic, or null if it was not drawn.
function spawnMark(tokenId, rec, lifetime) {
  const g = buildMarkGraphic(rec);
  if (!g) return null;
  g._hvBloodTrail = true;

  const entry = { graphic: g, timeout: null, fadeTicker: null, born: performance.now(), fx: rec.fx };
  if (lifetime != null) entry.timeout = setTimeout(() => fadeOutBloodTrailMark(tokenId, g, 1200), lifetime);

  let set = RUNTIME.bloodTrails.get(tokenId);
  if (!set) {
    set = new Set();
    RUNTIME.bloodTrails.set(tokenId, set);
  }
  set.add(entry);
  startAging();
  return g;
}

function markRecord(kind, x, y, color, fx, tokenDoc, extra = {}) {
  const rec = { kind, x, y, color: color ?? getBloodColor(), seed: makeSeed(), s: unitScale(), ...extra };
  if (fx === "derez") rec.fx = "derez";
  const level = tokenDoc?.level ?? null;
  if (level) rec.level = level;
  return rec;
}

function trailLifetime() {
  const lifetimeSec = Number(game.settings.get(MODULE_ID, "bloodTrailLifetime") ?? 180);
  return lifetimeSec >= 1830 ? null : lifetimeSec * 1000;
}

export function maybeDropBloodTrail(tokenDoc, oldX, oldY, colorOverride = null, fx = "blood") {
  if (!canvas?.ready) return;
  if (!game.settings.get(MODULE_ID, "enableBloodTrails")) return;

  const token = tokenDoc?.object;
  if (!token || token.destroyed) return;

  const centerX = token.center.x;
  const centerY = token.center.y;

  const spacing = Number(game.settings.get(MODULE_ID, "bloodTrailSpacing") ?? 35);
  const last = RUNTIME.lastTrailDrop.get(token.id);

  if (last) {
    const dx = centerX - last.x;
    const dy = centerY - last.y;
    if (Math.hypot(dx, dy) < spacing) return;
  }

  // Shape is seeded (for persistent redraw); positional jitter is not, since
  // the final x/y is stored in the record.
  const rec = markRecord("mark", oldX + (token.w / 2) + rand(-5, 5), oldY + (token.h / 2) + rand(-5, 5), colorOverride, fx, tokenDoc);
  const drawn = spawnMark(token.id, rec, trailLifetime());
  RUNTIME.lastTrailDrop.set(token.id, { x: centerX, y: centerY });
  return drawn ? rec : null;
}

export function clearBloodTrails(tokenId) {
  const set = RUNTIME.bloodTrails.get(tokenId);
  if (set) {
    for (const entry of [...set]) {
      if (entry.timeout) clearTimeout(entry.timeout);
      if (entry.fadeTicker) PIXI.Ticker.shared.remove(entry.fadeTicker);
      if (entry.graphic?.parent) entry.graphic.parent.removeChild(entry.graphic);
      if (entry.graphic && !entry.graphic.destroyed) entry.graphic.destroy({ children: true });
      set.delete(entry);
    }
    RUNTIME.bloodTrails.delete(tokenId);
  }
  RUNTIME.lastTrailDrop.delete(tokenId);
}

function fadeOutBloodTrailMark(tokenId, graphic, duration = 1200) {
  const start      = performance.now();
  const startAlpha = graphic.alpha;

  const tickerFn = () => {
    if (!graphic || graphic.destroyed) {
      PIXI.Ticker.shared.remove(tickerFn);
      return;
    }
    const t = Math.min((performance.now() - start) / duration, 1);
    graphic.alpha = startAlpha * (1 - t);
    if (t >= 1) {
      PIXI.Ticker.shared.remove(tickerFn);
      destroyBloodTrailGraphic(tokenId, graphic);
    }
  };

  const set = RUNTIME.bloodTrails.get(tokenId);
  if (set) {
    for (const entry of set) {
      if (entry.graphic === graphic) { entry.fadeTicker = tickerFn; break; }
    }
  }
  PIXI.Ticker.shared.add(tickerFn);
}

function destroyBloodTrailGraphic(tokenId, graphic) {
  const set = RUNTIME.bloodTrails.get(tokenId);
  if (!set) return;
  for (const entry of set) {
    if (entry.graphic === graphic) {
      if (entry.timeout) clearTimeout(entry.timeout);
      if (entry.fadeTicker) PIXI.Ticker.shared.remove(entry.fadeTicker);
      if (entry.graphic?.parent) entry.graphic.parent.removeChild(entry.graphic);
      if (entry.graphic && !entry.graphic.destroyed) entry.graphic.destroy({ children: true });
      set.delete(entry);
      break;
    }
  }
  if (set.size === 0) RUNTIME.bloodTrails.delete(tokenId);
}

// ---------------------------------------------------------------------------
// Path trails — drips and smears along a full movement path
// ---------------------------------------------------------------------------

// waypoints is an array of TokenMeasuredMovementWaypoint ({x, y} top-left).
// Returns an array of persistence records for the marks it placed.
export function dropPathTrail(tokenDoc, waypoints, colorOverride, fx = "blood") {
  if (!canvas?.ready) return [];

  const token = tokenDoc?.object;
  if (!token || token.destroyed) return [];

  const records = [];

  const halfW    = token.w / 2;
  const halfH    = token.h / 2;
  const gridSize = canvas.grid?.size ?? 100;
  const spacing  = Number(game.settings.get(MODULE_ID, "bloodTrailSpacing") ?? 35);
  const lifetime = trailLifetime();

  // Walk each consecutive pair of waypoints as a segment.
  for (let i = 0; i < waypoints.length - 1; i++) {
    const fromX = waypoints[i].x + halfW;
    const fromY = waypoints[i].y + halfH;
    const toX   = waypoints[i + 1].x + halfW;
    const toY   = waypoints[i + 1].y + halfH;
    const dx    = toX - fromX;
    const dy    = toY - fromY;
    const dist  = Math.hypot(dx, dy);

    if (dist < 1) continue;

    const angle    = Math.atan2(dy, dx);
    // 1 mark per grid square traversed, minimum 1
    const numMarks = Math.max(1, Math.round(dist / gridSize));

    // One mark somewhere in each stretch of the segment: drops fall at an
    // uneven but steady pace, so they neither bunch up nor line up.
    for (let m = 0; m < numMarks; m++) {
      const t  = (m + Math.random()) / numMarks;
      const px = fromX + dx * t + rand(-spacing * 0.2, spacing * 0.2);
      const py = fromY + dy * t + rand(-spacing * 0.2, spacing * 0.2);
      // A moving source leaves drawn-out drops as often as round ones.
      const rec = Math.random() < 0.5
        ? markRecord("smear", px, py, colorOverride, fx, tokenDoc, { angle })
        : markRecord("mark", px, py, colorOverride, fx, tokenDoc);
      if (spawnMark(tokenDoc.id, rec, lifetime)) records.push(rec);
    }
  }

  return records;
}

// ---------------------------------------------------------------------------
// Damage splatter — what a blow throws off a token
// ---------------------------------------------------------------------------

// amountFrac is the damage taken as a fraction of max HP (0..1); it scales how
// much is thrown and how far. `origin` ({x, y}) is where the blow came from, if
// known: the spray goes the other way. Returns the persistence records.
export function dropDamageSplatter(tokenDoc, amountFrac, colorOverride, fx = "blood", origin = null) {
  if (!canvas?.ready) return [];

  const token = tokenDoc?.object;
  if (!token || token.destroyed) return [];

  const cx = token.center.x;
  const cy = token.center.y;
  const unit = unitScale();

  let angle = Math.random() * TAU;
  let directed = false;
  if (origin && Math.hypot(cx - origin.x, cy - origin.y) > 1) {
    angle = Math.atan2(cy - origin.y, cx - origin.x);
    directed = true;
  }

  const rec = markRecord("splat", cx, cy, colorOverride, fx, tokenDoc, {
    angle: Math.round(angle * 1000) / 1000,
    half: Math.round(Math.max(token.w, token.h) / 2 / unit),
    amount: Math.round(clamp01(amountFrac) * 100) / 100,
    ...(directed ? { directed: true } : {})
  });
  const g = spawnMark(tokenDoc.id, rec, trailLifetime());
  if (!g) return [];

  // The marks land a moment after the blow: fragments fly out to where they
  // lie; blood is simply there, with a quick swell as it hits the floor.
  if (fx === "derez") {
    animate(450, (t) => {
      if (g.destroyed) return false;
      g.clear();
      Derez.drawSplat(g, g._hvColor, g._hvShape, t);
      return true;
    });
  } else {
    const full = g.alpha;
    g.alpha = 0;
    animate(170, (t) => {
      if (g.destroyed) return false;
      g.scale.set(unit * (0.62 + (0.38 * easeOut(t, 3))));
      g.alpha = full * Math.min(1, t * 3);
      return true;
    });
  }
  return [rec];
}

// ---------------------------------------------------------------------------
// Death pool
// ---------------------------------------------------------------------------

function poolCfg(style) {
  if (style === "derez") return Derez.PILE_STYLE;
  return Blood.POOL_STYLES[style] ?? Blood.POOL_STYLES.blood;
}

// Keep a pool on its own side of the walls around it.
function clampPoolToWalls(shape, style, cx, cy, levelId) {
  const walls = wallsNear(levelId, cx, cy, shape.baseRadius * 2.6);
  if (!walls.length) return;

  if (style === "derez") {
    for (const c of shape.cubes) {
      const f = clearFraction(walls, cx, cy, cx + c.x, cy + c.y);
      if (f < 1) {
        const k = Math.max(0, f - 0.06);
        c.x *= k;
        c.y *= k;
      }
    }
    for (const t of shape.traces) {
      const cut = t.pts.findIndex((p) => clearFraction(walls, cx, cy, cx + p.x, cy + p.y) < 1);
      if (cut >= 0) t.pts.length = cut;
    }
    return;
  }

  for (const arm of shape.arms) {
    const full = arm.body + arm.extra;
    if (full < 2) continue;
    const f = clearFraction(walls, cx, cy, cx + (arm.cos * full), cy + (arm.sin * full));
    if (f < 1) arm.limit = Math.max(0, (f * full) - 2);
  }
  for (const it of [...shape.sats, ...shape.glints]) {
    if (clearFraction(walls, cx, cy, cx + it.x, cy + it.y) < 1) it.hidden = true;
  }
}

// Build the seeded geometry for a pool onto graphic `g`. The same seed always
// reproduces the identical shape (needed for persistent redraws across
// clients/reloads).
function initPool(g, cx, cy, baseRadius, color, style, seed, levelId) {
  const shape = styleOf(style).buildPool(mulberry32(seed >>> 0), baseRadius);
  clampPoolToWalls(shape, style, cx, cy, levelId);
  g._hvShape = shape;
  g._hvColor = color;
  g._hvStyle = style;
  g._hvStyleCfg = poolCfg(style);
  g.alpha = style === "derez" ? 1 : 0.8;
}

function drawPool(g, progress = 1) {
  g.clear();
  styleOf(g._hvStyle).drawPool(g, g._hvShape, g._hvColor, g._hvStyleCfg, progress);
  g._hvDrawn = progress;
}

function darkenTint(depth, t = 1) {
  const v = Math.round((1.0 - (t * depth)) * 255);
  return (v << 16) | (v << 8) | v;
}

// Creates the live (animated) death pool. Returns a persistence descriptor
// { x, y, baseRadius, seed, color, style } so the caller can store it, or null
// if not drawn.
export function ensureBloodPool(token, colorOverride = null, style = "blood", seed = null) {
  if (!canvas?.ready) return null;
  if (RUNTIME.bloodPools.has(token.id)) return null;

  const level = token.document?.level ?? null;
  const layer = getDecalLayer(level);
  if (!layer) return null;

  // Seed the shape so the persisted redraw matches this live pool exactly.
  if (seed == null) seed = makeSeed();

  const g = new PIXI.Graphics();
  g._hvBloodPool = true;
  g.x = token.center.x;
  g.y = token.center.y;
  g._hvProgress = 0.03;
  g._hvSeed = seed;

  // Resolve to a concrete colour now, so a persisted pool keeps its colour even
  // if the global blood colour is changed later.
  const resolvedColor = colorOverride ?? getBloodColor();
  const baseRadius = Math.max(token.w, token.h) * 0.45;
  initPool(g, g.x, g.y, baseRadius, resolvedColor, style, seed, level);

  drawPool(g, g._hvProgress);
  layer.addChild(g);

  const growTicker = () => {
    const entry = RUNTIME.bloodPools.get(token.id);
    if (!entry?.graphic || entry.graphic.destroyed) {
      PIXI.Ticker.shared.remove(growTicker);
      return;
    }
    const graphic = entry.graphic;
    // `grow` is the spread per frame at 60 fps; scale it by the real frame time
    // so the pool spreads at the same speed on any display.
    const frames = Math.min(4, (PIXI.Ticker.shared.deltaMS || 16.667) / 16.667);
    const growRate = graphic._hvStyleCfg?.grow ?? 0.0010;
    graphic._hvProgress = Math.min(1.0, graphic._hvProgress + (growRate * frames));
    // A slow pool does not need redrawing every frame.
    if ((graphic._hvProgress >= 1.0) || (graphic._hvProgress - graphic._hvDrawn >= 0.003)) {
      drawPool(graphic, graphic._hvProgress);
    }
    if (graphic._hvProgress >= 1.0) {
      PIXI.Ticker.shared.remove(growTicker);
      entry.growTicker = null;
      // Start darkening + optional fade-out once the pool has fully spread
      const lifetimeSec = Number(game.settings.get(MODULE_ID, "bloodPoolLifetime") ?? 180);
      const infinite = lifetimeSec >= 1830;
      const lifetimeMs = lifetimeSec * 1000;
      startBloodPoolDarkening(token.id, infinite ? 120_000 : lifetimeMs);
      if (!infinite) entry.timeout = setTimeout(() => fadeOutBloodPool(token.id, 2000), lifetimeMs);
    }
  };

  PIXI.Ticker.shared.add(growTicker);

  RUNTIME.bloodPools.set(token.id, {
    graphic: g,
    timeout: null,
    fadeTicker: null,
    darkTicker: null,
    growTicker
  });

  const desc = { x: g.x, y: g.y, baseRadius, seed, color: resolvedColor, style };
  if (level) desc.level = level;
  return desc;
}

// Draws a static (fully-spread, fully-darkened) death pool from a persisted
// record. Used on reload / for remote clients.
export function createPoolDecalGraphic(record) {
  if (!canvas?.ready) return null;
  const layer = getDecalLayer(record.level);
  if (!layer) return null;

  const g = new PIXI.Graphics();
  g._hvPersistentDecal = true;
  g.x = record.x;
  g.y = record.y;

  const style = record.style ?? "blood";
  initPool(g, record.x, record.y, record.baseRadius ?? 40, record.color ?? getBloodColor(), style, record.seed ?? 0, record.level);
  drawPool(g, 1);

  // Apply the style's fully-darkened tint, matching an aged live pool.
  g.tint = darkenTint(g._hvStyleCfg?.darken ?? 0.62);

  layer.addChild(g);
  return g;
}

// Draws a static mark, smear or spatter from a persisted record, aged to match
// how long ago it was made.
export function createTrailDecalGraphic(record) {
  if (!canvas?.ready) return null;
  const g = buildMarkGraphic(record);
  if (!g) return null;
  g._hvPersistentDecal = true;
  g.tint = decalAgeTint(Date.now() - (record.bornMs ?? 0), record.fx);
  return g;
}

export function removeBloodPool(tokenId) {
  const entry = RUNTIME.bloodPools.get(tokenId);
  if (!entry) return;

  if (entry.timeout)    clearTimeout(entry.timeout);
  if (entry.fadeTicker) PIXI.Ticker.shared.remove(entry.fadeTicker);
  if (entry.growTicker) PIXI.Ticker.shared.remove(entry.growTicker);
  if (entry.darkTicker) PIXI.Ticker.shared.remove(entry.darkTicker);
  if (entry.graphic?.parent) entry.graphic.parent.removeChild(entry.graphic);
  if (entry.graphic && !entry.graphic.destroyed) entry.graphic.destroy({ children: true });

  RUNTIME.bloodPools.delete(tokenId);
}

function startBloodPoolDarkening(tokenId, duration) {
  const entry = RUNTIME.bloodPools.get(tokenId);
  if (!entry?.graphic) return;

  const graphic = entry.graphic;
  const start   = performance.now();

  const darkTicker = () => {
    const current = RUNTIME.bloodPools.get(tokenId);
    if (!current || !graphic || graphic.destroyed) {
      PIXI.Ticker.shared.remove(darkTicker);
      return;
    }
    const t = Math.min((performance.now() - start) / duration, 1);
    // Tween tint from 0xffffff (full color) down toward the style's darken depth
    graphic.tint = darkenTint(graphic._hvStyleCfg?.darken ?? 0.62, t);
    if (t >= 1) {
      PIXI.Ticker.shared.remove(darkTicker);
      current.darkTicker = null;
    }
  };

  entry.darkTicker = darkTicker;
  PIXI.Ticker.shared.add(darkTicker);
}

function fadeOutBloodPool(tokenId, duration = 1500) {
  const entry = RUNTIME.bloodPools.get(tokenId);
  if (!entry?.graphic) return;

  const graphic    = entry.graphic;
  const start      = performance.now();
  const startAlpha = graphic.alpha;

  const tickerFn = () => {
    const current = RUNTIME.bloodPools.get(tokenId);
    if (!current || !graphic || graphic.destroyed) {
      PIXI.Ticker.shared.remove(tickerFn);
      return;
    }
    const t = Math.min((performance.now() - start) / duration, 1);
    graphic.alpha = startAlpha * (1 - t);
    if (t >= 1) {
      PIXI.Ticker.shared.remove(tickerFn);
      removeBloodPool(tokenId);
    }
  };

  entry.fadeTicker = tickerFn;
  PIXI.Ticker.shared.add(tickerFn);
}
