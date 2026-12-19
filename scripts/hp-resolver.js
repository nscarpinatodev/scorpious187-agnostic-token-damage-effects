import { MODULE_ID } from "./presets.js";
import { getSelectedPreset, CUSTOM_PRESET } from "./hp-presets.js";

// The Custom preset's paths come from settings, so they are not in its
// changedPaths; read them here so a change to them is noticed.
function customPaths() {
  return ["customHpCurrentPath", "customHpMaxPath"]
    .map(key => game.settings.get(MODULE_ID, key)?.trim())
    .filter(Boolean);
}

export function hpRelevantChange(change) {
  const preset = getSelectedPreset();
  const extraPaths = preset === CUSTOM_PRESET ? customPaths() : [];
  const defaultPaths = [
    "system.attributes.hp.value",
    "system.attributes.hp.max",
    "system.hp.value",
    "system.hp.max",
    "system.health.hp.value",
    "system.health.hp.max",
    "system.statistics.health.value",
    "system.statistics.health.max"
  ];

  const allPaths = [...new Set([...(preset.changedPaths ?? []), ...extraPaths, ...defaultPaths])];
  return allPaths.some(path => foundry.utils.hasProperty(change, path));
}

export function getActorHp(actor) {
  if (!actor) return null;
  const preset = getSelectedPreset();
  if (typeof preset.resolver !== "function") return null;
  return preset.resolver(actor);
}
