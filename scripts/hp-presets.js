/**
 * HP and creature-type presets, one per supported game system.
 *
 * Where each system keeps hit points and creature type lives in the shared
 * library (scorpious187s-lib), which keeps one catalog of per-system facts for
 * the whole module family. This file adapts that catalog to the preset shape
 * this module works with:
 *
 *   { label, changedPaths, resolver(actor), typeResolver(actor) | null }
 *
 * and adds the Custom preset, whose paths come from this module's settings.
 *
 * Preset keys are what the "hpPreset" world setting stores, so the three that
 * predate the library keep their original spelling.
 */
import { MODULE_ID } from "./presets.js";
import { SYSTEM_PRESETS, getSystemPreset } from "./lib.js";

/** Library system id → the key this module has always stored for it. */
const LEGACY_KEYS = {
  D35E: "dnd35e",           // D&D 3.5e SRD
  pf1: "pf1e",              // Pathfinder 1e
  "black-flag": "blackflag" // Tales of the Valiant / Black Flag
};

const keyFor = systemId => LEGACY_KEYS[systemId] ?? systemId;

function resolveByPaths(actor, currentPath, maxPath) {
  if (!actor || !currentPath || !maxPath) return null;

  const value = Number(foundry.utils.getProperty(actor, currentPath));
  const max = Number(foundry.utils.getProperty(actor, maxPath));

  if (!Number.isFinite(value) || !Number.isFinite(max) || max <= 0) return null;
  return { value, max };
}

/** The GM names the HP and creature-type paths in this module's settings. */
export const CUSTOM_PRESET = {
  label: "Custom",
  changedPaths: [],
  resolver: actor => {
    const current = game.settings.get(MODULE_ID, "customHpCurrentPath")?.trim();
    const max = game.settings.get(MODULE_ID, "customHpMaxPath")?.trim();
    if (!current || !max) return null;
    return resolveByPaths(actor, current, max);
  },
  typeResolver: actor => {
    const path = game.settings.get(MODULE_ID, "customCreatureTypePath")?.trim();
    if (!path) return null;
    return foundry.utils.getProperty(actor, path) ?? null;
  }
};

// Adapted presets, cached per library preset object. The library replaces
// that object when a preset is re-registered, which drops the stale entry.
const adapted = new WeakMap();

function adapt(preset) {
  let out = adapted.get(preset);
  if (!out) {
    out = {
      label: preset.label,
      changedPaths: preset.hp.changedPaths ?? [],
      resolver: preset.hp.resolve,
      // May return a string or an array of trait strings (PF2e/SF2e);
      // creature-types.js handles priority resolution.
      typeResolver: preset.creatureType ?? null
    };
    adapted.set(preset, out);
  }
  return out;
}

/** The preset stored under `key`, or null when there is none. */
export function getHpPreset(key) {
  if (key === "custom") return CUSTOM_PRESET;
  if (!key) return null;
  // getSystemPreset also accepts this module's legacy keys (dnd35e, pf1e,
  // blackflag), and answers unknown ids with its own HP-less agnostic preset.
  const preset = getSystemPreset(key);
  return preset.hp ? adapt(preset) : null;
}

/** Every available preset as { key: label }, by label, with Custom last. */
export function hpPresetChoices() {
  const entries = Object.values(SYSTEM_PRESETS)
    .filter(preset => preset.hp)
    .map(preset => [keyFor(preset.id), preset.label])
    .sort((a, b) => a[1].localeCompare(b[1]));
  return Object.fromEntries([...entries, ["custom", CUSTOM_PRESET.label]]);
}

export function getSelectedPreset() {
  return getHpPreset(game.settings.get(MODULE_ID, "hpPreset")) ?? CUSTOM_PRESET;
}

// Resolves a Foundry system id to a matching HP preset key, or null if none.
export function presetForSystem(systemId) {
  if (!systemId || systemId === "custom") return null;
  const key = keyFor(systemId);
  return getHpPreset(key) ? key : null;
}
