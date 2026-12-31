import { MODULE_ID } from "./presets.js";
import { getHpPreset, presetForSystem } from "./hp-presets.js";
import { addTokenHudButton } from "./lib.js";
import { registerSettings } from "./settings.js";
import { hpRelevantChange, getActorHp } from "./hp-resolver.js";
import { computeState, applyAlpha, applySaturation, clearVisualFilter, reattachColorFilter } from "./visuals.js";
import { removeSavedFilters } from "./saved-filters.js";
import { resolveEffectConfig } from "./creature-types.js";
import { TypeColorsConfig } from "./type-colors-config.js";
import {
  ensureBleedingOverlay,
  removeBleedingOverlay,
  ensureBloodPool,
  removeBloodPool,
  clearRuntimeEffects,
  clearAllRuntimeBlood,
  clearAllRuntime,
  maybeDropBloodTrail,
  dropPathTrail,
  dropDamageSplatter,
  playHitFlash
} from "./effects.js";
import { dlog } from "./log.js";
import {
  addDecals,
  removePoolDecalForToken,
  forgetTokenDecals,
  forgetSceneDecals,
  clearSceneDecals,
  redrawAll,
  onRecordsChanged,
  startSweep
} from "./persistence.js";

const PRE_MOVE = new Map();

// True when a movement jumped the token to its destination (teleport / displace)
// instead of travelling there. Blood trails represent blood dripping along a
// path, so they must not be left for teleports. A teleport is
// a property of the movement: of the waypoint, or of its movement action's
// config (CONFIG.Token.movement.actions[<action>].teleport). The update
// operation's own `teleport` flag is deprecated (it logs a warning when read
// and goes away in V15), so it is not consulted.
function isTeleportMovement(movement) {
  if (!movement) return false;
  const actions = CONFIG?.Token?.movement?.actions ?? {};
  const isTeleportWaypoint = wp => {
    if (!wp) return false;
    if (wp.teleport === true) return true;
    return actions[wp.action]?.teleport === true;
  };
  if (isTeleportWaypoint(movement.destination)) return true;
  return (movement.passed?.waypoints ?? []).some(isTeleportWaypoint);
}

// True when a token update touched its Token Magic FX filter array (set,
// changed or removed), as opposed to Token Magic's animation bookkeeping.
function tmfxFiltersChanged(change) {
  const tm = change?.flags?.tokenmagic;
  if (tm === undefined) return false;
  if (tm === null || typeof tm !== "object") return true; // whole scope replaced or removed
  return Object.keys(tm).some(key => key === "filters" || key === "-=filters" || key === "==filters");
}

Hooks.once("init", () => {
  dlog("Scorpious187's Agnostic Token Damage Effects loading");
  registerSettings(refreshAllVisibleTokens);
});

Hooks.once("ready", () => {
  // Public API — e.g. game.modules.get(id).api.clearBlood() from a macro.
  const mod = game.modules.get(MODULE_ID);
  if (mod) mod.api = { clearBlood: clearSceneDecals };
  startSweep();

  maybeAutoConfigurePreset();
  cleanUpSavedFilters();
});

// Earlier versions saved a desaturation filter on tokens (see
// saved-filters.js). One GM client takes them out of the world; it is a no-op
// once they are gone.
async function cleanUpSavedFilters() {
  const gm = game.users.activeGM;
  if (gm ? !gm.isSelf : !game.user.isGM) return;
  const { filters, tokens } = await removeSavedFilters();
  if (filters > 0) {
    ui.notifications?.info(game.i18n.format("ATDE.notify.removedSavedFilters", { filters, tokens }));
  }
}

// Auto-select the HP preset that matches the world's game system, once per
// world. Won't override a preset the GM deliberately changed from the default.
async function maybeAutoConfigurePreset() {
  if (!game.user.isGM) return;

  const sysId = game.system?.id;
  const preset = presetForSystem(sysId);
  if (!preset) return; // no matching preset — leave the GM to configure manually

  if (game.settings.get(MODULE_ID, "autoConfiguredSystem") === sysId) return; // already done

  const current = game.settings.get(MODULE_ID, "hpPreset");
  const defaultPreset = game.settings.settings.get(`${MODULE_ID}.hpPreset`)?.default ?? "dnd5e";

  // First time in this world we only apply when the preset is still untouched
  // (the default), so a deliberate manual choice is never clobbered. If the
  // world's system changed since a previous auto-config, re-apply.
  const previouslyAuto = !!game.settings.get(MODULE_ID, "autoConfiguredSystem");
  const mayApply = previouslyAuto || current === defaultPreset;

  if (mayApply && current !== preset) {
    await game.settings.set(MODULE_ID, "hpPreset", preset);
    ui.notifications?.info(game.i18n.format("ATDE.notify.autoConfigured", { preset: getHpPreset(preset).label }));
  }
  await game.settings.set(MODULE_ID, "autoConfiguredSystem", sysId);
}

function injectSettingsUI(root) {
  // Foundry names inputs "module-id.key"; walk up to the .form-group wrapper.
  const getEl = key => root.querySelector(`[name="${MODULE_ID}.${key}"]`)?.closest(".form-group") ?? null;

  if (!getEl("hpPreset")) return; // Our settings aren't in this root

  const L = key => game.i18n.localize(key);
  const mkHeader = key => {
    const h = document.createElement("h3");
    h.className = "atde-settings-header";
    h.textContent = L(key);
    return h;
  };

  getEl("hpPreset")?.insertAdjacentElement("beforebegin", mkHeader("ATDE.headers.hpDetection"));
  getEl("effectTheme")?.insertAdjacentElement("beforebegin", mkHeader("ATDE.headers.effectStyle"));
  getEl("enableSaturation")?.insertAdjacentElement("beforebegin", mkHeader("ATDE.headers.tokenColoration"));
  getEl("flashOnDamage")?.insertAdjacentElement("beforebegin", mkHeader("ATDE.headers.hitFlash"));
  getEl("enableDamageSplatter")?.insertAdjacentElement("beforebegin", mkHeader("ATDE.headers.damageSplatter"));

  const bleedingEl = getEl("enableBleedingOverlay");
  if (bleedingEl) {
    bleedingEl.insertAdjacentElement("beforebegin", mkHeader("ATDE.headers.bloodEffects"));

    const btnRow = document.createElement("div");
    btnRow.className = "form-group atde-config-button-row";
    btnRow.innerHTML = `
      <label>${L("ATDE.bloodColors.buttonLabel")}</label>
      <div class="form-fields"><button type="button"><i class="fas fa-tint"></i> ${L("ATDE.bloodColors.configure")}</button></div>
      <p class="hint">${L("ATDE.bloodColors.buttonHint")}</p>`;
    btnRow.querySelector("button").addEventListener("click", () => new TypeColorsConfig().render(true));
    bleedingEl.previousElementSibling.insertAdjacentElement("beforebegin", btnRow);
    btnRow.insertAdjacentElement("beforebegin", mkHeader("ATDE.headers.bloodColors"));
  }

  getEl("enableBloodPool")?.insertAdjacentElement("beforebegin", mkHeader("ATDE.headers.deathBloodPool"));
  getEl("persistDecals")?.insertAdjacentElement("beforebegin", mkHeader("ATDE.headers.persistence"));

  for (const key of ["bloodPoolLifetime", "bloodTrailLifetime"]) {
    const el = getEl(key);
    if (!el) continue;
    const range = el.querySelector("input[type=range]");
    if (!range) continue;
    // Foundry renders the range value in a sibling span/output; try several selectors
    const label = el.querySelector(".range-value")
               ?? el.querySelector("output")
               ?? [...el.querySelectorAll("span")].find(s => /^\d+$/.test(s.textContent.trim()));
    const update = () => {
      const isInfinite = Number(range.value) >= 1830;
      if (label) label.textContent = isInfinite ? "∞" : range.value;
      range.title = isInfinite ? "Infinite" : `${range.value}s`;
    };
    range.addEventListener("input", update);
    update();
  }
}

Hooks.on("renderSettingsConfig", (_app, html) => {
  // Try the passed element first; if our settings aren't in it, search the live document
  // (Foundry may pass only a partial element depending on how tabs are rendered)
  const root = html.querySelector(`[name="${MODULE_ID}.hpPreset"]`)
    ? html
    : document.querySelector("#client-settings, .settings-config") ?? document.body;

  injectSettingsUI(root);
});

// GM-only Token HUD button to toggle all damage effects for a single token.
// The library repaints the icon, tooltip and active state after each click.
const hudTokenDoc = hud => hud?.document ?? hud?.object?.document;
const hudEffectsOff = hud => hudTokenDoc(hud)?.getFlag(MODULE_ID, "effectsDisabled") === true;

addTokenHudButton({
  cssClass: "atde-hud-toggle",
  icon: (_actor, hud) => `fas fa-tint${hudEffectsOff(hud) ? "-slash" : ""}`,
  tooltip: (_actor, hud) => game.i18n.localize(hudEffectsOff(hud) ? "ATDE.hud.effectsOff" : "ATDE.hud.effectsOn"),
  active: (_actor, hud) => hudEffectsOff(hud),
  condition: (_actor, hud) => game.user.isGM && !!hudTokenDoc(hud),
  onClick: async (_actor, hud) => {
    const tokenDoc = hudTokenDoc(hud);
    await tokenDoc.setFlag(MODULE_ID, "effectsDisabled", !hudEffectsOff(hud));
    queueTokenRefresh(tokenDoc);
  }
});

// Inject per-token override controls into the Token Configuration sheet. The
// inputs are named `flags.<module>.<key>` so the sheet's native submit writes
// them straight to the token flags — no custom save handler needed.
Hooks.on("renderTokenConfig", (app, root) => {
  const doc = app.document ?? app.object ?? app.token;
  if (!root || !doc) return;
  if (root.querySelector(".atde-token-config")) return; // already injected

  const disabled = doc.getFlag(MODULE_ID, "effectsDisabled") === true;
  const colorOverride = doc.getFlag(MODULE_ID, "bloodColorOverride") ?? "";

  const L = key => game.i18n.localize(key);
  const fs = document.createElement("fieldset");
  fs.className = "atde-token-config";
  fs.innerHTML = `
    <legend>${L("ATDE.tokenConfig.legend")}</legend>
    <div class="form-group">
      <label>${L("ATDE.tokenConfig.disableLabel")}</label>
      <div class="form-fields">
        <input type="checkbox" name="flags.${MODULE_ID}.effectsDisabled" ${disabled ? "checked" : ""}>
      </div>
      <p class="hint">${L("ATDE.tokenConfig.disableHint")}</p>
    </div>
    <div class="form-group">
      <label>${L("ATDE.tokenConfig.colorLabel")}</label>
      <div class="form-fields">
        <input type="text" name="flags.${MODULE_ID}.bloodColorOverride" value="${colorOverride}" placeholder="${L("ATDE.tokenConfig.colorPlaceholder")}">
      </div>
      <p class="hint">${L("ATDE.tokenConfig.colorHint")}</p>
    </div>`;

  const form = root.tagName === "FORM" ? root : root.querySelector("form");
  const footer = form?.querySelector("footer, .sheet-footer");
  if (footer) footer.insertAdjacentElement("beforebegin", fs);
  else form?.appendChild(fs);

  app.setPosition?.({ height: "auto" });
});

// GM button in the Token scene-controls toolbar to wipe persisted blood on the
// current scene.
let _clearBloodPrompting = false;
async function promptClearBlood() {
  if (_clearBloodPrompting) return; // guard against double-invoke
  _clearBloodPrompting = true;
  try {
    const DV2 = foundry.applications?.api?.DialogV2;
    const ok = DV2?.confirm
      ? await DV2.confirm({
          window: { title: game.i18n.localize("ATDE.dialog.clearBlood") },
          content: `<p>${game.i18n.localize("ATDE.dialog.clearBloodTitle")}?</p>`
        })
      : true;
    if (ok) await clearSceneDecals();
  } finally {
    _clearBloodPrompting = false;
  }
}

Hooks.on("getSceneControlButtons", (controls) => {
  if (!game.user.isGM) return;

  const base = {
    name: "atde-clear-blood",
    title: game.i18n.localize("ATDE.dialog.clearBlood"),
    icon: "fas fa-tint-slash",
    button: true,
    visible: true
  };

  // Controls and their tools are keyed by name.
  const tools = controls.tokens?.tools;
  if (tools) tools[base.name] = { ...base, order: Object.keys(tools).length, onChange: promptClearBlood };
});

Hooks.on("canvasReady", () => {
  refreshAllVisibleTokens();
  redrawAll();      // restore persisted blood decals for this scene
  startSweep();
});

// The canvas is about to be torn down (scene change, a change of viewed Level,
// any redraw): let go of every live effect before its graphics are destroyed.
// Ground decals come back from their records on the next canvasReady.
Hooks.on("canvasTearDown", () => {
  clearAllRuntime();
  PRE_MOVE.clear();
});

// React to persisted-decal changes from any client (clear-all, revive, prune).
Hooks.on("updateScene", (scene, change) => {
  if (scene.id !== canvas?.scene?.id) return;
  if (!foundry.utils.hasProperty(change, `flags.${MODULE_ID}`)) return;
  onRecordsChanged();
  // A clear-all also wipes each client's live runtime blood (pools/trails/splatter).
  if (foundry.utils.hasProperty(change, `flags.${MODULE_ID}.clearNonce`)) {
    clearAllRuntimeBlood();
    forgetSceneDecals();
  }
});

Hooks.on("createToken", tokenDoc => {
  if (!canvas?.ready) return;
  queueTokenRefresh(tokenDoc);
});

// A token that is redrawn (a new image, a change of size) gets a new mesh,
// without the colour filter: work its state out again. The first draw of a
// scene is covered by canvasReady.
Hooks.on("drawToken", token => {
  if (!canvas?.ready) return;
  queueTokenRefresh(token.document);
});

// Other code may replace a mesh's filter list; put ours back if it was dropped.
Hooks.on("refreshToken", token => reattachColorFilter(token));

Hooks.on("deleteToken", tokenDoc => {
  clearRuntimeEffects(tokenDoc.id);
  if (tokenDoc.parent?.id === canvas?.scene?.id) forgetTokenDecals(tokenDoc.id);
  PRE_MOVE.delete(tokenDoc.id);
});

Hooks.on("preUpdateToken", (tokenDoc, change) => {
  const moved = Object.hasOwn(change, "x") || Object.hasOwn(change, "y");
  if (!moved) return;

  const token = tokenDoc.object;
  if (!token) return;

  PRE_MOVE.set(tokenDoc.id, { x: tokenDoc.x, y: tokenDoc.y });
});

Hooks.on("updateToken", async (tokenDoc, change, options) => {
  // React to our own per-token flag changes (enable/disable, colour override)
  // so the token's visuals refresh on every client.
  // A change of ring colour matters too: in the digitized style a token's
  // effects take the colour of its TRON identity ring.
  if (foundry.utils.hasProperty(change, `flags.${MODULE_ID}`) || Object.hasOwn(change, "ring")) {
    queueTokenRefresh(tokenDoc);
  }

  // Token Magic FX rebuilds the mesh's filter list when a token's saved
  // filters change; make sure the colour filter is still on it afterwards.
  if (tmfxFiltersChanged(change)) {
    queueTokenRefresh(tokenDoc);
  }

  const moved = Object.hasOwn(change, "x") || Object.hasOwn(change, "y");
  if (!moved) return;

  // Teleports jump the token without travelling — leave no trail.
  const movement = options?._movement?.[tokenDoc.id] ?? tokenDoc.movement;
  if (isTeleportMovement(movement)) { PRE_MOVE.delete(tokenDoc.id); return; }

  const actor = tokenDoc.actor;
  if (!actor) { PRE_MOVE.delete(tokenDoc.id); return; }

  const { disabled, color: colorOverride, suppressBlood, fx } = resolveEffectConfig(tokenDoc);
  if (disabled) { PRE_MOVE.delete(tokenDoc.id); return; }

  const hp = getActorHp(actor);
  if (!hp) { PRE_MOVE.delete(tokenDoc.id); return; }

  const state = computeState(hp.value, hp.max);
  if (!state.isBleeding || state.isDead) { PRE_MOVE.delete(tokenDoc.id); return; }

  if (suppressBlood) { PRE_MOVE.delete(tokenDoc.id); return; }

  const prev = PRE_MOVE.get(tokenDoc.id);
  PRE_MOVE.delete(tokenDoc.id);

  if (!prev) return;

  // Sparse marks at movement origin (existing system)
  const rec = maybeDropBloodTrail(tokenDoc, prev.x, prev.y, colorOverride, fx);
  if (rec) await addDecals([rec], { lifetimeMs: trailLifetimeMs(), tokenId: tokenDoc.id });
});

// moveToken fires once per move after the update completes, with the full
// movement operation including origin, destination, and the waypoints traversed
// in that move (movement.passed).
Hooks.on("moveToken", async (tokenDoc, movement) => {
  if (!game.settings.get(MODULE_ID, "enableBloodPathTrails")) return;
  if (!canvas?.ready) return;

  // Teleports jump the token without travelling — leave no trail.
  if (isTeleportMovement(movement)) return;

  const actor = tokenDoc.actor;
  if (!actor) return;

  const { disabled, color: colorOverride, suppressBlood, fx } = resolveEffectConfig(tokenDoc);
  if (disabled) return;

  const hp = getActorHp(actor);
  if (!hp) return;

  const state = computeState(hp.value, hp.max);
  if (!state.isBleeding || state.isDead) return;

  if (suppressBlood) return;

  // Build the waypoint list for THIS move only. movement.passed.waypoints is
  // the path traversed by the current move; movement.history.* is the token's
  // cumulative recorded path for the turn — re-drawing it on every move
  // re-marks already-marked segments and multiplies the trails.
  const origin      = movement?.origin;
  const destination = movement?.destination;
  if (!origin || !destination) return;

  const passedWaypoints = movement?.passed?.waypoints ?? [];
  const waypoints = passedWaypoints.length >= 2
    ? passedWaypoints.map(w => ({ x: w.x, y: w.y }))
    : [
        { x: origin.x, y: origin.y },
        { x: destination.x, y: destination.y }
      ];

  // Wait for the canvas movement animation to finish so marks appear after
  // the token reaches each waypoint/endpoint.
  const token = tokenDoc.object;
  if (token?.movementAnimationPromise) {
    await token.movementAnimationPromise;
  }

  const recs = dropPathTrail(tokenDoc, waypoints, colorOverride, fx);
  if (recs?.length) await addDecals(recs, { lifetimeMs: trailLifetimeMs(), tokenId: tokenDoc.id });
});

// Cache of pre-update HP by actor id, so updateActor can tell damage from heal.
const PRE_HP = new Map();

Hooks.on("preUpdateActor", (actor, change) => {
  if (!hpRelevantChange(change)) return;
  const hp = getActorHp(actor); // actor still holds pre-update values here
  if (hp) PRE_HP.set(actor.id, hp.value);
});

Hooks.on("updateActor", async (actor, change) => {
  if (!hpRelevantChange(change)) return;
  const oldHp = PRE_HP.get(actor.id);
  PRE_HP.delete(actor.id);
  await refreshActorTokens(actor);
  maybeFlashActor(actor, oldHp);
  await maybeSplatterActor(actor, oldHp);
});

// Marking a token dead/defeated toggles a status ActiveEffect rather than
// updating HP, so updateActor never fires. Re-evaluate the actor's tokens when
// a status-bearing effect is added, removed, or toggled so the death pool can
// react to the "statusDefeated" trigger.
function refreshActorFromEffect(effect) {
  if (!effect?.statuses || effect.statuses.size === 0) return;
  const parent = effect.parent;
  const actor = parent instanceof Actor ? parent
              : (parent?.parent instanceof Actor ? parent.parent : null);
  if (actor) refreshActorTokens(actor);
}

Hooks.on("createActiveEffect", refreshActorFromEffect);
Hooks.on("deleteActiveEffect", refreshActorFromEffect);
Hooks.on("updateActiveEffect", refreshActorFromEffect);

// Pulse a red (damage) or green (heal) flash over the actor's tokens.
function maybeFlashActor(actor, oldHp) {
  if (oldHp == null) return;
  const hp = getActorHp(actor);
  if (!hp) return;
  const delta = hp.value - oldHp;
  if (delta === 0) return;

  if (delta < 0 && !game.settings.get(MODULE_ID, "flashOnDamage")) return;
  if (delta > 0 && !game.settings.get(MODULE_ID, "flashOnHeal")) return;

  for (const token of actor.getActiveTokens(true)) {
    const cfg = resolveEffectConfig(token.document);
    if (cfg.disabled) continue;
    // Organic: red for a wound, green for healing. Digitized: the program's own
    // circuit colour tears when it is hit, and a white light restores it.
    const color = cfg.fx === "derez"
      ? (delta < 0 ? (cfg.color ?? 0x35d6ff) : 0xe4f6ff)
      : (delta < 0 ? 0xff2222 : 0x22cc44);
    playHitFlash(token, color, cfg.fx);
  }
}

// Where a blow on `token` most likely came from, so spatter can be thrown the
// other way: the token whose turn it is in combat, or failing that the token
// of someone targeting the victim. Null when there is no telling.
function attackOrigin(token) {
  const acting = game.combat?.started ? game.combat.combatant?.token?.object : null;
  if (acting && acting !== token && !acting.destroyed && acting.scene === canvas.scene) return acting.center;

  for (const user of game.users ?? []) {
    if (!user.targets?.has(token)) continue;
    const source = user.isSelf
      ? canvas.tokens.controlled.find(t => t !== token)
      : user.character?.getActiveTokens(true).find(t => t !== token);
    if (source) return source.center;
  }
  return null;
}

// Spray a radial burst of ground splatter, scaled to the damage taken.
async function maybeSplatterActor(actor, oldHp) {
  if (oldHp == null) return;
  if (!game.settings.get(MODULE_ID, "enableDamageSplatter")) return;

  const hp = getActorHp(actor);
  if (!hp) return;
  const damage = oldHp - hp.value;
  if (damage <= 0) return; // splatter on damage only

  const frac = hp.max > 0 ? damage / hp.max : 0;

  for (const token of actor.getActiveTokens(true)) {
    const cfg = resolveEffectConfig(token.document);
    if (cfg.disabled || cfg.suppressBlood) continue;
    const recs = dropDamageSplatter(token.document, frac, cfg.color, cfg.fx, attackOrigin(token));
    if (recs?.length) await addDecals(recs, { lifetimeMs: trailLifetimeMs(), tokenId: token.document.id });
  }
}

async function refreshActorTokens(actor) {
  if (!actor) return;
  const activeTokens = actor.getActiveTokens(true);
  for (const token of activeTokens) {
    await applyStateToToken(token.document);
  }
}

function refreshAllVisibleTokens() {
  if (!canvas?.ready) return;
  for (const token of canvas.tokens.placeables) {
    queueTokenRefresh(token.document);
  }
}

const tokenRefreshTimers = new Map();

function queueTokenRefresh(tokenDoc) {
  const tokenId = tokenDoc?.id;
  if (!tokenId) return;

  if (tokenRefreshTimers.has(tokenId)) {
    clearTimeout(tokenRefreshTimers.get(tokenId));
  }

  const timer = setTimeout(async () => {
    tokenRefreshTimers.delete(tokenId);
    await applyStateToToken(tokenDoc);
  }, 25);

  tokenRefreshTimers.set(tokenId, timer);
}

// Persisted-decal lifetimes (ms); null = infinite, matching the runtime timers.
function poolLifetimeMs() {
  const s = Number(game.settings.get(MODULE_ID, "bloodPoolLifetime") ?? 180);
  return s >= 1830 ? null : s * 1000;
}
function trailLifetimeMs() {
  const s = Number(game.settings.get(MODULE_ID, "bloodTrailLifetime") ?? 180);
  return s >= 1830 ? null : s * 1000;
}

// True when the actor carries a Dead/Defeated status marker.
function hasDeathStatus(actor) {
  const statuses = actor?.statuses;
  if (!statuses) return false;
  const defeatedId = CONFIG?.specialStatusEffects?.DEFEATED;
  return (defeatedId && statuses.has(defeatedId)) || statuses.has("dead") || statuses.has("defeated");
}

// Decides whether the death blood pool should appear, per the deathTrigger
// setting. In "statusDefeated" mode the Dead/Defeated status alone triggers it,
// regardless of HP; the other modes require the token to be at/below 0 HP.
function isDefeated(actor, state) {
  const mode = game.settings.get(MODULE_ID, "deathTrigger");
  if (mode === "statusDefeated") return hasDeathStatus(actor);
  if (!state.isDead) return false;
  if (mode === "npcOnly") return !actor.hasPlayerOwner;
  return true; // "zeroHp" (default) — original behaviour
}

// One pass per token at a time. A single change often arrives as two events
// (an HP update, and the status effect the system adds or removes at 0 HP).
// Run side by side, both passes read the token before either has written, and
// both send the same alpha and flag updates; the duplicate is an empty update
// that still re-renders the actor's sheet. Queued, the second pass finds the
// work already done.
const tokenStateQueue = new Map(); // token uuid -> the last pass queued

function applyStateToToken(tokenDoc) {
  const key = tokenDoc?.uuid;
  if (!key) return Promise.resolve();
  const previous = tokenStateQueue.get(key) ?? Promise.resolve();
  const pass = previous.catch(() => {}).then(() => applyStateNow(tokenDoc));
  tokenStateQueue.set(key, pass);
  const done = () => { if (tokenStateQueue.get(key) === pass) tokenStateQueue.delete(key); };
  pass.then(done, done);
  return pass;
}

async function applyStateNow(tokenDoc) {
  const token = tokenDoc?.object;
  const actor = tokenDoc?.actor;
  if (!token || !actor || token.destroyed) return;

  const { disabled, color: colorOverride, suppressBlood, deathStyle, fx } = resolveEffectConfig(tokenDoc);

  // Effects disabled for this token/actor — strip everything back to default.
  if (disabled) {
    await clearVisualFilter(token);
    clearRuntimeEffects(tokenDoc.id);
    PRE_MOVE.delete(tokenDoc.id);
    if ((tokenDoc.alpha ?? 1) !== 1 && tokenDoc.canUserModify(game.user, "update")) {
      await tokenDoc.update({ alpha: 1 }, { animate: false });
    }
    return;
  }

  const hp = getActorHp(actor);
  if (!hp) {
    await clearVisualFilter(token);
    clearRuntimeEffects(tokenDoc.id);
    PRE_MOVE.delete(tokenDoc.id);
    if ((tokenDoc.alpha ?? 1) !== 1 && tokenDoc.canUserModify(game.user, "update")) {
      await tokenDoc.update({ alpha: 1 }, { animate: false });
    }
    return;
  }

  const state = computeState(hp.value, hp.max);
  const defeated = isDefeated(actor, state);

  // A token marked dead by status gets the complete "dead" look — full
  // desaturation, dead opacity, no bleeding — even above 0 HP, matching a token
  // that actually hit 0 HP. (The blood pool itself still follows deathTrigger.)
  if (!state.isDead && hasDeathStatus(actor)) {
    Object.assign(state, {
      ratio: 0,
      ratioRaw: 0,
      saturation: 0,
      isDead: true,
      isBleeding: false,
      alpha: game.settings.get(MODULE_ID, "deadOpacity")
    });
  }

  await applyAlpha(tokenDoc, state.alpha);
  // suppressBlood = true for elementals: desaturate normally, skip the blood tint
  await applySaturation(token, state, colorOverride, !suppressBlood);

  if (suppressBlood) {
    removeBleedingOverlay(tokenDoc.id);
    removeBloodPool(token.id);
    return;
  }

  if (game.settings.get(MODULE_ID, "enableBleedingOverlay")) {
    if (state.isBleeding) ensureBleedingOverlay(token, colorOverride, fx);
    else removeBleedingOverlay(tokenDoc.id);
  } else {
    removeBleedingOverlay(tokenDoc.id);
  }

  if (game.settings.get(MODULE_ID, "enableBloodPool")) {
    const wasDead = actor.getFlag(MODULE_ID, "wasDead") === true;

    if (defeated && !wasDead) {
      removeBleedingOverlay(tokenDoc.id);
      if (game.user.isGM) await actor.setFlag(MODULE_ID, "wasDead", true);
      const desc = ensureBloodPool(token, colorOverride, deathStyle);
      if (desc) await addDecals([{ kind: "pool", ...desc }], { lifetimeMs: poolLifetimeMs(), tokenId: token.id });
    } else if (!defeated && wasDead) {
      if (game.user.isGM) await actor.setFlag(MODULE_ID, "wasDead", false);
      removeBloodPool(token.id);
      await removePoolDecalForToken(token.id);
    }
  } else {
    removeBloodPool(token.id);
    if (actor.getFlag(MODULE_ID, "wasDead") && game.user.isGM) {
      await actor.setFlag(MODULE_ID, "wasDead", false);
    }
  }
}
