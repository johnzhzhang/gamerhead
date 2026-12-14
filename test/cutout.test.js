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
    computeLayout,
    buildFilterGraph,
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

test('buildFilterGraph uses supersampled soft-matte keying with anti-aliased edges (no hard binary staircase)', async () => {
    const geo = computeLayout({
        layout: 'classic-pip',
        targetRatio: '9:16',
        pipPlacement: 'bottom-left',
        gameplayWidth: 1080,
        gameplayHeight: 1920,
        streamerWidth: 720,
        streamerHeight: 1280,
    });
    const { graph } = buildFilterGraph({
        geo,
        duration: 1.0,
        gameplayHasAudio: false,
        streamerHasAudio: false,
        volumes: { gameplay: 0.3, streamer: 1.2 },
        keyed: true,
    });

    assert.match(graph, /extractplanes=r\+g\+b/, 'uses native C plane extraction for scale-invariant soft matte');
    assert.match(graph, /gblur=sigma=/, 'applies isotropic Gaussian feathering instead of square erosion');
    assert.match(graph, /despill=type=green/, 'applies full-res despill before downscaling');
    assert.match(graph, /alphamerge,scale=\d+:\d+:flags=lanczos/, 'downscales RGBA via Lanczos after keying for 2x supersampling');
    assert.doesNotMatch(graph, /\berosion\b/, 'must not use blocky square erosion at PiP size');

    // Pixel verification: render a diagonal warm orange circle on pure #00FF00 over a solid blue gameplay
    // frame through the exact buildFilterGraph string and verify:
    //   1. Background corner inside PiP box is cleanly keyed (blue gameplay shows through)
    //   2. Circle interior survives untouched (warm orange)
    //   3. Curved boundary produces smooth intermediate anti-aliased transition pixels (not 1-bit staircase)
    const { stdout: rawRgb } = await execFileAsync('ffmpeg', [
        '-v', 'error',
        '-f', 'lavfi', '-i', 'color=c=0x0000FF:s=1080x1920:r=30:d=1',
        '-f', 'lavfi', '-i',
        'color=c=0x00FF00:s=720x1280:r=30:d=1,format=rgb24,'
        + "geq=r='if(lt(hypot(X-360,Y-640),220),200,0)':g='if(lt(hypot(X-360,Y-640),220),120,255)':b='if(lt(hypot(X-360,Y-640),220),80,0)'",
        '-filter_complex', graph,
        '-map', '[vout]',
        '-frames:v', '1',
        '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
    ], { encoding: 'buffer', maxBuffer: 20 * 1024 * 1024 });

    const px = (x, y) => {
        const off = (Math.round(y) * 1080 + Math.round(x)) * 3;
        return [rawRgb[off], rawRgb[off + 1], rawRgb[off + 2]];
    };
    const box = geo.streamer;
    // Top-left corner inside PiP box (pure #00FF00 in source) → blue gameplay
    const corner = px(box.x + 8, box.y + 8);
    assert.ok(corner[2] > 220 && corner[0] < 20 && corner[1] < 20, `expected blue gameplay at corner, got ${corner}`);

    // Center of circle → warm orange (200, 120, 80)
    const center = px(box.x + box.w / 2, box.y + box.h / 2);
    assert.ok(center[0] > 180 && center[1] > 100 && center[1] < 140 && center[2] < 100, `expected orange center, got ${center}`);

    // Scan across 30 rows along the curved arc of the circle: must see smooth anti-aliased
    // intermediate blended pixels between orange (r~200,b~80) and blue (r~0,b~255), with ZERO green fringe.
    let blendedEdgePixels = 0;
    let greenFringePixels = 0;
    const startY = Math.round(box.y + box.h * 0.36);
    for (let dy = 0; dy < 30; dy += 1) {
        const scanY = startY + dy;
        for (let x = Math.round(box.x); x < Math.round(box.x + box.w); x += 1) {
            const [r, g, b] = px(x, scanY);
            if (g > 1.35 * Math.max(r, b) && g > 40) greenFringePixels += 1;
            if (r > 20 && r < 180 && b > 95 && b < 240) blendedEdgePixels += 1;
        }
    }
    assert.equal(greenFringePixels, 0, 'edge must have zero green fringe pixels');
    assert.ok(blendedEdgePixels >= 20, `expected smooth anti-aliased edge transition pixels along curve, got ${blendedEdgePixels}`);
});
