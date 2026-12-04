// A module with named exports, a default export, a binding that changes, and its own address.
import {double} from './numbers.js';
export let count = 0;
export const bump = () => ++count;
export const four = double(2);
export const address = import.meta.url;
export default {name: 'shapes'};
globalThis.shapesEvaluated = (globalThis.shapesEvaluated || 0) + 1;
