export const MODULE_ID = "scorpious187-agnostic-token-damage-effects";
export const TMFX_FILTER_ID = "scorpious187-agnostic-token-damage-effects-desat";

function resolveByPaths(actor, currentPath, maxPath) {
  if (!actor || !currentPath || !maxPath) return null;

  const value = Number(foundry.utils.getProperty(actor, currentPath));
  const max = Number(foundry.utils.getProperty(actor, maxPath));

  if (!Number.isFinite(value) || !Number.isFinite(max) || max <= 0) return null;
  return { value, max };
}

export const HP_PRESETS = {
  dnd4e: {
    label: "D&D 4e",
    changedPaths: ["system.attributes.hp.value", "system.attributes.hp.max"],
    resolver: actor => resolveByPaths(actor, "system.attributes.hp.value", "system.attributes.hp.max"),
    typeResolver: actor =>
      foundry.utils.getProperty(actor, "system.details.type.value") ??
      foundry.utils.getProperty(actor, "system.details.type") ?? null
  },
  dnd5e: {
    label: "D&D 5e",
    changedPaths: ["system.attributes.hp.value", "system.attributes.hp.max", "system.attributes.hp.tempmax"],
    // effectiveMax includes temporary changes to the maximum (hp.tempmax), so a
    // creature whose maximum was lowered is not shown as wounded at full HP.
    resolver: actor =>
      resolveByPaths(actor, "system.attributes.hp.value", "system.attributes.hp.effectiveMax") ??
      resolveByPaths(actor, "system.attributes.hp.value", "system.attributes.hp.max"),
    typeResolver: actor => {
      if (actor.type === "vehicle") return "vehicle";
      const type = foundry.utils.getProperty(actor, "system.details.type");
      if (typeof type === "string") return type;
      // A "custom" type keeps its name in type.custom.
      return (type?.value === "custom" ? type.custom : type?.value) || type?.custom || null;
    }
  },
  dnd35e: {
    label: "D&D 3.5e",
    changedPaths: ["system.attributes.hp.value", "system.attributes.hp.max"],
    resolver: actor => resolveByPaths(actor, "system.attributes.hp.value", "system.attributes.hp.max"),
    // The D35E system keeps the creature type (undead, construct, magicalBeast,
    // ...) in attributes.creatureType; details.type holds only the subtypes
    // ("Evil, Extraplanar, Lawful"), or "None".
    typeResolver: actor => {
      const type = foundry.utils.getProperty(actor, "system.attributes.creatureType");
      if (typeof type !== "string" || !type) return null;
      if (type !== "outsider") return type;
      // Outsiders are told apart by alignment subtype: the good ones are
      // celestials, the evil ones fiends, and the rest (genies, mephits,
      // natives) are left on the default colour.
      const subtypes = String(foundry.utils.getProperty(actor, "system.details.type") ?? "").toLowerCase();
      if (/\b(good|angel|archon|eladrin|guardinal)\b/.test(subtypes)) return "celestial";
      if (/\bevil\b/.test(subtypes)) return "fiend";
      return null;
    }
  },
  pf1e: {
    label: "Pathfinder 1e",
    changedPaths: ["system.attributes.hp.value", "system.attributes.hp.max"],
    resolver: actor => resolveByPaths(actor, "system.attributes.hp.value", "system.attributes.hp.max"),
    typeResolver: actor => foundry.utils.getProperty(actor, "system.attributes.creatureType") ?? null
  },
  pf2e: {
    label: "Pathfinder 2e",
    changedPaths: ["system.attributes.hp.value", "system.attributes.hp.max"],
    resolver: actor => resolveByPaths(actor, "system.attributes.hp.value", "system.attributes.hp.max"),
    // Returns an array of trait strings; creature-types.js handles priority resolution
    typeResolver: actor => foundry.utils.getProperty(actor, "system.traits.value") ?? null
  },
  sf2e: {
    label: "Starfinder 2e",
    changedPaths: ["system.attributes.hp.value", "system.attributes.hp.max"],
    resolver: actor => resolveByPaths(actor, "system.attributes.hp.value", "system.attributes.hp.max"),
    typeResolver: actor => foundry.utils.getProperty(actor, "system.traits.value") ?? null
  },
  deltagreen: {
    label: "Delta Green",
    changedPaths: [
      "system.health.hp.value",
      "system.health.hp.max",
      "system.statistics.health.value",
      "system.statistics.health.max"
    ],
    resolver: actor =>
      resolveByPaths(actor, "system.health.hp.value", "system.health.hp.max") ??
      resolveByPaths(actor, "system.statistics.health.value", "system.statistics.health.max"),
    typeResolver: _actor => null  // Delta Green is human-focused; no creature type field
  },
  dcc: {
    label: "Dungeon Crawl Classics",
    changedPaths: ["system.attributes.hp.value", "system.attributes.hp.max", "system.attributes.hp"],
    resolver: actor => {
      const nested = resolveByPaths(actor, "system.attributes.hp.value", "system.attributes.hp.max");
      if (nested) return nested;
      const hp = foundry.utils.getProperty(actor, "system.attributes.hp");
      if (hp && Number.isFinite(Number(hp.value)) && Number.isFinite(Number(hp.max))) {
        return { value: Number(hp.value), max: Number(hp.max) };
      }
      return null;
    },
    typeResolver: _actor => null  // DCC type field location unverified; falls back to global
  },
  shadowdark: {
    label: "Shadowdark",
    changedPaths: ["system.attributes.hp.value", "system.attributes.hp.max", "system.hp.value", "system.hp.max"],
    resolver: actor =>
      resolveByPaths(actor, "system.attributes.hp.value", "system.attributes.hp.max") ??
      resolveByPaths(actor, "system.hp.value", "system.hp.max"),
    typeResolver: _actor => null  // Shadowdark type field location unverified; falls back to global
  },
  blackflag: {
    label: "Tales of the Valiant / Black Flag",
    changedPaths: ["system.attributes.hp.value", "system.attributes.hp.max"],
    resolver: actor => resolveByPaths(actor, "system.attributes.hp.value", "system.attributes.hp.max"),
    typeResolver: actor => foundry.utils.getProperty(actor, "system.details.type.value") ?? null
  },
  fallout: {
    label: "Fallout TTRPG",
    changedPaths: ["system.health.value", "system.health.max"],
    resolver: actor => resolveByPaths(actor, "system.health.value", "system.health.max"),
    typeResolver: actor => {
      // Robots and vehicles are machines, whatever their origin says
      if (actor.type === "robot" || actor.type === "vehicle") return "construct";

      const bodyType = foundry.utils.getProperty(actor, "system.bodyType");
      if (bodyType === "robot") return "construct";

      const origin = foundry.utils.getProperty(actor, "system.origin");
      if (origin && typeof origin === "string") {
        const o = origin.toLowerCase();
        if (o.includes("robot") || o.includes("synth") || o.includes("android")) return "construct";
        if (o.includes("alien"))                                                   return "aberration";
        if (o.includes("ghoul"))                                                   return "undead";
        if (o.includes("mammal") || o.includes("animal") || o.includes("insect")) return "beast";
        if (o.includes("plant"))                                                   return "plant";
        // "Mutated Human", "Human", "Vault Dweller", "Super Mutant" etc. → humanoid
      }
      if (bodyType === "quadruped" || bodyType === "flyingInsect") return "beast";
      return "humanoid";
    }
  },
  outgunned: {
    label: "Outgunned",
    // Outgunned counts damage up: grit.value is the number of Grit boxes
    // filled, out of grit.max. The system derives hp (max - filled) during
    // data preparation, but updates only ever write grit, so watch grit.
    changedPaths: ["system.grit.value", "system.grit.max"],
    resolver: actor => {
      const filled = Number(foundry.utils.getProperty(actor, "system.grit.value"));
      const max = Number(foundry.utils.getProperty(actor, "system.grit.max"));
      if (!Number.isFinite(filled) || !Number.isFinite(max) || max <= 0) return null;
      return { value: Math.min(Math.max(max - filled, 0), max), max };
    },
    typeResolver: actor => {
      // Supporting characters can be animals, or anything named in species
      // (a drone, a robot dog); heroes and enemies are people.
      if (actor.type === "support") {
        const species = String(foundry.utils.getProperty(actor, "system.species") ?? "").toLowerCase();
        if (/\b(robot|android|drone|droid|machine|cyborg|bot)\b/.test(species)) return "construct";
        if (foundry.utils.getProperty(actor, "system.animal") === true) return "beast";
      }
      return ["character", "support", "enemy"].includes(actor.type) ? "humanoid" : null;
    }
  },
  custom: {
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
  }
};

export function getSelectedPreset() {
  const presetKey = game.settings.get(MODULE_ID, "hpPreset");
  return HP_PRESETS[presetKey] ?? HP_PRESETS.custom;
}

// Foundry system ids that differ from the preset key they map to.
const SYSTEM_ALIASES = {
  D35E: "dnd35e",           // D&D 3.5e SRD
  pf1: "pf1e",              // Pathfinder 1e
  "black-flag": "blackflag" // Tales of the Valiant / Black Flag
};

// Resolves a Foundry system id to a matching HP preset key, or null if none.
// Direct id→key matches are used automatically, so systems whose id equals the
// preset key (dnd5e, pf2e, dcc, shadowdark, deltagreen, …) work without listing.
export function presetForSystem(systemId) {
  if (!systemId) return null;
  if (HP_PRESETS[systemId]) return systemId;
  return SYSTEM_ALIASES[systemId] ?? null;
}

export function tokenMagicAvailable() {
  return game.modules.get("tokenmagic")?.active && typeof globalThis.TokenMagic !== "undefined";
}
