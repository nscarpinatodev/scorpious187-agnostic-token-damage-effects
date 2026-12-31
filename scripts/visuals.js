import { MODULE_ID } from "./presets.js";
import { dlog } from "./log.js";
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

// Computes the { saturation, red, green, blue } colour factors for the current
// HP state.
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
// Token colour
// ---------------------------------------------------------------------------
// Desaturation and the blood tint are one ColorMatrixFilter on the token's
// mesh, set by each client from the HP it already has. Nothing is saved on the
// token: no document update, so no re-render of sheets or redraw of tokens, no
// permissions needed, and nothing left behind in the world's data.
//
// (Up to v14.3 the colours were stored as a Token Magic FX filter when that
// module was active. Every token on a viewed scene got one, healthy or not,
// and it was written back on each change. saved-filters.js removes those.)
//
// A token with nothing to show carries no filter at all: a filter costs a
// render pass per token per frame, even when it changes no pixel.

const IDENTITY_EPSILON = 0.0005;

function isIdentity(factors) {
  return ["saturation", "red", "green", "blue"].every(key => Math.abs(factors[key] - 1) < IDENTITY_EPSILON);
}

export async function applySaturation(token, state, tintColor = null, applyTint = true) {
  if (!token) return;

  const factors = computeColorFactors(state, tintColor, applyTint);
  if (isIdentity(factors)) {
    clearNativeColor(token);
    return;
  }
  applyNativeColor(token, factors.saturation, factors.red, factors.green, factors.blue);
}

export async function clearVisualFilter(token) {
  if (!token) return;
  clearNativeColor(token);
}

function attachColorFilter(token, f) {
  const mesh = token.mesh;
  if (!mesh || mesh.destroyed) return false;
  if (!mesh.filters) mesh.filters = [f];
  // First in the list, so that anything another module draws on the token (a
  // glow, mirror images) is built from the already desaturated art.
  else if (!mesh.filters.includes(f)) mesh.filters = [f, ...mesh.filters];
  return true;
}

function ensureColorFilter(token) {
  if (!token._atdeColorFilter) {
    const f = makeColorMatrixFilter();
    // Token Magic FX sorts a mesh's filters by these and takes their maximum
    // when it adds one of its own; without numbers there it computes NaN.
    f.rank = 0;
    f.zOrder = 0;
    token._atdeColorFilter = f;
  }
  return attachColorFilter(token, token._atdeColorFilter) ? token._atdeColorFilter : null;
}

// Puts the filter back on the mesh if it has gone missing: a token redraw
// builds a new mesh, and another module may replace the mesh's filter list.
// Cheap enough to call on every token refresh.
export function reattachColorFilter(token) {
  const f = token?._atdeColorFilter;
  if (!f) return;
  const mesh = token.mesh;
  if (!mesh || mesh.destroyed || mesh.filters?.includes(f)) return;
  attachColorFilter(token, f);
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
  if (mesh && !mesh.destroyed && mesh.filters) {
    const rest = mesh.filters.filter(x => x !== f);
    mesh.filters = rest.length ? rest : null;
  }
  token._atdeColorFilter = null;
}
