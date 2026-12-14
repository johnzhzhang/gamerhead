import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import {
    hasPngAlpha,
    transparentFractionOf,
    measureTransparentImage,
    measureGreenScreenImage,
    flattenTransparentToGreenScreen,
    prepareCutoutStartFrame,
} from '../lib/compose.js';

const execFileAsync = promisify(execFile);

/**
 * Generate a deterministic synthetic PNG or JPEG in memory via FFmpeg so tests
 * verify real pixel bytes (RGBA alpha, RGB #00FF00 flattening, subject integrity).
 */
const renderFfmpegImage = async (filterArgs, codecArgs) => {
    const { stdout } = await execFileAsync('ffmpeg', [
        '-v', 'error',
        ...filterArgs,
        '-frames:v', '1',
        '-f', 'image2pipe',
        ...codecArgs,
        'pipe:1',
    ], { encoding: 'buffer', maxBuffer: 10 * 1024 * 1024 });
    return stdout;
};

/** Decode an image buffer into raw RGB24 bytes at its native dimensions. */
const decodeRgb24 = async (pngBuf) => {
    const p = execFileAsync('ffmpeg', [
        '-v', 'error', '-f', 'image2pipe', '-i', 'pipe:0',
        '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
    ], { encoding: 'buffer', maxBuffer: 10 * 1024 * 1024 });
    p.child.stdin.end(pngBuf);
    const { stdout } = await p;
    return stdout;
};

test('hasPngAlpha distinguishes RGBA / GA PNGs from RGB PNGs, JPEGs, and junk', async () => {
    const rgbaPng = await renderFfmpegImage(
        ['-f', 'lavfi', '-i', 'color=c=black@0.0:s=64x64,format=rgba'],
        ['-vcodec', 'png'],
    );
    const rgbPng = await renderFfmpegImage(
        ['-f', 'lavfi', '-i', 'color=c=0xc87850:s=64x64,format=rgb24'],
        ['-vcodec', 'png'],
    );
    const jpeg = await renderFfmpegImage(
        ['-f', 'lavfi', '-i', 'color=c=0xc87850:s=64x64,format=yuvj420p'],
        ['-vcodec', 'mjpeg'],
    );

    assert.equal(rgbaPng[25], 6, 'RGBA PNG should have colorType 6');
    assert.equal(rgbPng[25], 2, 'RGB PNG should have colorType 2');
    assert.equal(hasPngAlpha(rgbaPng), true);
    assert.equal(hasPngAlpha(rgbPng), false);
    assert.equal(hasPngAlpha(jpeg), false);
    assert.equal(hasPngAlpha(Buffer.alloc(10)), false);
    assert.equal(hasPngAlpha(null), false);

    // Synthetic Grayscale+Alpha header (colorType = 4)
    const gaPng = Buffer.from(rgbaPng);
    gaPng[25] = 4;
    assert.equal(hasPngAlpha(gaPng), true);
});

test('transparentFractionOf counts pixels with alpha < 128 accurately', () => {
    const total = 160 * 90;
    const raw = Buffer.alloc(total * 4);
    for (let i = 0; i < total; i += 1) {
        const off = i * 4;
        raw[off] = 200;
        raw[off + 1] = 120;
        raw[off + 2] = 80;
        // First half: alternating alpha=0 and alpha=127 (transparent); second half: 128 and 255 (opaque)
        raw[off + 3] = i < total / 2 ? (i % 2 === 0 ? 0 : 127) : (i % 2 === 0 ? 128 : 255);
    }
    const res = transparentFractionOf(raw);
    assert.equal(res.fraction, 0.5);
    assert.equal(res.isTransparent, true);
    assert.throws(() => transparentFractionOf(Buffer.alloc(16)), /Could not decode RGBA/);
});

test('measureTransparentImage detects genuine RGBA cutouts and rejects opaque images', async () => {
    // 100x100 transparent canvas with an opaque 50x50 warm orange subject square in center
    // Subject occupies 25% → transparent background occupies 75%.
    const cutoutPng = await renderFfmpegImage([
        '-f', 'lavfi', '-i', 'color=c=black@0.0:s=100x100,format=rgba',
        '-f', 'lavfi', '-i', 'color=c=0xc87850@1.0:s=50x50,format=rgba',
        '-filter_complex', '[0:v][1:v]overlay=25:25:format=rgb,format=rgba',
    ], ['-vcodec', 'png']);

    const check = await measureTransparentImage(cutoutPng);
    assert.equal(check.isTransparent, true);
    assert.ok(check.fraction >= 0.70 && check.fraction <= 0.80, `expected ~0.75 alpha, got ${check.fraction}`);

    const opaquePng = await renderFfmpegImage(
        ['-f', 'lavfi', '-i', 'color=c=0xc87850:s=100x100,format=rgb24'],
        ['-vcodec', 'png'],
    );
    const opaqueCheck = await measureTransparentImage(opaquePng);
    assert.equal(opaqueCheck.isTransparent, false);
    assert.equal(opaqueCheck.fraction, 0);

    // RGBA PNG whose pixels are all opaque (alpha=255)
    const opaqueRgba = await renderFfmpegImage(
        ['-f', 'lavfi', '-i', 'color=c=0xc87850@1.0:s=100x100,format=rgba'],
        ['-vcodec', 'png'],
    );
    const opaqueRgbaCheck = await measureTransparentImage(opaqueRgba);
    assert.equal(opaqueRgbaCheck.isTransparent, false);
    assert.equal(opaqueRgbaCheck.fraction, 0);
});

test('flattenTransparentToGreenScreen composites RGBA onto exact #00FF00 while preserving subject pixels', async () => {
    // 100x100 RGBA PNG: transparent border (75%) + opaque rgb(200,120,80) center square (25%)
    const cutoutPng = await renderFfmpegImage([
        '-f', 'lavfi', '-i', 'color=c=black@0.0:s=100x100,format=rgba',
        '-f', 'lavfi', '-i', 'color=c=0xc87850@1.0:s=50x50,format=rgba',
        '-filter_complex', '[0:v][1:v]overlay=25:25:format=rgb,format=rgba',
    ], ['-vcodec', 'png']);

    const flat = await flattenTransparentToGreenScreen(cutoutPng);
    assert.equal(hasPngAlpha(flat), false, 'flattened output must be opaque RGB PNG (colorType 2)');
    assert.equal(flat[25], 2);

    const greenCheck = await measureGreenScreenImage(flat);
    assert.equal(greenCheck.isGreenScreen, true);
    assert.ok(greenCheck.fraction >= 0.70 && greenCheck.fraction <= 0.80, `expected ~0.75 green, got ${greenCheck.fraction}`);

    // Verify exact pixel values: corner (5,5) == #00FF00, center (50,50) == (200,120,80)
    const rgb = await decodeRgb24(flat);
    const px = (x, y) => {
        const off = (y * 100 + x) * 3;
        return [rgb[off], rgb[off + 1], rgb[off + 2]];
    };
    assert.deepEqual(px(5, 5), [0, 255, 0], 'transparent background must flatten to exact #00FF00');
    assert.deepEqual(px(95, 95), [0, 255, 0], 'bottom-right background must flatten to exact #00FF00');
    assert.deepEqual(px(50, 50), [200, 120, 80], 'opaque subject pixels must remain untouched');
});

test('prepareCutoutStartFrame flattens transparent cutouts and passes opaque assets through untouched', async () => {
    const cutoutPng = await renderFfmpegImage([
        '-f', 'lavfi', '-i', 'color=c=black@0.0:s=80x80,format=rgba',
        '-f', 'lavfi', '-i', 'color=c=0x4466aa@1.0:s=40x40,format=rgba',
        '-filter_complex', '[0:v][1:v]overlay=20:20:format=auto,format=rgba',
    ], ['-vcodec', 'png']);

    const flattened = await prepareCutoutStartFrame(cutoutPng);
    assert.equal(flattened.flattened, true);
    assert.ok(flattened.transparentFraction >= 0.70);
    assert.equal(hasPngAlpha(flattened.buffer), false);
    const greenCheck = await measureGreenScreenImage(flattened.buffer);
    assert.equal(greenCheck.isGreenScreen, true);

    // Opaque JPEG fast-path (no FFmpeg spawn, exact buffer identity)
    const jpeg = await renderFfmpegImage(
        ['-f', 'lavfi', '-i', 'color=c=0x4466aa:s=80x80,format=yuvj420p'],
        ['-vcodec', 'mjpeg'],
    );
    const jpegRes = await prepareCutoutStartFrame(jpeg);
    assert.equal(jpegRes.flattened, false);
    assert.equal(jpegRes.transparentFraction, 0);
    assert.strictEqual(jpegRes.buffer, jpeg);

    // Opaque RGBA PNG (0% transparent) must NOT be flattened
    const opaqueRgba = await renderFfmpegImage(
        ['-f', 'lavfi', '-i', 'color=c=0x4466aa@1.0:s=80x80,format=rgba'],
        ['-vcodec', 'png'],
    );
    const opaqueRes = await prepareCutoutStartFrame(opaqueRgba);
    assert.equal(opaqueRes.flattened, false);
    assert.equal(opaqueRes.transparentFraction, 0);
    assert.strictEqual(opaqueRes.buffer, opaqueRgba);
});
