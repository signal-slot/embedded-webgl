import {two} from './dep.js';
self.onmessage = (event) => postMessage(event.data * two);
