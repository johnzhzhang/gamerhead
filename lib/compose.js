/**
 * Server-side video composition — the ffmpeg counterpart of the browser's
 * `compositePipVideo` (utils/videoUtils.ts).
 *
 * Autopilot cannot use the browser path: a batch of N finished videos has to be
 * produced without a tab open, so the picture-in-picture composite moves into
 * ffmpeg. The geometry here is a deliberate 1:1 port of the Canvas maths so that
 * an Autopilot render and a Studio render of the same inputs look the same.
 *
 * Ported semantics, all verified against the browser source:
 *   - canvas is 1920x1080 (16:9) or 1080x1920 (9:16)
 *   - the gameplay layer is scaled "cover" and centred, then cropped by the canvas
 *   - classic-pip: streamer occupies 10% of the canvas area, 2% padding,
 *     20px rounded corners, 6px white stroke centred on the path
 *   - stacked: 30% width split (16:9) or 35% height split (9:16); the streamer
 *     covers its slot
 *   - output duration is the *gameplay* duration; the streamer does not loop and
 *     its last frame is held once it ends
 *   - audio is gameplay and streamer mixed at the caller's volumes
 *
 * Not ported: the drop shadow behind the PiP box (rgba(0,0,0,.5), blur 20).
 * ffmpeg has no cheap equivalent and it is barely visible over gameplay footage.
 */

import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';

const PIP_AREA_FRACTION = 0.1;         // browser: totalArea * 0.1 (framed webcam box)
const PIP_CUTOUT_AREA_FRACTION = 0.15; // cutout mode: ~45% of box is transparent, so 15% box ≈ 8% person
const PIP_PADDING_RATIO = 0.02;        // browser: width * 0.02
const PIP_CORNER_RADIUS = 20;     // browser: radius = 20
const PIP_BORDER_WIDTH = 6;       // browser: ctx.lineWidth = 6 (centred on path)
// The stroke is semi-transparent white. Opaque white read as a hard frame, worst
// on a light streamer background; must match PIP_BORDER_OPACITY in utils/videoUtils.ts.
const PIP_BORDER_OPACITY = 0.5;
const STACK_SPLIT_16_9 = 0.30;    // browser: width * 0.30
const STACK_SPLIT_9_16 = 0.35;    // browser: height * 0.35
const OUTPUT_FPS = 30;

// ── background removal (green-screen keying) ─────────────────────────────────
// The streamer can be composited as a cutout instead of a framed webcam box. No
// alpha route exists: the image model returns RGB PNG even when asked for
// transparency, and Omni/Veo output h264 yuv420p, so the only way is to generate
// the avatar on a flat green background and key it out here.
//
// Measured on real output: the key colour drifts a long way between generations
// (rgb(5,210,19) to rgb(55,174,77)), so a hard-coded 0x00FF00 does not key
// cleanly. The colour is sampled from the actual video instead.
// Keying uses a *ratio* test, not distance to a sampled colour.
//
// Measured on real generations: the green field is never flat — it carries the
// subject's lighting. One image ran from rgb(1,123,2) in a shadowed corner to
// rgb(80,221,76) at the top. chromakey measures distance to a single colour and
// leaves the far end of that ramp behind; an absolute "green leads by N" test
// fails at the dark end for the same reason. A ratio is scale-invariant.
//
// Sampling a key colour from the corners was unreliable for a second reason: with
// head-and-shoulders framing the subject fills the bottom of the frame, so the
// bottom corners are not background at all.
const KEY_GREEN_RATIO = 1.5;   // g must exceed 1.5x the larger of r and b
const KEY_GREEN_FLOOR = 28;    // ...and be bright enough for the ratio to mean anything
/** A green-screen frame is mostly background; below this it is not one. */
const MIN_GREEN_FRACTION = 0.25;
/** Minimum alpha<128 area for a native transparent cutout avatar (close-ups can be ~22-45%). */
const MIN_TRANSPARENT_FRACTION = 0.20;
/** Any PNG with >=1% transparent pixels must be flattened before video generation so Omni never turns alpha into black speckles. */
const FLATTEN_TRANSPARENT_MIN = 0.01;

// Edge choke, in pixels of alpha erosion applied at the source resolution.
//
// Needed because the model draws a dark contour between the subject and the green
// field. Measured on real output, that band runs 4-8px wide with a green ratio of
// 0.75-1.16 — it is neutral or warm dark, not green at all, so no colour test can
// separate it from the subject's own dark hair. Only a spatial operation can:
// shrink the kept region so the band goes with the background.
//
// Applied at the picture-in-picture size, after despill has taken care of the
// green end of the transition band. Measured on a real moving frame: the band held
// 121 greenish pixels inside the PiP box, despill leaves 0 at no extra cost, and
// three erosion passes take the neutral-dark end from 39 to 9.
const CUTOUT_EDGE_CHOKE = Math.max(0, Number(process.env.CUTOUT_EDGE_CHOKE ?? 3));

/**
 * Measure how much of a frame is green-dominant.
 *
 * Serves both as the compositor's gate ("is this actually a green-screen clip?")
 * and as the measurement the avatar validation step should use, so the two agree.
 * Deliberately global rather than corner-sampled: the subject's position moves
 * between generations, so no fixed region is reliably background.
 */
const SAMPLE_W = 160;
const SAMPLE_H = 90;

/** Share the pixel test between the file and buffer paths so they cannot drift. */
const greenFractionOf = (raw) => {
    const total = SAMPLE_W * SAMPLE_H;
    if (raw.length < total * 3) throw new Error('Could not decode a frame to measure');
    let green = 0;
    for (let i = 0; i < total; i += 1) {
        const r = raw[i * 3];
        const g = raw[i * 3 + 1];
        const b = raw[i * 3 + 2];
        if (g > KEY_GREEN_RATIO * Math.max(r, b) && g > KEY_GREEN_FLOOR) green += 1;
    }
    const fraction = green / total;
    return { fraction, isGreenScreen: fraction >= MIN_GREEN_FRACTION };
};

const measureGreenScreen = async (videoPath, { at = 0.5 } = {}) => greenFractionOf(
    await runBinary('ffmpeg', [
        '-v', 'error', '-ss', String(at), '-i', videoPath, '-frames:v', '1',
        '-vf', `scale=${SAMPLE_W}:${SAMPLE_H}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
    ])
);

/**
 * Multi-point green-screen integrity check across a video clip (start, midpoint,
 * and near-end). Catches mid-clip or extend-shot background drift that a single
 * 0.5s sample would miss (<150ms local FFmpeg, $0).
 */
const measureClipGreenScreen = async (videoPath, { duration = 0 } = {}) => {
    const dur = Number(duration) || 0;
    let points;
    if (dur > 2.0) {
        points = [0.4, Number((dur * 0.5).toFixed(2)), Number(Math.max(0.4, dur - 0.5).toFixed(2))];
    } else if (dur > 0.8) {
        points = [0.3, Number(Math.max(0.3, dur - 0.3).toFixed(2))];
    } else {
        points = [Math.min(0.2, Math.max(0, dur * 0.5))];
    }
    const uniquePoints = [...new Set(points)];
    const samples = await Promise.all(uniquePoints.map((at) => measureGreenScreen(videoPath, { at })));
    const fractions = samples.map((s) => s.fraction);
    const minFraction = fractions.length ? Math.min(...fractions) : 0;
    return {
        checked: true,
        isGreenScreen: minFraction >= MIN_GREEN_FRACTION,
        fraction: minFraction,
        minFraction,
        fractions,
    };
};

/**
 * Same measurement for an image held in memory.
 *
 * The avatar validation gate runs before anything is written to storage, so it
 * checks the bytes the model returned rather than a file on disk.
 */
const measureGreenScreenImage = async (buffer) => greenFractionOf(
    await runBinary('ffmpeg', [
        '-v', 'error', '-f', 'image2pipe', '-i', 'pipe:0',
        '-frames:v', '1', '-vf', `scale=${SAMPLE_W}:${SAMPLE_H}`,
        '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
    ], { stdin: buffer })
);

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Fast O(1) PNG header check for whether an image buffer can carry alpha
 * transparency (PNG colorType 4 = greyscale+alpha, 6 = RGBA, or indexed PNG
 * with a tRNS chunk). Returns false immediately for JPEG / opaque RGB PNGs.
 */
const hasPngAlpha = (buffer) => {
    if (!Buffer.isBuffer(buffer) || buffer.length < 26) return false;
    if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
    const colorType = buffer[25];
    if (colorType === 4 || colorType === 6) return true;
    if (colorType === 3) return buffer.includes(Buffer.from('tRNS'));
    return false;
};

/** Pure pixel test for alpha transparency fraction on a sampled RGBA frame. */
const transparentFractionOf = (raw) => {
    const total = SAMPLE_W * SAMPLE_H;
    if (raw.length < total * 4) throw new Error('Could not decode RGBA frame to measure transparency');
    let transparent = 0;
    for (let i = 0; i < total; i += 1) {
        if (raw[i * 4 + 3] < 128) transparent += 1;
    }
    const fraction = transparent / total;
    return { fraction, isTransparent: fraction >= MIN_TRANSPARENT_FRACTION };
};

/** Measure how much of an image buffer is transparent (alpha < 128). */
const measureTransparentImage = async (buffer) => {
    if (!hasPngAlpha(buffer)) return { fraction: 0, isTransparent: false };
    const raw = await runBinary('ffmpeg', [
        '-v', 'error', '-f', 'image2pipe', '-i', 'pipe:0',
        '-frames:v', '1', '-vf', `scale=${SAMPLE_W}:${SAMPLE_H}`,
        '-f', 'rawvideo', '-pix_fmt', 'rgba', '-',
    ], { stdin: buffer });
    return transparentFractionOf(raw);
};

/**
 * Composite a transparent RGBA PNG onto a mathematically uniform pure
 * chroma-key green (#00FF00) RGB PNG in one FFmpeg pass.
 *
 * Needed because Nano Banana 3 outputs native RGBA PNG cutouts, while video
 * models (Gemini Omni 1.2 Flash & Veo 3.1) output h264 yuv420p without alpha
 * and turn raw transparent pixels into noisy black speckles. Flattening onto
 * exact #00FF00 gives Omni a zero-gradient, zero-spill green screen while
 * keeping the user-facing avatar a crisp transparent cutout.
 */
const flattenTransparentToGreenScreen = async (buffer) => runBinary('ffmpeg', [
    '-v', 'error', '-f', 'image2pipe', '-i', 'pipe:0',
    '-frames:v', '1',
    '-filter_complex', 'format=rgba,split[fg][bg];[bg]lutrgb=r=0:g=255:b=0:a=255[green];[green][fg]overlay=0:0:format=rgb,format=rgb24',
    '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1',
], { stdin: buffer });

/**
 * Inspect a start-frame image buffer before sending it to a video model.
 * If it is a transparent PNG (>=1% transparent pixels), flatten it onto pure
 * #00FF00 so the video model preserves a clean chroma-key backdrop; opaque
 * images pass through untouched with zero FFmpeg overhead.
 */
const prepareCutoutStartFrame = async (buffer) => {
    if (!hasPngAlpha(buffer)) {
        return { buffer, flattened: false, transparentFraction: 0 };
    }
    const check = await measureTransparentImage(buffer);
    if (check.fraction < FLATTEN_TRANSPARENT_MIN) {
        return { buffer, flattened: false, transparentFraction: check.fraction };
    }
    const flatBuf = await flattenTransparentToGreenScreen(buffer);
    return { buffer: flatBuf, flattened: true, transparentFraction: check.fraction };
};


/** Canvas size for a target ratio. Mirrors the browser's 1080p reference. */
const canvasFor = (targetRatio) =>
    targetRatio === '9:16' ? { width: 1080, height: 1920 } : { width: 1920, height: 1080 };

/**
 * "Cover" fit: scale srcRatio to fill dstW x dstH, centred, overflow cropped.
 * Returns the draw box in canvas coordinates, exactly like ctx.drawImage would
 * receive it (offsets may be negative — that is the crop).
 */
const coverBox = (srcRatio, dstX, dstY, dstW, dstH) => {
    const dstRatio = dstW / dstH;
    if (srcRatio > dstRatio) {
        const h = dstH;
        const w = dstH * srcRatio;
        return { x: dstX + (dstW - w) / 2, y: dstY, w, h };
    }
    const w = dstW;
    const h = dstW / srcRatio;
    return { x: dstX, y: dstY + (dstH - h) / 2, w, h };
};

/**
 * Resolve every box needed to draw one frame.
 *
 * Pure function of the inputs, which is what makes the port testable: the same
 * numbers can be asserted here and observed in the rendered pixels.
 */
const computeLayout = ({
    layout,
    targetRatio,
    pipPlacement = 'bottom-left',
    stackedPlacement,
    gameplayWidth,
    gameplayHeight,
    streamerWidth,
    streamerHeight,
    removeBackground = false,
}) => {
    if (!gameplayWidth || !gameplayHeight) throw new Error('gameplay dimensions are required');
    if (!streamerWidth || !streamerHeight) throw new Error('streamer dimensions are required');

    const { width, height } = canvasFor(targetRatio);
    const bgRatio = gameplayWidth / gameplayHeight;
    const streamerRatio = streamerWidth / streamerHeight;

    // streamer-only never composites; the caller just concatenates the clips.
    if (layout === 'streamer-only') {
        return { width, height, layout, background: null, streamer: null };
    }

    if (layout === 'classic-pip') {
        // Background covers the whole canvas.
        const background = coverBox(bgRatio, 0, 0, width, height);

        // Framed PiP uses 10% of the canvas area with 2% padding on all sides.
        // Cutout mode uses 15% area (since ~45% of the frame is transparent) and
        // sits flush on the bottom edge for bottom placements so a waist-up
        // streamer rises naturally from the frame bottom instead of floating.
        const cutout = Boolean(removeBackground);
        const targetArea = width * height * (cutout ? PIP_CUTOUT_AREA_FRACTION : PIP_AREA_FRACTION);
        const pipW = Math.sqrt(targetArea * streamerRatio);
        const pipH = pipW / streamerRatio;
        const padding = width * PIP_PADDING_RATIO;
        const bottomY = cutout ? height - pipH : height - pipH - padding;

        let x;
        let y;
        switch (pipPlacement) {
            case 'top-left':     x = padding;                  y = padding;  break;
            case 'top-right':    x = width - pipW - padding;   y = padding;  break;
            case 'bottom-right': x = width - pipW - padding;   y = bottomY;  break;
            case 'bottom-left':
            default:             x = padding;                  y = bottomY;  break;
        }

        return {
            width, height, layout,
            background,
            streamer: { x, y, w: pipW, h: pipH, fit: 'stretch', rounded: !cutout },
        };
    }

    if (layout === 'stacked') {
        if (targetRatio === '9:16') {
            const split = height * STACK_SPLIT_9_16;
            const streamerTop = stackedPlacement === 'top';
            const slot = { x: 0, y: streamerTop ? 0 : height - split, w: width, h: split };
            const gameArea = { x: 0, y: streamerTop ? split : 0, w: width, h: height - split };
            return {
                width, height, layout,
                background: coverBox(bgRatio, gameArea.x, gameArea.y, gameArea.w, gameArea.h),
                streamer: { ...slot, fit: 'cover', rounded: false, streamerRatio },
            };
        }

        const split = width * STACK_SPLIT_16_9;
        const streamerLeft = stackedPlacement === 'left';
        const slot = { x: streamerLeft ? 0 : width - split, y: 0, w: split, h: height };
        const gameArea = { x: streamerLeft ? split : 0, y: 0, w: width - split, h: height };
        return {
            width, height, layout,
            background: coverBox(bgRatio, gameArea.x, gameArea.y, gameArea.w, gameArea.h),
            streamer: { ...slot, fit: 'cover', rounded: false, streamerRatio },
        };
    }

    throw new Error(`Unsupported layout: ${layout}`);
};

// ── ffprobe helpers ──────────────────────────────────────────────────────────

/** Like run(), but returns raw stdout bytes — used for pixel sampling. */
const runBinary = (bin, args, { stdin = null } = {}) => new Promise((resolve, reject) => {
    const p = spawn(bin, args);
    if (stdin) {
        p.stdin.on('error', () => {});   // ffmpeg may close early once it has a frame
        p.stdin.end(stdin);
    }
    const out = [];
    let err = '';
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('error', reject);
    p.on('close', (code) => (code === 0
        ? resolve(Buffer.concat(out))
        : reject(new Error(`${path.basename(bin)} exited ${code}: ${err.slice(-800)}`))));
});

const run = (bin, args, { capture = true } = {}) => new Promise((resolve, reject) => {
    const p = spawn(bin, args);
    let out = '';
    let err = '';
    if (capture) {
        p.stdout.on('data', (d) => { out += d.toString(); });
        p.stderr.on('data', (d) => { err += d.toString(); });
    }
    p.on('error', reject);
    p.on('close', (code) => {
        if (code === 0) return resolve(out);
        reject(new Error(`${path.basename(bin)} exited ${code}: ${(err || out).slice(-1500)}`));
    });
});

/** Dimensions, duration and audio presence of a media file. */
const probeMedia = async (file) => {
    const raw = await run('ffprobe', [
        '-v', 'error', '-show_entries',
        'stream=codec_type,width,height:format=duration',
        '-of', 'json', file,
    ]);
    const data = JSON.parse(raw);
    const video = (data.streams || []).find((s) => s.codec_type === 'video');
    if (!video) throw new Error(`No video stream in ${path.basename(file)}`);
    return {
        width: Number(video.width),
        height: Number(video.height),
        duration: Number(data.format?.duration) || 0,
        hasAudio: (data.streams || []).some((s) => s.codec_type === 'audio'),
    };
};

// ── filter graph ─────────────────────────────────────────────────────────────

/**
 * A source that evaluates `filters` on a single frame and then repeats it.
 *
 * The rounded-corner mask and the white stroke never change, but expressing them
 * with geq on a full-length source made ffmpeg re-evaluate the expression for every
 * pixel of every frame. Measured on a 31 s 9:16 composite on 2 vCPU, those two geq
 * passes were 84 of 102 seconds — the stroke alone was 63. Rendering each once and
 * looping it is pixel-identical (PSNR inf across all 941 frames) and took the same
 * composite from 100.9 s to 10.5 s.
 */
const staticFrame = (w, h, color, filters, duration) =>
    `color=c=${color}:s=${w}x${h}:r=${OUTPUT_FPS}:d=1,trim=end_frame=1,${filters},`
    + `loop=loop=-1:size=1,setpts=N/${OUTPUT_FPS}/TB,trim=duration=${duration.toFixed(3)}`;

/**
 * Escape a path for use as a filter option inside a filtergraph script. The
 * graph is read by ffmpeg's own parser, so only its metacharacters matter.
 */
const escapeFilterPath = (p) => String(p)
    .replace(/\\/g, '/')
    .replace(/'/g, "\\'")
    .replace(/:/g, '\\:');


/**
 * geq alpha expression for a rounded rectangle of w x h with corner radius r.
 * Commas are escaped for ffmpeg's option parser (the graph goes through
 * -filter_complex_script, so no shell escaping is involved).
 */
const roundedAlphaExpr = (w, h, r) => {
    const dx = `max(0\\,max(${r}-X\\,X-${w - 1 - r}))`;
    const dy = `max(0\\,max(${r}-Y\\,Y-${h - 1 - r}))`;
    return `if(lte(hypot(${dx}\\,${dy})\\,${r})\\,255\\,0)`;
};

/**
 * geq alpha for the white stroke: inside the outer rounded rect but outside the
 * inset one. The browser strokes 6px centred on the path, so the ring spans 3px
 * either side; reproducing that keeps the outer bounding box identical.
 */
const ringAlphaExpr = (w, h, r, bw, opacity = 1) => {
    const half = bw / 2;
    const outer = `lte(hypot(max(0\\,max(${r}-X\\,X-${w - 1 - r}))\\,max(0\\,max(${r}-Y\\,Y-${h - 1 - r})))\\,${r})`;
    const iw = w - bw;
    const ih = h - bw;
    const ir = Math.max(1, r - half);
    const ix = `(X-${half})`;
    const iy = `(Y-${half})`;
    const insideInnerBox = `gte(${ix}\\,0)*gte(${iy}\\,0)*lte(${ix}\\,${iw - 1})*lte(${iy}\\,${ih - 1})`;
    const innerRound = `lte(hypot(max(0\\,max(${ir}-${ix}\\,${ix}-${iw - 1 - ir}))\\,max(0\\,max(${ir}-${iy}\\,${iy}-${ih - 1 - ir})))\\,${ir})`;
    const a = Math.round(255 * Math.min(1, Math.max(0, opacity)));
    return `if(${outer}*(1-(${insideInnerBox}*${innerRound}))\\,${a}\\,0)`;
};

const r0 = (n) => Math.round(n);

/**
 * Build the filter_complex for one composite.
 *
 * Input 0 is the gameplay, input 1 the streamer. The canvas is a black colour
 * source so that a background which does not cover the whole frame (stacked)
 * letterboxes to black exactly like the Canvas version, and so that negative
 * draw offsets (cover crop) work through overlay.
 */
const buildFilterGraph = ({
    geo, duration, gameplayHasAudio, streamerHasAudio, volumes, keyed = false, subtitlesPath = null,
}) => {
    const { width, height, background, streamer } = geo;
    const chains = [];

    chains.push(`color=c=black:s=${width}x${height}:r=${OUTPUT_FPS}:d=${duration.toFixed(3)}[canvas]`);

    // Gameplay layer.
    chains.push(`[0:v]scale=${r0(background.w)}:${r0(background.h)},setsar=1[bgscaled]`);
    chains.push(`[canvas][bgscaled]overlay=x=${r0(background.x)}:y=${r0(background.y)}:eof_action=pass[bg]`);

    // Streamer layer. When the streamer finishes before the gameplay, tpad holds
    // its last frame for the rest of the video instead of blanking the slot: the
    // script is fitted to the gameplay but can only come in 4/6/8 s steps, so up to
    // ~1.5 s of tail is normal, and a black box (or the streamer vanishing in cutout
    // mode) reads as a glitch. The wizard does the same by drawing the ended video,
    // which keeps showing its final frame.
    const hold = `tpad=stop_mode=clone:stop_duration=${duration.toFixed(3)}`;
    const sw = r0(streamer.w);
    const sh = r0(streamer.h);
    if (streamer.fit === 'cover') {
        const box = coverBox(streamer.streamerRatio, 0, 0, streamer.w, streamer.h);
        chains.push(
            `[1:v]scale=${r0(box.w)}:${r0(box.h)},setsar=1,`
            + `crop=${sw}:${sh}:${r0(-(box.x))}:${r0(-(box.y))},`
            + `${hold}[st]`
        );
        chains.push(`[bg][st]overlay=x=${r0(streamer.x)}:y=${r0(streamer.y)}:eof_action=pass[vout]`);
    } else if (keyed) {
        // Cutout mode: supersampled soft-matte chroma key so the streamer sits
        // cleanly over gameplay with smooth anti-aliased hair/clothing edges and
        // zero webcam frame.
        //
        // Why key at native/2x resolution with a continuous soft alpha ramp
        // instead of binary 0/255 geq + square erosion at PiP size:
        //   1. Binary 0/255 alpha + 3x3 square erosion at 342x607 turns every
        //      curved hair/shoulder boundary into visible staircase aliasing ("毛刺").
        //   2. Keying at native 720p (capped at 2x PiP for 4K inputs) with a
        //      continuous scale-invariant ratio ramp (1.07..1.45) + isotropic
        //      Gaussian matte choke (`gblur` + `lut`) + full-res `despill`, then
        //      downscaling RGBA via Lanczos gives 2x supersampled anti-aliasing
        //      with zero green fringe, zero dark halo, and near-identical CPU cost.
        //   3. Placing `tpad` after `scale` clones the already-keyed PiP frame
        //      for tail holds without re-keying at full resolution.
        const maxKeyW = sw * 2;
        const maxKeyH = sh * 2;
        const capW = Math.round(sw * 2.5);
        const capH = Math.round(sh * 2.5);
        const matteRefine = CUTOUT_EDGE_CHOKE > 0
            ? (() => {
                const c = Math.min(CUTOUT_EDGE_CHOKE, 6);
                const sigma = (0.6 + c * 0.2).toFixed(2);
                const offset = Math.round(40 + c * 20);
                const slope = (255 / Math.max(40, 220 - offset)).toFixed(2);
                return `gblur=sigma=${sigma},lut=y='clip((val-${offset})*${slope},0,255)'`;
            })()
            : 'gblur=sigma=0.60';
        chains.push(
            `[1:v]scale='if(gt(iw,${capW}),${maxKeyW},iw)':'if(gt(ih,${capH}),${maxKeyH},ih)':flags=lanczos,`
            + `format=gbrp,split=2[rgb1][rgb2];`
            + `[rgb1]extractplanes=r+g+b[kr][kg][kb];`
            + `[kr][kb]blend=all_mode=lighten[km];`
            + `[kg][km]blend=all_expr='if(lte(A,${KEY_GREEN_FLOOR}),255,clip(255*(1.45*B-A)/max(0.38*B,22),0,255))'[raw_a];`
            + `[raw_a]${matteRefine}[soft_a];`
            + `[rgb2]format=rgba,despill=type=green:mix=1.0:expand=0[desp];`
            + `[desp][soft_a]alphamerge,scale=${sw}:${sh}:flags=lanczos,setsar=1,${hold}[st]`
        );
        chains.push(`[bg][st]overlay=x=${r0(streamer.x)}:y=${r0(streamer.y)}:eof_action=pass[vout]`);
    } else {
        // The corner mask and the stroke are constant, so each is rendered once and
        // looped (see staticFrame) instead of re-evaluated per frame.
        chains.push(
            staticFrame(sw, sh, 'black',
                `format=gray,geq=lum='${roundedAlphaExpr(sw, sh, PIP_CORNER_RADIUS)}'`, duration)
            + '[mask]'
        );
        chains.push(
            `[1:v]scale=${sw}:${sh},setsar=1,`
            + `${hold},format=rgba[sv]`
        );
        chains.push('[sv][mask]alphamerge[st]');
        chains.push(`[bg][st]overlay=x=${r0(streamer.x)}:y=${r0(streamer.y)}:eof_action=pass[withpip]`);
        chains.push(
            staticFrame(sw, sh, 'white',
                `format=rgba,geq=r='255':g='255':b='255':a='${ringAlphaExpr(sw, sh, PIP_CORNER_RADIUS, PIP_BORDER_WIDTH, PIP_BORDER_OPACITY)}'`,
                duration)
            + '[ring]'
        );
        chains.push(`[withpip][ring]overlay=x=${r0(streamer.x)}:y=${r0(streamer.y)}:eof_action=pass[vout]`);
    }

    // Subtitles go on the finished frame, after every layer is in place — the same
    // as the wizard, which burns them onto the composited mix. They used to be burned
    // onto the streamer track and then shrunk with it into the picture-in-picture
    // box, which left a paragraph of small type squeezed into a 342 px window.
    if (subtitlesPath) {
        const last = chains.length - 1;
        chains[last] = chains[last].replace(/\[vout\]$/, '[vframe]');
        chains.push(`[vframe]ass=filename='${escapeFilterPath(subtitlesPath)}'[vout]`);
    }

    // Audio: broadcast voice leveling (dynaudnorm with -30.5 dB noise floor so
    // trailing silence is never amplified) + sidechain gameplay ducking whenever
    // both tracks are active, so spoken commentary stays crystal clear over loud
    // game BGM and game audio swells smoothly back up during pauses/tails.
    let audioLabel = null;
    const gv = Number.isFinite(volumes?.gameplay) ? volumes.gameplay : 1;
    const sv = Number.isFinite(volumes?.streamer) ? volumes.streamer : 1;
    const durStr = duration.toFixed(3);
    const voiceNorm = 'dynaudnorm=f=150:g=15:p=0.85:m=4:t=0.03';
    if (gameplayHasAudio && streamerHasAudio) {
        if (gv > 0 && sv > 0) {
            chains.push(`[0:a]aresample=48000,aformat=channel_layouts=stereo,volume=${gv},atrim=0:${durStr}[a0_raw]`);
            chains.push(`[1:a]aresample=48000,aformat=channel_layouts=stereo,${voiceNorm},volume=${sv},apad,atrim=0:${durStr},asplit=2[a1_mix][a1_sc]`);
            chains.push(`[a0_raw][a1_sc]sidechaincompress=threshold=0.04:ratio=4:attack=35:release=350:makeup=1[a0_duck]`);
            chains.push(`[a0_duck][a1_mix]amix=inputs=2:duration=first:dropout_transition=0,alimiter=limit=0.95[aout]`);
        } else {
            chains.push(`[0:a]volume=${gv}[a0]`);
            chains.push(`[1:a]${voiceNorm},volume=${sv},apad,atrim=0:${durStr}[a1]`);
            chains.push(`[a0][a1]amix=inputs=2:duration=first:dropout_transition=0,alimiter=limit=0.95[aout]`);
        }
        audioLabel = '[aout]';
    } else if (gameplayHasAudio) {
        chains.push(`[0:a]volume=${gv}[aout]`);
        audioLabel = '[aout]';
    } else if (streamerHasAudio) {
        chains.push(`[1:a]${voiceNorm},volume=${sv},apad,atrim=0:${durStr},alimiter=limit=0.95[aout]`);
        audioLabel = '[aout]';
    }

    return { graph: chains.join(';\n'), audioLabel };
};

/**
 * Composite a streamer track over gameplay footage.
 *
 * `streamerPath` is the already-concatenated streamer video (the Autopilot
 * pipeline stitches the clips first, reusing the existing concat path).
 */
const composeVideo = async ({
    gameplayPath,
    streamerPath,
    outputPath,
    layout,
    targetRatio,
    pipPlacement,
    stackedPlacement,
    volumes = { gameplay: 1, streamer: 1 },
    removeBackground = false,
    // Optional subtitles, burned onto the full frame in the same encode. Called with
    // the output canvas size and the streamer's box, and must return ASS content.
    subtitlesAss = null,
    onProgress,
}) => {
    const [gameplay, streamerMeta] = await Promise.all([
        probeMedia(gameplayPath),
        probeMedia(streamerPath),
    ]);

    const geo = computeLayout({
        layout,
        targetRatio,
        pipPlacement,
        stackedPlacement,
        gameplayWidth: gameplay.width,
        gameplayHeight: gameplay.height,
        streamerWidth: streamerMeta.width,
        streamerHeight: streamerMeta.height,
        removeBackground: Boolean(removeBackground),
    });

    if (!geo.streamer) {
        throw new Error('composeVideo does not handle streamer-only; concatenate the clips instead');
    }

    // Browser semantics: recording stops when the gameplay ends.
    const duration = gameplay.duration;
    if (!(duration > 0)) throw new Error('Could not determine the gameplay duration');

    // Cutout mode keys the streamer's own background out. The colour is sampled
    // from the clip rather than assumed: measured output drifts between
    // rgb(5,210,19) and rgb(55,174,77), and a hard-coded green does not key it.
    let keySample = null;
    if (removeBackground && geo.layout === 'classic-pip') {
        keySample = await measureClipGreenScreen(streamerPath, {
            duration: streamerMeta.duration,
        });
        if (!keySample.isGreenScreen) {
            throw new Error(
                'Background removal needs a green-screen streamer clip, but only '
                + `${(keySample.fraction * 100).toFixed(1)}% of the frame is green. `
                + 'Regenerate the avatar with background removal enabled.'
            );
        }
    }

    let subtitlesPath = null;
    if (typeof subtitlesAss === 'function') {
        subtitlesPath = path.join(
            os.tmpdir(),
            `gh-subs-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.ass`
        );
        // The streamer's box is passed so captions can keep clear of it.
        fs.writeFileSync(subtitlesPath, subtitlesAss({ width: geo.width, height: geo.height, avoid: geo.streamer }), 'utf8');
    }

    const { graph, audioLabel } = buildFilterGraph({
        geo,
        keyed: Boolean(keySample),
        duration,
        gameplayHasAudio: gameplay.hasAudio,
        streamerHasAudio: streamerMeta.hasAudio,
        volumes,
        subtitlesPath,
    });

    // Pass the filtergraph inline (-filter_complex) rather than via
    // -filter_complex_script, which was removed in FFmpeg 8; the graph is ~1–2 KB
    // and works identically across FFmpeg 5.1 (Cloud Run) through FFmpeg 8+.
    const args = [
        '-hide_banner', '-y',
        '-i', gameplayPath,
        '-i', streamerPath,
        '-filter_complex', graph,
        '-map', '[vout]',
    ];
    if (audioLabel) args.push('-map', audioLabel, '-c:a', 'aac', '-b:a', '192k');
    else args.push('-an');
    args.push(
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
        '-pix_fmt', 'yuv420p', '-r', String(OUTPUT_FPS),
        '-t', duration.toFixed(3),
        '-movflags', '+faststart',
        outputPath
    );

    try {
        if (onProgress) onProgress('compositing');
        await run('ffmpeg', args);
    } finally {
        if (subtitlesPath) fs.unlink(subtitlesPath, () => {});
    }

    const result = await probeMedia(outputPath);

    // Validation gate: the composite must match the canvas and the gameplay length.
    if (result.width !== geo.width || result.height !== geo.height) {
        throw new Error(
            `Composite has wrong dimensions: ${result.width}x${result.height}, expected ${geo.width}x${geo.height}`
        );
    }
    if (Math.abs(result.duration - duration) > 0.5) {
        throw new Error(
            `Composite duration ${result.duration.toFixed(2)}s does not match gameplay ${duration.toFixed(2)}s`
        );
    }
    if (audioLabel && !result.hasAudio) throw new Error('Composite lost its audio track');

    return { ...result, geometry: geo, key: keySample };
};

// ── clip stream inspection, safe concat & extend tail slicing (v1.8) ─────────

const parseFrameRate = (rate) => {
    const s = String(rate || '').trim();
    if (!s || s === '0/0') return 0;
    const parts = s.split('/');
    if (parts.length === 2) {
        const num = Number(parts[0]);
        const den = Number(parts[1]);
        return den > 0 ? Number((num / den).toFixed(3)) : 0;
    }
    return Number(Number(s).toFixed(3)) || 0;
};

/** Inspect video & audio stream parameters for concat compatibility / extend slicing. */
const probeClipStreams = async (file) => {
    const raw = await run('ffprobe', [
        '-v', 'error', '-show_entries',
        'stream=codec_type,codec_name,profile,level,width,height,r_frame_rate,pix_fmt,time_base,sample_rate,channels,duration:stream_tags=encoder:format=duration',
        '-of', 'json', file,
    ]);
    const data = JSON.parse(raw);
    const streams = data.streams || [];
    const video = streams.find((s) => s.codec_type === 'video');
    const audio = streams.find((s) => s.codec_type === 'audio');
    if (!video) throw new Error(`No video stream in ${path.basename(file)}`);
    return {
        videoCodec: String(video.codec_name || ''),
        videoProfile: String(video.profile || ''),
        videoLevel: Number(video.level) || 0,
        videoTimeBase: String(video.time_base || ''),
        videoEncoder: String(video.tags?.encoder || ''),
        width: Number(video.width) || 0,
        height: Number(video.height) || 0,
        fps: parseFrameRate(video.r_frame_rate),
        pixFmt: String(video.pix_fmt || ''),
        videoDuration: Number(video.duration) || Number(data.format?.duration) || 0,
        duration: Number(data.format?.duration) || Number(video.duration) || 0,
        hasAudio: Boolean(audio),
        audioCodec: audio ? String(audio.codec_name || '') : '',
        audioTimeBase: audio ? String(audio.time_base || '') : '',
        sampleRate: audio ? Number(audio.sample_rate) || 0 : 0,
        channels: audio ? Number(audio.channels) || 0 : 0,
    };
};

/**
 * Pure check for whether clips can be safely joined with zero-loss `-c copy`.
 *
 * MP4 `-f concat -c copy` requires matching codecs, geometry, fps, pixel
 * format, profile/level, encoder extradata, AND stream `time_base` (mixing
 * Omni's `1/90000` with libx264's `1/12288` triggers Non-monotonic DTS and
 * freezes video playback across the mismatched clips).
 */
const areClipsConcatCompatible = (probes = []) => {
    if (!Array.isArray(probes) || probes.length <= 1) {
        return { compatible: true, reason: '' };
    }
    const base = probes[0];
    for (let i = 1; i < probes.length; i += 1) {
        const cur = probes[i];
        if (cur.videoCodec !== base.videoCodec) {
            return { compatible: false, reason: `video codec mismatch (${base.videoCodec} vs ${cur.videoCodec})` };
        }
        if (cur.width !== base.width || cur.height !== base.height) {
            return { compatible: false, reason: `resolution mismatch (${base.width}x${base.height} vs ${cur.width}x${cur.height})` };
        }
        if (Math.abs((cur.fps || 0) - (base.fps || 0)) > 0.1) {
            return { compatible: false, reason: `fps mismatch (${base.fps} vs ${cur.fps})` };
        }
        if (cur.pixFmt && base.pixFmt && cur.pixFmt !== base.pixFmt) {
            return { compatible: false, reason: `pixel format mismatch (${base.pixFmt} vs ${cur.pixFmt})` };
        }
        if (cur.videoTimeBase && base.videoTimeBase && cur.videoTimeBase !== base.videoTimeBase) {
            return { compatible: false, reason: `video time_base mismatch (${base.videoTimeBase} vs ${cur.videoTimeBase})` };
        }
        if (cur.videoProfile && base.videoProfile && cur.videoProfile !== base.videoProfile) {
            return { compatible: false, reason: `video profile mismatch (${base.videoProfile} vs ${cur.videoProfile})` };
        }
        if (cur.videoLevel && base.videoLevel && cur.videoLevel !== base.videoLevel) {
            return { compatible: false, reason: `video level mismatch (${base.videoLevel} vs ${cur.videoLevel})` };
        }
        if ((cur.videoEncoder || '') !== (base.videoEncoder || '')) {
            return {
                compatible: false,
                reason: `video encoder mismatch (${base.videoEncoder || 'native'} vs ${cur.videoEncoder || 'native'})`,
            };
        }
        if (Boolean(cur.hasAudio) !== Boolean(base.hasAudio)) {
            return { compatible: false, reason: `audio stream presence mismatch at clip ${i}` };
        }
        if (base.hasAudio) {
            if (cur.audioCodec !== base.audioCodec) {
                return { compatible: false, reason: `audio codec mismatch (${base.audioCodec} vs ${cur.audioCodec})` };
            }
            if (cur.audioTimeBase && base.audioTimeBase && cur.audioTimeBase !== base.audioTimeBase) {
                return { compatible: false, reason: `audio time_base mismatch (${base.audioTimeBase} vs ${cur.audioTimeBase})` };
            }
            if (cur.sampleRate !== base.sampleRate || cur.channels !== base.channels) {
                return {
                    compatible: false,
                    reason: `audio format mismatch (${base.sampleRate}Hz/${base.channels}ch vs ${cur.sampleRate}Hz/${cur.channels}ch)`,
                };
            }
        }
    }
    return { compatible: true, reason: '' };
};

/**
 * Concatenate clips using zero-loss stream copy when homogeneous, or automatic
 * filter-graph normalization when clips differ (e.g. Omni 1.2 + Veo 3.1 mixed).
 */
const concatClipsSafely = async (clipPaths, outPath, tmpDir, { log = console } = {}) => {
    if (!clipPaths.length) throw new Error('No clips to concatenate');
    if (clipPaths.length === 1) {
        await run('ffmpeg', ['-hide_banner', '-y', '-i', clipPaths[0], '-c', 'copy', outPath]);
        return { mode: 'single', reason: '' };
    }

    const probes = await Promise.all(clipPaths.map((p) => probeClipStreams(p)));
    const check = areClipsConcatCompatible(probes);
    if (check.compatible) {
        const listPath = path.join(tmpDir, `filelist-${Date.now()}.txt`);
        fs.writeFileSync(listPath, clipPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n'));
        try {
            await run('ffmpeg', [
                '-hide_banner', '-f', 'concat', '-safe', '0', '-i', listPath, '-c', 'copy', '-y', outPath,
            ]);
            return { mode: 'copy', reason: '' };
        } finally {
            fs.unlink(listPath, () => {});
        }
    }

    log.warn?.(`[Concat] Heterogeneous clips detected (${check.reason}); normalizing via re-encode`);
    const targetW = probes[0].width || 1280;
    const targetH = probes[0].height || 720;
    const targetFps = probes[0].fps > 0 ? Math.round(probes[0].fps) : 24;
    const anyAudio = probes.some((p) => p.hasAudio);

    const args = ['-hide_banner', '-y'];
    for (const p of clipPaths) args.push('-i', p);

    const filters = [];
    const concatInputs = [];
    for (let i = 0; i < clipPaths.length; i += 1) {
        const p = probes[i];
        filters.push(
            `[${i}:v]scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease,`
            + `pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2:black,`
            + `fps=${targetFps},format=yuv420p,setsar=1,setpts=PTS-STARTPTS[v${i}]`
        );
        if (anyAudio) {
            if (p.hasAudio) {
                filters.push(
                    `[${i}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,`
                    + `asetpts=PTS-STARTPTS[a${i}]`
                );
            } else {
                const dur = Math.max(0.1, p.duration || 1).toFixed(3);
                filters.push(
                    `anullsrc=channel_layout=stereo:sample_rate=48000:d=${dur},asetpts=PTS-STARTPTS[a${i}]`
                );
            }
            concatInputs.push(`[v${i}][a${i}]`);
        } else {
            concatInputs.push(`[v${i}]`);
        }
    }

    if (anyAudio) {
        filters.push(`${concatInputs.join('')}concat=n=${clipPaths.length}:v=1:a=1[vout][aout]`);
    } else {
        filters.push(`${concatInputs.join('')}concat=n=${clipPaths.length}:v=1:a=0[vout]`);
    }

    args.push('-filter_complex', filters.join(';'), '-map', '[vout]');
    if (anyAudio) args.push('-map', '[aout]', '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '128k');
    else args.push('-an');

    args.push(
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18',
        '-pix_fmt', 'yuv420p', '-r', String(targetFps),
        '-movflags', '+faststart',
        outPath
    );

    await run('ffmpeg', args);
    return { mode: 'reencode', reason: check.reason };
};

/**
 * Slice the newly generated tail starting at `startSecs` from an Omni 1.2
 * `extend` output (which concatenates input + extension). Uses frame-accurate
 * lightweight re-encoding so cuts never snap to mid-extension keyframes and
 * stream parameters stay identical to Omni 1.2 (24fps h264 + 48kHz stereo AAC).
 */
const sliceVideoTail = async (inputPath, startSecs, outPath, { fps = 24 } = {}) => {
    const start = Math.max(0, Number(startSecs) || 0);
    await run('ffmpeg', [
        '-hide_banner', '-y',
        '-ss', start.toFixed(3),
        '-i', inputPath,
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18',
        '-r', String(fps), '-pix_fmt', 'yuv420p',
        '-video_track_timescale', '90000',
        '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '128k',
        '-movflags', '+faststart',
        outPath,
    ]);
    return probeClipStreams(outPath);
};

export const constants = {
    PIP_AREA_FRACTION,
    PIP_CUTOUT_AREA_FRACTION,
    PIP_PADDING_RATIO,
    PIP_CORNER_RADIUS,
    PIP_BORDER_WIDTH,
    PIP_BORDER_OPACITY,
    STACK_SPLIT_16_9,
    STACK_SPLIT_9_16,
    OUTPUT_FPS,
    CUTOUT_EDGE_CHOKE,
};

export {
    canvasFor,
    coverBox,
    computeLayout,
    probeMedia,
    probeClipStreams,
    areClipsConcatCompatible,
    concatClipsSafely,
    sliceVideoTail,
    buildFilterGraph,
    composeVideo,
    // Exported so the avatar validation gate, per-clip QC, and video start-frame
    // preparation apply the exact same measurements and #00FF00 flattening the compositor uses.
    measureGreenScreen,
    measureClipGreenScreen,
    measureGreenScreenImage,
    hasPngAlpha,
    transparentFractionOf,
    measureTransparentImage,
    flattenTransparentToGreenScreen,
    prepareCutoutStartFrame,
};
