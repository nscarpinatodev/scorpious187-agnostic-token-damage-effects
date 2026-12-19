import { MODULE_ID } from "./presets.js";
import { makeLogger } from "./lib.js";

// The family's shared logger. Debug output reads the client-scoped "debug"
// setting, and stays silent before that setting is registered.
const log = makeLogger(MODULE_ID, "ATDE |");

export const isDebug = log.isDebug;

// Verbose developer logging — silent unless the debug setting is on.
export const dlog = log.debug;
export const dwarn = log.debugWarn;

// Collapsed group with a stack trace, used for tracing third-party calls.
// No-ops entirely unless debug is on.
export const dtrace = log.trace;

// Genuine errors that should always surface, regardless of the debug setting.
export const elog = log.warn;
