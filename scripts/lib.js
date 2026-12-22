/**
 * The shared library (scorpious187s-lib), a required dependency.
 *
 * Everything this module takes from the library comes through this one file,
 * so the cross-module path lives in a single place. The path is relative on
 * purpose: an absolute '/modules/...' import breaks under a route prefix.
 *
 * Keep this out of the import graph of effects.js and the draw-*.js files:
 * tools/preview*.html load those from a dev server rooted at this repository,
 * where the library is not reachable.
 */
export * from "../../scorpious187s-lib/scripts/api.js";
