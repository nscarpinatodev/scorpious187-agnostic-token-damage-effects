import { MODULE_ID } from "./presets.js";
import { createPoolDecalGraphic, createTrailDecalGraphic } from "./effects.js";
import { dlog } from "./log.js";

// Decal records.
//
// Live rendering during a session is already handled per-client by the runtime
// effects (each client's move/HP hooks draw their own pools and trails). This
// module's job is to bring those marks back after the canvas has been redrawn.
//
// Every decal is described by a record, which carries a seed so the exact shape
// is reproduced identically everywhere. Records are kept in two places:
//
//  - In memory, on every client, for the session. A canvas redraw (changing
//    the viewed Level, editing the scene, coming back from another scene)
//    destroys the live graphics; these records put the decals back.
//  - On the active scene's flag, written by the GM when "Persist Blood Between
//    Reloads" is on, so decals survive a reload and reach clients that load the
//    scene later. When it is on, the flag is what gets redrawn, so every client
//    converges on the GM's copy.
//
// Records are drawn ONLY on canvasReady — never in reaction to new records
// mid-session, which would double up with the live runtime effect.

const FLAG = "decals";
const MAX_DECALS = 500; // safety cap to bound flag size

// decalId -> PIXI.Graphics currently drawn on the active scene
const DRAWN = new Map();

// sceneId -> records made on this client this session
const SESSION = new Map();

let _idCounter = 0;
function newId() {
  return `${Date.now().toString(36)}-${(_idCounter++).toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
}

export function persistenceEnabled() {
  try { return game.settings.get(MODULE_ID, "persistDecals") === true; }
  catch (_) { return false; }
}

function currentScene() {
  return canvas?.scene ?? null;
}

function getRecords(scene = currentScene()) {
  if (!scene) return [];
  return scene.getFlag(MODULE_ID, FLAG) ?? [];
}

function sessionRecords(scene = currentScene()) {
  if (!scene) return [];
  return SESSION.get(scene.id) ?? [];
}

// The records a redraw works from: the scene flag when persistence is on (the
// GM's copy), this client's own session records when it is off.
function activeRecords(scene = currentScene()) {
  return persistenceEnabled() ? getRecords(scene) : sessionRecords(scene);
}

function isExpired(rec, now) {
  return rec.lifetimeMs != null && (now - rec.bornMs) > rec.lifetimeMs;
}

function undraw(id) {
  const g = DRAWN.get(id);
  if (g && !g.destroyed) {
    if (g.parent) g.parent.removeChild(g);
    g.destroy({ children: true });
  }
  DRAWN.delete(id);
}

// Record new decals for the active scene: in this client's session memory
// always, and (GM only, persistence on) on the scene flag in one batched write.
export async function addDecals(records, { bornMs, lifetimeMs, tokenId } = {}) {
  if (!records?.length) return;

  const scene = currentScene();
  if (!scene) return;

  const now = bornMs ?? Date.now();
  const stamped = records.map(r => ({
    id: newId(),
    bornMs: now,
    lifetimeMs: lifetimeMs ?? null,
    ...(tokenId ? { tokenId } : {}),
    ...r
  }));

  let mine = sessionRecords(scene).concat(stamped);
  if (mine.length > MAX_DECALS) mine = mine.slice(mine.length - MAX_DECALS);
  SESSION.set(scene.id, mine);

  if (!game.user?.isGM) return;
  if (!persistenceEnabled()) return;

  let all = getRecords(scene).concat(stamped);
  if (all.length > MAX_DECALS) all = all.slice(all.length - MAX_DECALS);
  await scene.setFlag(MODULE_ID, FLAG, all);
}

// Forget session records matching `test` on the active scene, and take down
// any of them that a redraw has put on the canvas.
function forgetSession(test) {
  const scene = currentScene();
  if (!scene) return;
  const mine = sessionRecords(scene);
  const gone = mine.filter(test);
  if (!gone.length) return;
  SESSION.set(scene.id, mine.filter(r => !test(r)));
  if (!persistenceEnabled()) for (const r of gone) undraw(r.id);
}

// A token is gone (or its effects were switched off): its session decals go too.
export function forgetTokenDecals(tokenId) {
  if (tokenId) forgetSession(r => r.tokenId === tokenId);
}

// "Clear Scene Blood" reached this client: drop everything it remembers.
export function forgetSceneDecals() {
  forgetSession(() => true);
}

// Drop the pool record for a token when it's revived. Every client forgets its
// own; the GM also removes the persisted one.
export async function removePoolDecalForToken(tokenId) {
  if (!tokenId) return;
  forgetSession(r => r.kind === "pool" && r.tokenId === tokenId);
  if (!game.user?.isGM) return;
  const scene = currentScene();
  if (!scene) return;
  const all = getRecords(scene);
  const next = all.filter(r => !(r.kind === "pool" && r.tokenId === tokenId));
  if (next.length !== all.length) await scene.setFlag(MODULE_ID, FLAG, next);
}

// GM-only: remove all decals on the active scene. Empties the persisted records
// and bumps a clear nonce so every client also wipes its live runtime blood —
// even when persistence is off and the records flag is already empty.
export async function clearSceneDecals() {
  if (!game.user?.isGM) return;
  const scene = currentScene();
  if (!scene) return;
  await scene.update({
    [`flags.${MODULE_ID}.${FLAG}`]: [],
    [`flags.${MODULE_ID}.clearNonce`]: Date.now()
  });
}

// Full (re)draw of all live records. Called on canvasReady — the canvas was
// just rebuilt so previously drawn graphics are already gone.
export function redrawAll() {
  DRAWN.clear();
  if (!canvas?.ready) return;

  const now = Date.now();
  let drawn = 0;
  for (const rec of activeRecords()) {
    if (isExpired(rec, now)) continue;
    const g = rec.kind === "pool" ? createPoolDecalGraphic(rec) : createTrailDecalGraphic(rec);
    if (g) { DRAWN.set(rec.id, g); drawn++; }
  }
  dlog(`persistence | redrawAll drew ${drawn} decal(s)`);
}

// React to flag changes from other clients: remove drawn decals whose records
// were deleted (e.g. clear-all or a revive). Never draws new records — live
// runtime effects already cover newly created decals for connected clients.
export function onRecordsChanged() {
  if (!canvas?.ready) return;
  const liveIds = new Set(activeRecords().map(r => r.id));
  for (const id of [...DRAWN.keys()]) {
    if (!liveIds.has(id)) undraw(id);
  }
}

// Expire finite-lifetime decals without needing a reload; GM prunes the flag.
export function sweepExpired() {
  if (!canvas?.ready) return;
  const now = Date.now();
  const scene = currentScene();
  const recById = new Map(activeRecords(scene).map(r => [r.id, r]));

  for (const id of [...DRAWN.keys()]) {
    const rec = recById.get(id);
    if (!rec || isExpired(rec, now)) undraw(id);
  }

  if (scene && SESSION.has(scene.id)) SESSION.set(scene.id, sessionRecords(scene).filter(r => !isExpired(r, now)));

  const records = getRecords(scene);

  if (game.user?.isGM) {
    const next = records.filter(r => !isExpired(r, now));
    if (next.length !== records.length) currentScene()?.setFlag(MODULE_ID, FLAG, next);
  }
}

let _sweepTimer = null;
export function startSweep() {
  if (_sweepTimer) return;
  _sweepTimer = setInterval(sweepExpired, 30_000);
}
