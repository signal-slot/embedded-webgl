// A module that says how it was asked for: module.js?external.
export const name = decodeURIComponent(new URL(import.meta.url).search.slice(1));
log.push(`module ${name}`);
