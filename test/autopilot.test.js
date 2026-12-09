/**
 * Tests for lib/autopilot.js — upload validation and cost policy.
 *
 * These are the checks that guard a signed-URL upload. Once the URL is issued the
 * object reaches the bucket without passing through any application code, so a
 * gap here cannot be caught later.
 *
 * Run: npm test
 */

import test from 'node:test';
import assert from 'node:assert';

import {
    ALLOWED_GAMEPLAY_MIME,
    ALLOWED_IMAGE_MIME,
    IMAGE_UPLOAD_MAX_BYTES,
    extFromImageMime,
    validateImageUploadRequest,
    attachmentDisposition,
    extFromMime,
    veoBudgetFor,
    validateUploadRequest,
    parseOwnBucketUri,
} from '../lib/autopilot.js';

const MAX = 250 * 1024 * 1024;
const opts = { maxBytes: MAX };

// ── upload validation ────────────────────────────────────────────────────────

test('accepts every allowed gameplay container', () => {
    for (const mime of ALLOWED_GAMEPLAY_MIME) {
        const r = validateUploadRequest({ contentType: mime, sizeBytes: 1024 }, opts);
        assert.strictEqual(r.ok, true, `${mime} should be accepted`);
        assert.ok(r.ext, `${mime} should map to an extension`);
    }
});

test('rejects a non-video content type', () => {
    const r = validateUploadRequest({ contentType: 'application/zip', sizeBytes: 1024 }, opts);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.status, 400);
    assert.match(r.error, /Unsupported gameplay type/);
});

test('rejects a missing content type', () => {
    for (const body of [{}, { sizeBytes: 10 }, { contentType: '', sizeBytes: 10 }, { contentType: 42, sizeBytes: 10 }]) {
        const r = validateUploadRequest(body, opts);
        assert.strictEqual(r.ok, false);
        assert.strictEqual(r.status, 400);
        assert.match(r.error, /contentType is required/);
    }
});

test('rejects a non-positive or unparsable size', () => {
    for (const size of [undefined, null, 0, -1, 'abc', NaN, Infinity]) {
        const r = validateUploadRequest({ contentType: 'video/mp4', sizeBytes: size }, opts);
        assert.strictEqual(r.ok, false, `size ${String(size)} should be rejected`);
        assert.strictEqual(r.status, 400);
        assert.match(r.error, /positive number/);
    }
});

test('accepts a file exactly on the limit and rejects one byte over', () => {
    const atLimit = validateUploadRequest({ contentType: 'video/mp4', sizeBytes: MAX }, opts);
    assert.strictEqual(atLimit.ok, true, 'a file exactly at the limit is fine');

    const over = validateUploadRequest({ contentType: 'video/mp4', sizeBytes: MAX + 1 }, opts);
    assert.strictEqual(over.ok, false);
    assert.strictEqual(over.status, 413);
    assert.match(over.error, /over the 250 MB limit/);
});

test('the size limit sits far above the Cloud Run request cap', () => {
    // The whole reason for signed-URL uploads: Cloud Run refuses an HTTP/1 body
    // over 32 MiB and that cannot be raised. Verified against production: a 40 MB
    // POST returns 413 from the Google front end.
    const CLOUD_RUN_CAP = 32 * 1024 * 1024;
    assert.ok(MAX > CLOUD_RUN_CAP, 'gameplay limit must exceed what a POST could carry');

    const tooBigForCloudRun = validateUploadRequest(
        { contentType: 'video/mp4', sizeBytes: CLOUD_RUN_CAP * 2 }, opts
    );
    assert.strictEqual(tooBigForCloudRun.ok, true,
        'a file Cloud Run could not accept must still be uploadable via signed URL');
});

test('extFromMime falls back to mp4 for anything unknown', () => {
    assert.strictEqual(extFromMime('video/mp4'), 'mp4');
    assert.strictEqual(extFromMime('video/quicktime'), 'mov');
    assert.strictEqual(extFromMime('video/x-matroska'), 'mkv');
    assert.strictEqual(extFromMime('video/unknown'), 'mp4');
    assert.strictEqual(extFromMime(undefined), 'mp4');
});

// ── Veo budget ───────────────────────────────────────────────────────────────

test('Veo budget defaults to a quarter of the batch', () => {
    assert.strictEqual(veoBudgetFor(40), 10);
    assert.strictEqual(veoBudgetFor(60), 15);
});

test('Veo budget never drops below 4, so small batches keep a rescue', () => {
    assert.strictEqual(veoBudgetFor(4), 4);
    assert.strictEqual(veoBudgetFor(1), 4);
    assert.strictEqual(veoBudgetFor(0), 4);
});

test('Veo budget caps a full batch well under the total', () => {
    // The tail risk being bounded is the point: if Omni collapses, a 40-clip
    // batch must not turn into 40 billable Veo renders.
    const total = 40;
    assert.ok(veoBudgetFor(total) < total, 'budget must be less than the batch');
});

test('Veo budget honours an explicit override, including zero', () => {
    assert.strictEqual(veoBudgetFor(40, 3), 3);
    assert.strictEqual(veoBudgetFor(40, 0), 0, 'zero disables the net entirely');
    assert.strictEqual(veoBudgetFor(40, -5), 0, 'a negative override clamps to zero');
    assert.strictEqual(veoBudgetFor(40, null), 10, 'null falls back to the default');
    assert.strictEqual(veoBudgetFor(40, 'nonsense'), 10, 'garbage falls back to the default');
});

// ── bucket scoping ───────────────────────────────────────────────────────────

test('parses a URI inside the application bucket', () => {
    const r = parseOwnBucketUri('gs://my-bucket/autopilot/uploads/abc/gameplay.mp4', 'my-bucket');
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.bucket, 'my-bucket');
    assert.strictEqual(r.object, 'autopilot/uploads/abc/gameplay.mp4');
});

test('refuses a URI in a bucket this app does not own', () => {
    const r = parseOwnBucketUri('gs://other-bucket/secret.mp4', 'my-bucket');
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /outside the configured application bucket/);
});

test('refuses malformed URIs', () => {
    for (const uri of [undefined, null, '', 'not-a-uri', 'https://x/y', 'gs://', 'gs://bucket-only']) {
        const r = parseOwnBucketUri(uri, 'my-bucket');
        assert.strictEqual(r.ok, false, `${String(uri)} should be refused`);
    }
});

test('refuses any URI when no bucket is configured', () => {
    const r = parseOwnBucketUri('gs://my-bucket/a.mp4', '');
    assert.strictEqual(r.ok, false);
});

// ── image uploads ────────────────────────────────────────────────────────────
// Reference images and user-supplied streamer images must be uploaded, not named
// by URI, so the validation that guards those signed URLs matters as much as the
// gameplay one.

test('accepts every allowed image type', () => {
    for (const mime of ALLOWED_IMAGE_MIME) {
        const r = validateImageUploadRequest({ contentType: mime, sizeBytes: 2048 });
        assert.strictEqual(r.ok, true, `${mime} should be accepted`);
        assert.ok(r.ext, `${mime} should map to an extension`);
    }
});

test('rejects a non-image content type', () => {
    const r = validateImageUploadRequest({ contentType: 'video/mp4', sizeBytes: 100 });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.status, 400);
    assert.match(r.error, /Unsupported image type/);
});

test('image kind is constrained and defaults to reference', () => {
    assert.strictEqual(validateImageUploadRequest({ contentType: 'image/png' }).kind, 'reference');
    assert.strictEqual(
        validateImageUploadRequest({ contentType: 'image/png', kind: 'streamer' }).kind,
        'streamer',
    );
    const bad = validateImageUploadRequest({ contentType: 'image/png', kind: 'gameplay' });
    assert.strictEqual(bad.ok, false);
    assert.match(bad.error, /kind must be one of/);
});

test('image size is optional but enforced when given', () => {
    assert.strictEqual(validateImageUploadRequest({ contentType: 'image/png' }).ok, true);
    assert.strictEqual(
        validateImageUploadRequest({ contentType: 'image/png', sizeBytes: IMAGE_UPLOAD_MAX_BYTES }).ok,
        true,
    );
    const over = validateImageUploadRequest({
        contentType: 'image/png', sizeBytes: IMAGE_UPLOAD_MAX_BYTES + 1,
    });
    assert.strictEqual(over.ok, false);
    assert.strictEqual(over.status, 413);

    const zero = validateImageUploadRequest({ contentType: 'image/png', sizeBytes: 0 });
    assert.strictEqual(zero.ok, false);
    assert.match(zero.error, /positive number/);
});

test('extFromImageMime maps known types and falls back to png', () => {
    assert.strictEqual(extFromImageMime('image/png'), 'png');
    assert.strictEqual(extFromImageMime('image/jpeg'), 'jpg');
    assert.strictEqual(extFromImageMime('image/webp'), 'webp');
    assert.strictEqual(extFromImageMime('image/gif'), 'png');
});

test('the image ceiling is far below the gameplay one', () => {
    // A reference photo has no business being hundreds of megabytes; keeping the
    // ceilings separate stops one being loosened by accident with the other.
    assert.ok(IMAGE_UPLOAD_MAX_BYTES < 250 * 1024 * 1024);
});

// ── download headers ─────────────────────────────────────────────────────────
// A signed storage URL is always cross-origin to the app, so the HTML `download`
// attribute does nothing: only Content-Disposition makes the browser save the
// file instead of playing it. That makes this header the whole download feature.

test('a plain filename produces a usable attachment header', () => {
    const h = attachmentDisposition('Blockfall-v1.mp4');
    assert.match(h, /^attachment; /);
    assert.match(h, /filename="Blockfall-v1\.mp4"/);
    assert.match(h, /filename\*=UTF-8''Blockfall-v1\.mp4/);
});

test('quotes, backslashes and newlines cannot break the header', () => {
    const h = attachmentDisposition('ev"il\\name\r\n.mp4');
    assert.ok(!/[\r\n]/.test(h), 'no line breaks may survive');
    // Exactly one quoted section: the injected quote must be gone.
    assert.strictEqual((h.match(/"/g) || []).length, 2);
});

test('non-ASCII names keep a readable fallback and an exact filename*', () => {
    const h = attachmentDisposition('我的游戏-v1.mp4');
    // ASCII fallback keeps the parts a client can read...
    assert.match(h, /filename="[^"]*-v1\.mp4"/);
    // ...and filename* carries the real thing, percent-encoded.
    assert.match(h, /filename\*=UTF-8''/);
    assert.ok(h.includes(encodeURIComponent('我的游戏-v1.mp4')));
});

test('an empty or missing name still yields a valid header', () => {
    for (const v of ['', null, undefined, '   ']) {
        const h = attachmentDisposition(v);
        assert.match(h, /^attachment; filename="/);
        assert.ok(!h.includes('filename=""'), `"${String(v)}" must not produce an empty filename`);
    }
});

test('a very long name is truncated rather than emitted whole', () => {
    const h = attachmentDisposition(`${'a'.repeat(500)}.mp4`);
    const quoted = h.match(/filename="([^"]*)"/)[1];
    assert.ok(quoted.length <= 120, `fallback should be bounded, got ${quoted.length}`);
});

// ── script length follows the gameplay ───────────────────────────────────────

import {
    scriptTargetSeconds,
    fitSegmentsToTotal,
    planShotDurations,
    buildShotPlan,
    estimateWordSyllables,
    estimateSyllables,
    speechBudgetFor,
    checkDialogueFit,
} from '../lib/autopilot.js';

const shots = (...d) => d.map((duration, i) => ({
    id: i + 1, startTime: '0:00', endTime: '0:00', duration, prompt: 'p',
    dialogue: i === d.length - 1 ? 'Tap below to download now and claim your free pack' : 'short line',
}));
const total = (s) => s.reduce((n, x) => n + x.duration, 0);

test('the target never cuts into the last shot by more than half a second', () => {
    assert.strictEqual(scriptTargetSeconds(31.381), 30, 'the 30 s demo: 32 would cut the CTA by 0.6 s');
    assert.strictEqual(scriptTargetSeconds(14.613), 14, 'the 15 s demo');
    assert.strictEqual(scriptTargetSeconds(15.6), 16, 'within half a second, round up');
    assert.strictEqual(scriptTargetSeconds(30), 30);
    assert.strictEqual(scriptTargetSeconds(2), 4, 'one shot is the minimum');
    assert.strictEqual(scriptTargetSeconds(0), null);
    assert.strictEqual(scriptTargetSeconds(undefined), null);
});

test('a short script is stretched to the target', () => {
    // The production case: 6+6+4+6 = 22 s against a 31 s recording.
    const out = fitSegmentsToTotal(shots(6, 6, 4, 6), 30);
    assert.strictEqual(total(out), 30);
    assert.ok(out.every((s) => [4, 6, 8].includes(s.duration)));
    assert.deepStrictEqual(out.map((s) => s.dialogue), shots(6, 6, 4, 6).map((s) => s.dialogue), 'dialogue untouched');
});

test('a long script is trimmed without touching the call to action', () => {
    // The production case: 6+6+6+6 = 24 s against a 14.6 s recording.
    const four = shots(6, 6, 6, 6);
    const out = fitSegmentsToTotal(four, 14);
    assert.strictEqual(total(out), 14);
    assert.strictEqual(out.length, 3, 'four shots cannot fit 14 s, so one middle shot is dropped');
    assert.strictEqual(out[0].dialogue, four[0].dialogue, 'the opening hook is kept');
    assert.strictEqual(out[2].dialogue, four[3].dialogue, 'the call to action is kept');
    assert.strictEqual(out[2].duration, 6, 'and keeps its length');
    const three = fitSegmentsToTotal(shots(6, 6, 6), 14);
    assert.strictEqual(total(three), 14);
    assert.strictEqual(three[2].duration, 6);
});

test('times are rewritten to match the new lengths', () => {
    const out = fitSegmentsToTotal(shots(4, 4, 4), 16);
    assert.deepStrictEqual(out.map((s) => [s.startTime, s.endTime]),
        [['0:00', '0:06'], ['0:06', '0:12'], ['0:12', '0:16']]);
});

test('a script that already fits is returned as is', () => {
    const out = fitSegmentsToTotal(shots(8, 8, 8, 6), 30);
    assert.deepStrictEqual(out.map((s) => s.duration), [8, 8, 8, 6]);
});

// ── Omni 1.2 shot planning (short 10s/15s AND long 30s / 45s / 60s / 90s+) ───

test('planShotDurations defaults to <=10s sweet spot (15s → [8,7], 30s → [10,10,10], 60s → 6x10s) and still supports 15s override', () => {
    assert.deepStrictEqual(planShotDurations(8.0), [8], '8s → single 8s shot');
    assert.deepStrictEqual(planShotDurations(10.0), [10], '10s → single 10s shot');
    assert.deepStrictEqual(planShotDurations(11.0), [10], '11s snaps to 10s instead of adding a 2nd clip for 1s');
    assert.deepStrictEqual(planShotDurations(14.613), [7, 7], '14.6s → two balanced 7s shots (both <=8s & Veo-rescuable)');
    assert.deepStrictEqual(planShotDurations(15.03), [8, 7], '15.0s → 8+7s (no 4s stubs, no 15s dead-air loops)');
    assert.deepStrictEqual(planShotDurations(20.0), [10, 10], '20s → two 10s shots');
    assert.deepStrictEqual(planShotDurations(25.0), [9, 8, 8], '25s → 9+8+8');
    assert.deepStrictEqual(planShotDurations(30.0), [10, 10, 10], '30s → three 10s shots');
    assert.deepStrictEqual(planShotDurations(31.381), [10, 10, 10], '31.4s snaps to 10+10+10 without a 1s tail');
    assert.deepStrictEqual(planShotDurations(45.0), [9, 9, 9, 9, 9], '45s → five 9s shots');
    assert.deepStrictEqual(planShotDurations(60.0), [10, 10, 10, 10, 10, 10], '60s → six 10s shots');
    assert.deepStrictEqual(planShotDurations(90.0), [10, 10, 10, 10, 10, 10, 10, 10, 10], '90s → nine 10s shots');
    assert.deepStrictEqual(planShotDurations(4.0), [4], '4s → single 4s shot');
    assert.strictEqual(planShotDurations(0), null);

    // Explicit maxShot=15 override still works for callers who opt in.
    assert.deepStrictEqual(planShotDurations(15.03, { maxShot: 15 }), [15]);
    assert.deepStrictEqual(planShotDurations(30.0, { maxShot: 15 }), [15, 15]);
});

test('planShotDurations supports legacy Veo 4/6/8s step=2 mode without tiny stubs', () => {
    assert.deepStrictEqual(planShotDurations(14.6, { maxShot: 8, minShot: 4, step: 2 }), [8, 6]);
    assert.deepStrictEqual(planShotDurations(30.0, { maxShot: 8, minShot: 4, step: 2 }), [8, 8, 8, 6]);
    assert.deepStrictEqual(planShotDurations(16.0, { maxShot: 8, minShot: 4, step: 2 }), [8, 8]);
});

test('buildShotPlan builds contiguous timestamps and budgets for multi-shot long videos', () => {
    const plan = buildShotPlan([10, 10, 10], 'Normal');
    assert.deepStrictEqual(
        plan.map((s) => [s.id, s.startTime, s.endTime, s.duration]),
        [
            [1, '0:00', '0:10', 10],
            [2, '0:10', '0:20', 10],
            [3, '0:20', '0:30', 10],
        ],
    );
    assert.ok(plan.every((s) => s.budget.minWords >= 16 && s.budget.maxWords <= 28));
});

test('fitSegmentsToTotal supports Omni 1.2 continuous 3..15s step=1 fitting', () => {
    const segs = [
        { id: 1, startTime: '0:00', endTime: '0:10', duration: 10, prompt: 'a', dialogue: 'First beat' },
        { id: 2, startTime: '0:10', endTime: '0:20', duration: 10, prompt: 'b', dialogue: 'Second beat CTA' },
    ];
    const stretched = fitSegmentsToTotal(segs, 30, { minShot: 3, maxShot: 15, step: 1 });
    assert.deepStrictEqual(stretched.map((s) => s.duration), [15, 15]);
    assert.deepStrictEqual(stretched.map((s) => [s.startTime, s.endTime]), [['0:00', '0:15'], ['0:15', '0:30']]);
});

// ── two-sided syllable & speech budget gate (anti-cutoff AND anti-repeat) ────

test('checkDialogueFit flags both over-long cutoff lines and under-filled stall/repeat lines', () => {
    assert.ok(estimateWordSyllables('combination') >= 4);
    assert.ok(estimateWordSyllables('ingredients') >= 3);
    assert.strictEqual(estimateWordSyllables('cat'), 1);

    // Real 4-second shots that were cut off mid-word ("cook rec-", "coastal town-")
    // in the uploaded production recording.
    const denseFourSec = [
        { id: 1, duration: 4, dialogue: 'Forget everything else, merge fresh ingredients to cook recipes fast.' },
        { id: 2, duration: 4, dialogue: 'Rebuild this charming coastal town one satisfying order at a time.' },
    ];
    const overCheck = checkDialogueFit(denseFourSec, 'Normal');
    assert.strictEqual(overCheck.ok, false, 'dense 4s lines must be flagged as too_long');
    assert.strictEqual(overCheck.violations.length, 2);
    assert.ok(overCheck.violations.every((v) => v.direction === 'too_long'));

    // Real 15-second shot with only 27 words that caused 5s dead air + repetition on Omni 1.2.
    const sparseFifteenSec = [
        { id: 1, duration: 15, dialogue: 'Oh no, they are freezing! Save that baby and fix their house. Tap below to download Gossip Harbor and get your new player package right now.' },
    ];
    const underCheck = checkDialogueFit(sparseFifteenSec, 'Normal');
    assert.strictEqual(underCheck.ok, false, 'under-filled 15s line must be flagged as too_short');
    assert.strictEqual(underCheck.violations[0].direction, 'too_short');

    // Empirically verified 8s (19 words) & 10s (24 words) lines that deliver verbatim
    // with zero cutoffs, zero pauses, and zero repetition on Omni 1.2.
    const safeLines = [
        { id: 1, duration: 8, dialogue: '[Concerned, urgent] Whoa, look at this freezing storm in the game! She needs help fast to fix that broken diner.' },
        { id: 2, duration: 10, dialogue: '[Warm, earnest] Help her merge warm food, fix up the cozy harbor diner, and tap below to grab your free starter pack right now.' },
    ];
    const okCheck = checkDialogueFit(safeLines, 'Normal');
    assert.strictEqual(okCheck.ok, true, `expected calibrated 8s/10s lines to pass, got: ${JSON.stringify(okCheck.violations)}`);
});

test('checkDialogueFit handles CJK character budgets (both too_short and too_long)', () => {
    const budget = speechBudgetFor(6, 'Normal');
    const ok = checkDialogueFit([{ id: 1, duration: 6, dialogue: '快帮他们渡过难关，马上点击下方下载免费玩吧。' }], 'Normal');
    assert.strictEqual(ok.ok, true);
    const over = checkDialogueFit([{ id: 1, duration: 6, dialogue: '这是一个非常长而且绝对会在六秒镜头结束前被无情截断的中文配音测试台词请立刻缩短它' }], 'Normal');
    assert.strictEqual(over.ok, false);
    assert.strictEqual(over.violations[0].direction, 'too_long');
    const under = checkDialogueFit([{ id: 1, duration: 10, dialogue: '太冷了，快来帮她。' }], 'Normal');
    assert.strictEqual(under.ok, false);
    assert.strictEqual(under.violations[0].direction, 'too_short');
    assert.ok(estimateSyllables('测试台词') === 4);
    assert.ok(budget.maxCjkChars > 10);
});
