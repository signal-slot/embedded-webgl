'use strict';

const bytes = (...values) => new Uint8Array(values);

test('UTF-8', () => {
    assertEqual(new TextDecoder().decode(bytes(0x68, 0x69)), 'hi');
    assertEqual(new TextDecoder('utf8').decode(bytes(0xE6, 0x9D, 0xB1, 0xE4, 0xBA, 0xAC)), '東京');
    assertEqual(new TextDecoder('UTF-8').decode(bytes(0xF0, 0x9F, 0x97, 0xBA)), '\u{1F5FA}');
    assertEqual(new TextDecoder().encoding, 'utf-8');
    assertEqual(new TextDecoder().decode(), '');
});

test('views and buffers', () => {
    const buffer = bytes(0x78, 0x61, 0x62, 0x63, 0x78).buffer;
    assertEqual(new TextDecoder().decode(buffer), 'xabcx');
    assertEqual(new TextDecoder().decode(new Uint8Array(buffer, 1, 3)), 'abc');
    assertEqual(new TextDecoder().decode(new Uint8Array(buffer).subarray(1, 4)), 'abc');
    assertEqual(new TextDecoder().decode(new DataView(buffer, 1, 3)), 'abc');
});

test('malformed UTF-8 becomes U+FFFD, or throws when fatal', () => {
    assertEqual(new TextDecoder().decode(bytes(0x61, 0xFF, 0x62)), 'a�b');
    assertEqual(new TextDecoder().decode(bytes(0x61, 0xE6, 0x9D)), 'a�');
    assertEqual(new TextDecoder().decode(bytes(0xC0, 0x80)), '��');
    assertEqual(new TextDecoder().decode(bytes(0xED, 0xA0, 0x80)), '���');
    let threw = false;
    try { new TextDecoder('utf-8', {fatal: true}).decode(bytes(0x61, 0xFF)); } catch (e) { threw = e instanceof TypeError; }
    assert(threw, 'fatal');
    assertEqual(new TextDecoder('utf-8', {fatal: true}).decode(bytes(0x61)), 'a');
});

test('byte order mark', () => {
    assertEqual(new TextDecoder().decode(bytes(0xEF, 0xBB, 0xBF, 0x61)), 'a');
    assertEqual(new TextDecoder('utf-8', {ignoreBOM: true}).decode(bytes(0xEF, 0xBB, 0xBF, 0x61)), '﻿a');
});

test('streaming keeps an incomplete sequence for the next call', () => {
    const d = new TextDecoder();
    assertEqual(d.decode(bytes(0x61, 0xE6, 0x9D), {stream: true}), 'a');
    assertEqual(d.decode(bytes(0xB1, 0xE4), {stream: true}), '東');
    assertEqual(d.decode(bytes(0xBA, 0xAC)), '京');
    assertEqual(d.decode(bytes(0x62)), 'b');
});

test('UTF-16LE', () => {
    const d = new TextDecoder('utf-16le');
    assertEqual(d.encoding, 'utf-16le');
    assertEqual(d.decode(bytes(0x68, 0x00, 0x71, 0x67)), 'h東');
    assertEqual(d.decode(new Uint16Array([0x61, 0xD83D, 0xDDFA])), 'a\u{1F5FA}');
    assertEqual(d.decode(new Uint16Array([0xD83D, 0x61])), '�a');
    assertEqual(d.decode(bytes(0x61, 0x00, 0x62)), 'a�');
});

test('unknown labels throw RangeError', () => {
    let threw = false;
    try { new TextDecoder('shift_jis'); } catch (e) { threw = e instanceof RangeError; }
    assert(threw);
});
