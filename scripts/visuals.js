import { MODULE_ID, TMFX_FILTER_ID, tokenMagicAvailable } from "./presets.js";
import { dlog, dwarn, dtrace, elog, isDebug } from "./log.js";
import { makeColorMatrixFilter } from "./pixi-compat.js";

function hexToNumber(value) {
  if (typeof value !== "string") return 0x8b0000;
  return Number.parseInt(value.replace("#", ""), 16) || 0x8b0000;
}

export function computeState(hpValue, hpMax) {
  const ratioRaw = Math.clamp(hpValue / hpMax, 0, 1);
  const stepped = game.settings.get(MODULE_ID, "useSteppedSaturation");
  const ratio = stepped ? Math.floor(ratioRaw * 10) / 10 : ratioRaw;

  const bleedingThreshold = game.settings.get(MODULE_ID, "bleedingThreshold") / 100;
  const deadOpacity = game.settings.get(MODULE_ID, "deadOpacity");

  return {
    ratioRaw,
    ratio,
    saturation: ratio,
    alpha: hpValue <= 0 ? deadOpacity : 1,
    isDead: hpValue <= 0,
    isBleeding: hpValue > 0 && ratioRaw <= bleedingThreshold
  };
}

export async function applyAlpha(tokenDoc, alpha) {
  const current = Number(tokenDoc.alpha ?? 1);
  if (Math.abs(current - alpha) < 0.001) return;
  const canMod = tokenDoc.canUserModify(game.user, "update");
  dlog(`applyAlpha | token="${tokenDoc.name}" user="${game.user.name}" isGM=${game.user.isGM} canModify=${canMod} currentAlpha=${current} targetAlpha=${alpha}`);
  if (!canMod) return;
  await tokenDoc.update({ alpha }, { animate: false });
}

// Intercept all TMFX entry points once and stack-trace every call. Only wired
// up when debug logging is enabled — no interception overhead in normal play.
let _tmfxPatched = false;
export function patchTmfxLogging() {
  if (_tmfxPatched || !isDebug() || !globalThis.TokenMagic) return;
  _tmfxPatched = true;
  const TM = globalThis.TokenMagic;
  for (const method of ["addUpdateFilters", "addFilters", "deleteFilters", "updateFilters", "removeFilters"]) {
    const orig = TM[method];
    if (typeof orig !== "function") continue;
    TM[method] = async function(...args) {
      const target = args[0];
      const targetName = Array.isArray(target)
        ? target.map(t => t?.name ?? t?.document?.name ?? "(unknown)").join(", ")
        : (target?.name ?? target?.document?.name ?? "(unknown)");
      const user = game?.user?.name ?? "?";
      dtrace(`TMFX.${method}() | user="${user}" target="${targetName}"`);
      return orig.apply(this, args);
    };
  }
  dlog("TMFX methods patched for debug logging");
}

async function tryApply(target, params) {
  try {
    await globalThis.TokenMagic.addUpdateFilters(target, params);
    return true;
  } catch (err) {
    dwarn("tryApply caught error:", err);
    return false;
  }
}

async function tryDelete(target, filterId) {
  try {
    await globalThis.TokenMagic.deleteFilters(target, filterId);
    return true;
  } catch (err) {
    dwarn("tryDelete caught error:", err);
    return false;
  }
}

// Computes the { saturation, red, green, blue } colour factors for the current
// HP state, shared by the TMFX and native-fallback paths.
function computeColorFactors(state, tintColor, applyTint) {
  const satEnabled  = game.settings.get(MODULE_ID, "enableSaturation");
  const tintEnabled = game.settings.get(MODULE_ID, "enableDamageTint");

  let red = 1, green = 1, blue = 1;

  const grayscaleOnDeath = game.settings.get(MODULE_ID, "grayscaleOnDeath");
  const suppressTint = grayscaleOnDeath && state.isDead;

  if (applyTint && tintEnabled && !suppressTint) {
    const damage = 1 - state.ratioRaw;
    const color  = tintColor ?? hexToNumber(game.settings.get(MODULE_ID, "bloodColor"));

    const rRaw = ((color >> 16) & 0xff) / 255;
    const gRaw = ((color >> 8)  & 0xff) / 255;
    const bRaw = ( color        & 0xff) / 255;
    const maxC = Math.max(rRaw, gRaw, bRaw);

    if (maxC > 0) {
      const rN = rRaw / maxC;
      const gN = gRaw / maxC;
      const bN = bRaw / maxC;

      red   = 1 + (rN * 0.8 - (1 - rN) * 0.7) * damage;
      green = 1 + (gN * 0.8 - (1 - gN) * 0.7) * damage;
      blue  = 1 + (bN * 0.8 - (1 - bN) * 0.7) * damage;
    }
  }

  return { saturation: satEnabled ? state.saturation : 1, red, green, blue };
}

// ---------------------------------------------------------------------------
// Token Magic FX write discipline
// ---------------------------------------------------------------------------
// Token Magic keeps every filter on a token in ONE array flag. Its
// addUpdateFilters / addFilters / deleteFilters each read that array as this
// client currently sees it, change it, and write the whole array back. Two
// such calls close together therefore race: the second to be sent was built
// from a copy that does not yet contain the first, and wipes it out when it
// lands. That is how this module used to erase another module's filters (a
// spell effect applied at the same moment an Active Effect or an HP change
// made this module refresh its desaturation filter).
//
// Three rules keep this module from being the one that overwrites:
//  1. Never write when the filter on the token already has the wanted values.
//     Most refreshes (an effect added, the canvas loading, a setting changed)
//     change nothing, and used to rewrite the whole array anyway.
//  2. When a write is needed, send it a moment later, not at once, so that an
//     update another module issued for the same event has reached this client
//     and is part of the array Token Magic then reads. Calls made while one is
//     waiting are folded into it.
//  3. Remove the filter only if it is there: deleteFilters rewrites the array
//     even when it finds nothing to delete.
// main.js adds the last piece: when a token's Token Magic filters change, the
// token is refreshed, so a filter of ours that someone else's write dropped is
// put back.

// How long a needed write waits for other updates to land.
const TMFX_SETTLE_MS = 200;

// token id -> timer of the write waiting to be sent
const tmfxPending = new Map();

// fxPlayerPermission ON  → TMFX broadcasts non-GM calls to the GM via socket
// fxPlayerPermission OFF → TMFX setFlag is rejected for non-GM; GM's filter
//   still replicates to this client, so skipping here is correct.
function canCallTmfx() {
  const fxPlayerPerm = game.settings.get('tokenmagic', 'fxPlayerPermission') ?? false;
  return game.user.isGM || fxPlayerPerm;
}

// This module's entry in a token's Token Magic filter array, or null.
function tmfxEntry(tokenDoc) {
  const filters = tokenDoc?.getFlag?.("tokenmagic", "filters");
  if (!Array.isArray(filters)) return null;
  return filters.find(f => f?.tmFilters?.tmFilterId === TMFX_FILTER_ID && f.tmFilters.tmFilterType === "adjustment") ?? null;
}

// True when the token already carries our filter with these colour factors.
// Only the values this module sets are compared: a filter someone switched off
// in Token Magic's own editor still counts, and is left switched off.
function tmfxUpToDate(tokenDoc, factors) {
  const params = tmfxEntry(tokenDoc)?.tmFilters?.tmParams;
  if (!params) return false;
  return ["saturation", "red", "green", "blue"].every(key => Math.abs(Number(params[key]) - factors[key]) < 0.0005);
}

// A backstop against two modules rewriting each other's filters for ever: the
// same values are written to one token at most a few times in a row.
const TMFX_REPEAT_LIMIT = 3;
const TMFX_REPEAT_WINDOW_MS = 3000;
const tmfxRecent = new Map(); // token id -> { key, count, at }

function tmfxWriteAllowed(tokenId, factors) {
  const key = ["saturation", "red", "green", "blue"].map(k => factors[k].toFixed(4)).join("|");
  const now = Date.now();
  const last = tmfxRecent.get(tokenId);
  if (last && last.key === key && (now - last.at) < TMFX_REPEAT_WINDOW_MS) {
    if (last.count >= TMFX_REPEAT_LIMIT) return false;
    last.count += 1;
    last.at = now;
    return true;
  }
  tmfxRecent.set(tokenId, { key, count: 1, at: now });
  return true;
}

function cancelTmfxWrite(tokenId) {
  const timer = tmfxPending.get(tokenId);
  if (timer) clearTimeout(timer);
  tmfxPending.delete(tokenId);
}

function scheduleTmfxWrite(token, factors) {
  const tokenDoc = token.document;
  const tokenId = tokenDoc.id;
  cancelTmfxWrite(tokenId);

  const timer = setTimeout(async () => {
    tmfxPending.delete(tokenId);
    // The world moved on while this waited: check everything again.
    if (!tokenDoc.parent?.tokens?.has(tokenId)) return; // token deleted
    if (!tokenMagicAvailable() || !canCallTmfx()) return;
    if (tmfxUpToDate(tokenDoc, factors)) return;        // another client already wrote it
    if (!tmfxWriteAllowed(tokenId, factors)) {
      elog("Token Magic desaturation filter keeps being overwritten; not writing it again for now", tokenDoc.name);
      return;
    }

    const params = [{ filterType: "adjustment", filterId: TMFX_FILTER_ID, ...factors }];
    // The placeable may have been redrawn or destroyed since; the document is
    // what Token Magic writes to either way.
    const live = tokenDoc.object && !tokenDoc.object.destroyed ? tokenDoc.object : null;
    const targets = [live, tokenDoc].filter(Boolean);
    let success = false;
    for (const target of targets) {
      success = await tryApply(target, params);
      if (success) break;
    }
    if (!success) elog("Could not apply Token Magic desaturation filter", tokenDoc);
  }, TMFX_SETTLE_MS);

  tmfxPending.set(tokenId, timer);
}

export async function applySaturation(token, state, tintColor = null, applyTint = true) {
  const satEnabled  = game.settings.get(MODULE_ID, "enableSaturation");
  const tintEnabled = game.settings.get(MODULE_ID, "enableDamageTint");

  if (!satEnabled && !tintEnabled) {
    await clearVisualFilter(token);
    return;
  }
  if (!token) return;

  const factors = computeColorFactors(state, tintColor, applyTint);

  // Prefer Token Magic FX when present — its filters replicate to every client.
  // Otherwise fall back to a per-client native ColorMatrixFilter (no perms, no
  // dependency). The two never coexist on a token.
  if (tokenMagicAvailable()) {
    clearNativeColor(token);

    const canCall = canCallTmfx();
    dlog(`applySaturation | TMFX path token="${token?.document?.name}" canCallTMFX=${canCall}`);
    if (!canCall || !token.document) return;

    if (tmfxUpToDate(token.document, factors)) {
      // Nothing to change. Also drops a write still waiting from an earlier
      // call, which this state has overtaken.
      cancelTmfxWrite(token.document.id);
      return;
    }
    scheduleTmfxWrite(token, factors);
  } else {
    dlog(`applySaturation | native fallback token="${token?.document?.name}"`);
    applyNativeColor(token, factors.saturation, factors.red, factors.green, factors.blue);
  }
}

export async function clearVisualFilter(token) {
  if (!token) return;
  clearNativeColor(token);
  if (token.document) cancelTmfxWrite(token.document.id);

  if (!tokenMagicAvailable()) return;
  if (!canCallTmfx()) return;
  // Nothing of ours on the token: leave its filter array untouched.
  if (!tmfxEntry(token.document)) return;

  const targets = [token, token.document].filter(Boolean);
  for (const target of targets) {
    const ok = await tryDelete(target, TMFX_FILTER_ID);
    if (ok) break;
  }
}

// ---------------------------------------------------------------------------
// Native colour fallback (no Token Magic FX)
// ---------------------------------------------------------------------------
// Applies desaturation + blood tint directly to the token mesh via a
// ColorMatrixFilter. Purely client-side (no document writes), so it needs no
// special permissions and renders for every user independently.

function ensureColorFilter(token) {
  const mesh = token.mesh;
  if (!mesh) return null;
  if (!token._atdeColorFilter) token._atdeColorFilter = makeColorMatrixFilter();
  const f = token._atdeColorFilter;
  if (!mesh.filters) mesh.filters = [f];
  else if (!mesh.filters.includes(f)) mesh.filters.push(f);
  return f;
}

function applyNativeColor(token, saturation, red, green, blue) {
  const f = ensureColorFilter(token);
  if (!f) return;

  // Standard luminance-preserving saturation matrix, with each output row then
  // scaled by the per-channel tint factor (channelScale · saturationMatrix).
  const lr = 0.213, lg = 0.715, lb = 0.072;
  const s = saturation;
  const sr = (1 - s) * lr, sg = (1 - s) * lg, sb = (1 - s) * lb;

  f.matrix = [
    red   * (sr + s), red   * sg,       red   * sb,       0, 0,
    green * sr,       green * (sg + s), green * sb,       0, 0,
    blue  * sr,       blue  * sg,       blue  * (sb + s), 0, 0,
    0,                0,                0,                1, 0
  ];
}

export function clearNativeColor(token) {
  const f = token?._atdeColorFilter;
  if (!f) return;
  const mesh = token.mesh;
  if (mesh?.filters) {
    const i = mesh.filters.indexOf(f);
    if (i >= 0) mesh.filters.splice(i, 1);
    if (mesh.filters.length === 0) mesh.filters = null;
  }
  token._atdeColorFilter = null;
}
