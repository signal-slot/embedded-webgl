// FileReader and ProgressEvent.  Installed in every global scope.
//
// A Blob here holds its bytes in memory, so a read has nothing to wait for.
// It still ends in a later task, as the standard says: `result` is null
// until the `load` event.
(function (native, internal) {
    'use strict';
    const {Event, EventTarget, DOMException} = internal;
    // The runtime's own timers and encoding do not go through what the page later assigns to these names.
    const {setTimeout, btoa, Blob, TextDecoder} = globalThis;

    class ProgressEvent extends Event {
        #lengthComputable; #loaded; #total;
        constructor(type, init = {}) {
            super(type, init);
            this.#lengthComputable = !!init.lengthComputable;
            this.#loaded = Number(init.loaded ?? 0);
            this.#total = Number(init.total ?? 0);
        }
        get lengthComputable() { return this.#lengthComputable; }
        get loaded() { return this.#loaded; }
        get total() { return this.#total; }
    }

    const binaryString = (bytes) => {
        let text = '';
        for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        return text;
    };
    const EMPTY = 0, LOADING = 1, DONE = 2;
    class FileReader extends EventTarget {
        #state = EMPTY; #result = null; #error = null;
        // Counts the reads and aborts: a read that was aborted, or replaced by a later one, reports nothing.
        #generation = 0;
        get readyState() { return this.#state; }
        get result() { return this.#result; }
        get error() { return this.#error; }

        #read(name, blob, convert) {
            if (!(blob instanceof Blob)) throw new TypeError(`Failed to execute '${name}' on 'FileReader': parameter 1 is not of type 'Blob'.`);
            if (this.#state === LOADING) throw new DOMException(`Failed to execute '${name}' on 'FileReader': The object is already busy reading Blobs.`, 'InvalidStateError');
            this.#state = LOADING;
            this.#result = null;
            this.#error = null;
            const generation = ++this.#generation;
            // The bytes as they are now: the blob cannot change, and a copy keeps the result the page's own.
            const bytes = internal.blobBytes(blob).slice();
            const fire = (type) => this.dispatchEvent(new ProgressEvent(type, {lengthComputable: true, loaded: bytes.length, total: bytes.length}));
            setTimeout(() => {
                if (generation !== this.#generation) return;
                fire('loadstart');
                if (generation !== this.#generation) return;
                fire('progress');
                if (generation !== this.#generation) return;
                this.#state = DONE;
                try {
                    this.#result = convert(bytes, blob.type);
                } catch (error) {
                    this.#error = new DOMException(String(error?.message ?? error), 'NotReadableError');
                    fire('error');
                    if (this.#state !== LOADING) fire('loadend');
                    return;
                }
                fire('load');
                // A listener of `load` may have started the next read; then `loadend` belongs to that one.
                if (this.#state !== LOADING) fire('loadend');
            }, 0);
        }
        readAsArrayBuffer(blob) { this.#read('readAsArrayBuffer', blob, (bytes) => bytes.buffer); }
        readAsBinaryString(blob) { this.#read('readAsBinaryString', blob, binaryString); }
        readAsDataURL(blob) {
            this.#read('readAsDataURL', blob, (bytes, type) => `data:${type || 'application/octet-stream'};base64,${btoa(binaryString(bytes))}`);
        }
        // The encodings are those of TextDecoder (UTF-8 and UTF-16LE); any other is read as UTF-8.
        readAsText(blob, encoding) {
            this.#read('readAsText', blob, (bytes) => {
                let decoder;
                try { decoder = new TextDecoder(encoding === undefined ? 'utf-8' : String(encoding)); } catch { decoder = new TextDecoder(); }
                return decoder.decode(bytes);
            });
        }
        abort() {
            if (this.#state !== LOADING) { this.#result = null; return; }
            this.#state = DONE;
            this.#result = null;
            this.#generation++;
            const generation = this.#generation;
            this.dispatchEvent(new ProgressEvent('abort'));
            if (generation === this.#generation && this.#state !== LOADING) this.dispatchEvent(new ProgressEvent('loadend'));
        }
    }
    for (const [name, value] of Object.entries({EMPTY, LOADING, DONE})) {
        for (const target of [FileReader, FileReader.prototype]) Object.defineProperty(target, name, {value, enumerable: true});
    }
    for (const type of ['loadstart', 'progress', 'load', 'abort', 'error', 'loadend']) internal.handlerAttribute(FileReader.prototype, type);

    for (const [name, value] of Object.entries({FileReader, ProgressEvent})) {
        Object.defineProperty(globalThis, name, {value, writable: true, configurable: true});
    }
})
