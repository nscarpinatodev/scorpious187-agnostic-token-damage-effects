import { dlog, elog } from "./log.js";

// Up to v14.4.0 this module kept its desaturation as a Token Magic FX filter
// saved in each token's flags. It wrote one to every token on every scene a GM
// opened, healthy or not, and never took it off again. The filter id changed
// twice when the module was renamed, and filters saved under the older ids were
// neither updated nor removed afterwards: a token wounded under an old id kept
// that desaturation whatever its HP did later.
//
// The colours are now drawn by each client without saving anything (see
// visuals.js), so every one of those saved filters is dead weight: each costs a
// render pass per frame while Token Magic FX is active. This removes them.

// Every id the desaturation filter has been saved under.
export const SAVED_FILTER_IDS = new Set([
  "scorpious187-agnostic-token-damage-effects-desat", // v1.52 – v14.4.0
  "agnostic-token-damage-effects-desat",              // v0.1 – v1.51
  "health-visualizer-desat"                           // before the first rename
]);

function isOurs(entry) {
  return SAVED_FILTER_IDS.has(entry?.tmFilters?.tmFilterId);
}

// Takes this module's entries out of a Token Magic FX filter array. Returns
// null when there is nothing of ours in it, otherwise what is left of the
// array (possibly empty) and how many entries came out.
export function withoutSavedFilters(filters) {
  if (!Array.isArray(filters)) return null;
  const remaining = filters.filter(entry => !isOurs(entry));
  const removed = filters.length - remaining.length;
  if (removed === 0) return null;
  return { remaining, removed };
}

// The change that applies withoutSavedFilters() to a document whose Token
// Magic FX flags sit under `prefix` ("flags" for a token, "prototypeToken.flags"
// for an actor). Other modules' filters are kept; when none are left the flag
// is deleted, as Token Magic FX itself does.
function cleanupChange(flags, prefix) {
  const result = withoutSavedFilters(flags?.tokenmagic?.filters);
  if (!result) return null;
  const key = `${prefix}.tokenmagic.filters`;
  const value = result.remaining.length
    ? result.remaining
    : new foundry.data.operators.ForcedDeletion();
  return { change: { [key]: value }, removed: result.removed };
}

// Removes every saved desaturation filter in the world: from placed tokens on
// all scenes and from actors' prototype tokens. One update per scene. Safe to
// run again; it does nothing once the world is clean.
export async function removeSavedFilters() {
  let filters = 0, tokens = 0;

  for (const scene of game.scenes) {
    const updates = [];
    for (const tokenDoc of scene.tokens) {
      const cleanup = cleanupChange(tokenDoc.flags, "flags");
      if (!cleanup) continue;
      updates.push({ _id: tokenDoc.id, ...cleanup.change });
      filters += cleanup.removed;
    }
    if (!updates.length) continue;
    try {
      await scene.updateEmbeddedDocuments("Token", updates, { animate: false });
      tokens += updates.length;
    } catch (err) {
      elog(`Could not remove saved desaturation filters from scene "${scene.name}"`, err);
    }
  }

  for (const actor of game.actors) {
    const cleanup = cleanupChange(actor.prototypeToken?.flags, "prototypeToken.flags");
    if (!cleanup) continue;
    try {
      await actor.update(cleanup.change);
      filters += cleanup.removed;
      tokens += 1;
    } catch (err) {
      elog(`Could not remove saved desaturation filters from actor "${actor.name}"`, err);
    }
  }

  dlog(`removeSavedFilters | removed ${filters} filter(s) from ${tokens} token(s)`);
  return { filters, tokens };
}
