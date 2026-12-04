// A module worker: a static import, a dynamic one, and messages that were posted before it ran.
import {double} from './numbers.js';
const {value} = await import('./late.js');
self.onmessage = (event) => postMessage({answer: double(event.data), value, name: import.meta.url.split('/').pop(), isWorker: self instanceof WorkerGlobalScope});
