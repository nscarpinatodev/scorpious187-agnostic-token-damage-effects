// Module-wide constants. This file stays free of imports: effects.js reads
// MODULE_ID from it, and tools/preview*.html load effects.js outside Foundry.
// The HP and creature-type presets are in hp-presets.js.

export const MODULE_ID = "scorpious187-agnostic-token-damage-effects";
export const TMFX_FILTER_ID = "scorpious187-agnostic-token-damage-effects-desat";

export function tokenMagicAvailable() {
  return game.modules.get("tokenmagic")?.active && typeof globalThis.TokenMagic !== "undefined";
}
