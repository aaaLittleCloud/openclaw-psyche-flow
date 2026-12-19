/**
 * PsycheFlow bridge — public boundary.
 *
 * The host imports ONLY from here. The scientific core (src/core) stays a closed,
 * zero-host-dependency island; this barrel is the thin membrane between them.
 */
export * from './types.js';
export * from './activity.js';
export * from './relation.js';
export * from './state-map.js';
export * from './config-map.js';
export * from './adapter.js';
export * from './facade.js';
