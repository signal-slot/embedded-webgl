// ImageData, and ImageBitmap as a type.  Decoding and createImageBitmap()
// are in js/29-canvas.js.
// Installed in every global scope.
(function (native, internal) {
    'use strict';

    // An ImageData is a host object, so that a structured clone keeps it an
    // ImageData (the hooks at the end).  Its state is therefore kept beside it.
    const imageData = new WeakMap();
    class ImageData {
        constructor(first, second, third, fourth) {
            let data, width, height, settings;
            if (first instanceof Uint8ClampedArray) {
                data = first;
                width = second >>> 0;
                if (width === 0 || first.length === 0 || first.length % 4 !== 0 || (first.length / 4) % width !== 0) {
                    throw new internal.DOMException("Failed to construct 'ImageData': The input data length is not a multiple of (4 * width).", 'InvalidStateError');
                }
                height = first.length / 4 / width;
                if (third !== undefined && (third >>> 0) !== height) {
                    throw new internal.DOMException("Failed to construct 'ImageData': The input data length is not equal to (4 * width * height).", 'IndexSizeError');
                }
                settings = fourth;
            } else {
                width = first >>> 0; height = second >>> 0;
                if (arguments.length < 2) throw new TypeError("Failed to construct 'ImageData': 2 arguments required.");
                if (width === 0 || height === 0) throw new internal.DOMException("Failed to construct 'ImageData': The source width or height is zero.", 'IndexSizeError');
                data = new Uint8ClampedArray(width * height * 4);
                settings = third;
            }
            const self = Object.setPrototypeOf(internal.hostObject(), new.target.prototype);
            imageData.set(self, {data, width, height, colorSpace: settings && settings.colorSpace ? String(settings.colorSpace) : 'srgb'});
            return self;
        }
        get data() { return imageData.get(this).data; }
        get width() { return imageData.get(this).width; }
        get height() { return imageData.get(this).height; }
        get colorSpace() { return imageData.get(this).colorSpace; }
    }

    // An ImageBitmap is the native bitmap itself with this prototype; only
    // the runtime makes one (js/29-canvas.js).  Without the graphics part of
    // the platform the class exists and has no instances.
    class ImageBitmap {
        constructor() { throw new TypeError('Illegal constructor'); }
        get width() { return internal.imageBitmapInfo?.(this)?.width ?? 0; }
        get height() { return internal.imageBitmapInfo?.(this)?.height ?? 0; }
        close() { internal.imageBitmapClose?.(this); }
    }
    internal.newImageBitmap = (handle) => Object.setPrototypeOf(handle, ImageBitmap.prototype);

    // An image as RGBA rows, top row first, for a texture upload:
    // {width, height, data, premultiplied, owned}.  The parts of the runtime
    // that have more kinds of images add them.  `owned`: the source made
    // `data` for this read and nobody else has it.
    internal.imageSources = [
        (source) => (source instanceof ImageData ? {width: source.width, height: source.height, data: source.data, premultiplied: false} : null)
    ];
    // Who has used the pixels of an image source gives their memory back
    // here, at once.  Left to the next collection, each upload of a canvas
    // leaves a copy of the canvas behind, and the pixels of a decoded image
    // stay after the page has dropped the image.
    internal.releasePixels = (pixels) => {
        if (pixels.owned) pixels.data.buffer.transfer(0);
    };

    // Structured clone of the two (Engine::setCloneHooks).
    internal.setCloneHooks(
        (object) => {
            if (object instanceof ImageData) return ['ImageData', object.data, object.width, object.height, object.colorSpace];
            if (object instanceof internal.Blob) return ['Blob', ...internal.blobParts(object)];
            throw new internal.DOMException('The object could not be cloned.', 'DataCloneError');
        },
        (object, value, typeName) => {
            if (typeName === 'ImageBitmap') {
                internal.newImageBitmap(object);
            } else if (typeName === undefined && Array.isArray(value) && value[0] === 'ImageData') {
                Object.setPrototypeOf(object, ImageData.prototype);
                imageData.set(object, {data: value[1], width: value[2], height: value[3], colorSpace: value[4]});
            } else if (typeName === undefined && Array.isArray(value) && value[0] === 'Blob') {
                internal.blobRestore(object, value[1], value[2]);
            } else {
                throw new internal.DOMException('The object could not be deserialized.', 'DataCloneError');
            }
        });

    Object.assign(globalThis, {ImageData, ImageBitmap});
    Object.assign(internal, {ImageData, ImageBitmap});
})
