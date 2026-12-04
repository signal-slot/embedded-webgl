import {b, readA} from './cycle-b.js';
export const a = 'a';
export const both = () => readA() + b;
