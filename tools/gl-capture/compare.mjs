// Compares Chrome's snapshots with the natively replayed ones (tests/gl).
// Usage: node compare.mjs <build/gl/name>...
import {readFileSync, writeFileSync, existsSync} from 'node:fs';
import {resolve} from 'node:path';
import pixelmatch from 'pixelmatch';
import {PNG} from 'pngjs';

for (const dir of process.argv.slice(2)) {
    for (let n = 0; existsSync(resolve(dir, `snapshot-${n}.png`)); n++) {
        const chrome = PNG.sync.read(readFileSync(resolve(dir, `snapshot-${n}.png`)));
        const native = PNG.sync.read(readFileSync(resolve(dir, `native-${n}.png`)));
        if (chrome.width !== native.width || chrome.height !== native.height) {
            console.log(`${dir} #${n}: size differs (${chrome.width}x${chrome.height} vs ${native.width}x${native.height})`);
            continue;
        }
        const pixels = chrome.width * chrome.height;
        const diff = new PNG({width: chrome.width, height: chrome.height});
        const different = pixelmatch(chrome.data, native.data, diff.data, chrome.width, chrome.height, {threshold: 0.1});
        writeFileSync(resolve(dir, `diff-${n}.png`), PNG.sync.write(diff));
        let identical = 0, within2 = 0, sum = 0;
        for (let i = 0; i < chrome.data.length; i += 4) {
            let d = 0;
            for (let c = 0; c < 4; c++) d = Math.max(d, Math.abs(chrome.data[i + c] - native.data[i + c]));
            if (d === 0) identical++;
            if (d <= 2) within2++;
            sum += d;
        }
        console.log(`${dir} #${n}: ${chrome.width}x${chrome.height}, identical ${(identical / pixels * 100).toFixed(2)}%, ` +
            `within 2 levels ${(within2 / pixels * 100).toFixed(2)}%, mean difference ${(sum / pixels).toFixed(3)}, ` +
            `pixelmatch(0.1) ${(different / pixels * 100).toFixed(3)}%`);
    }
}
