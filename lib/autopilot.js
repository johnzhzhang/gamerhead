/**
 * Autopilot pure logic — validation and policy decisions with no I/O, so they
 * can be unit-tested without standing up the server or touching Cloud Storage.
 *
 * server.js imports these; the HTTP layer stays a thin wrapper that turns the
 * results into status codes.
 */

/** Gameplay containers the pipeline is willing to accept. */
export const ALLOWED_GAMEPLAY_MIME = [
    'video/mp4',
    'video/quicktime',
    'video/webm',
    'video/x-matroska',
    'video/x-msvideo',
];

/**
 * Images the console may upload: a reference image that pins the streamer's look,
 * or a finished streamer image supplied instead of generating one.
 *
 * Both need a real upload path. Accepting a caller-supplied gs:// URI alone is
 * not usable — nobody can be expected to hand-craft a storage URI — and it would
 * also mean trusting a pointer we never wrote.
 */
export const ALLOWED_IMAGE_MIME = ['image/png', 'image/jpeg', 'image/webp'];

/** 12 MB is generous for a reference photo and keeps a stray upload bounded. */
export const IMAGE_UPLOAD_MAX_BYTES = 12 * 1024 * 1024;

const IMAGE_MIME_TO_EXT = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
};

export const extFromImageMime = (mime) => IMAGE_MIME_TO_EXT[mime] || 'png';

/** What the image is for; decides where it lands and how it is used. */
export const IMAGE_KINDS = ['reference', 'streamer'];

/**
 * Validate an image upload request.
 *
 * @returns {{ok: true, contentType: string, size: number, ext: string, kind: string}
 *          | {ok: false, status: number, error: string}}
 */
export const validateImageUploadRequest = ({ contentType, sizeBytes, kind }) => {
    if (!contentType || typeof contentType !== 'string') {
        return { ok: false, status: 400, error: 'contentType is required' };
    }
    if (!ALLOWED_IMAGE_MIME.includes(contentType)) {
        return {
            ok: false,
            status: 400,
            error: `Unsupported image type "${contentType}". Allowed: ${ALLOWED_IMAGE_MIME.join(', ')}`,
        };
    }
    const resolvedKind = kind || 'reference';
    if (!IMAGE_KINDS.includes(resolvedKind)) {
        return { ok: false, status: 400, error: `kind must be one of ${IMAGE_KINDS.join(', ')}` };
    }
    // Size is optional here: unlike gameplay, an image small enough to matter is
    // hard to get wrong. When it is supplied it is still enforced.
    if (sizeBytes !== undefined && sizeBytes !== null) {
        const size = Number(sizeBytes);
        if (!Number.isFinite(size) || size <= 0) {
            return { ok: false, status: 400, error: 'sizeBytes must be a positive number' };
        }
        if (size > IMAGE_UPLOAD_MAX_BYTES) {
            return {
                ok: false,
                status: 413,
                error: `Image is ${(size / 1048576).toFixed(1)} MB, over the `
                     + `${(IMAGE_UPLOAD_MAX_BYTES / 1048576).toFixed(0)} MB limit.`,
            };
        }
        return { ok: true, contentType, size, ext: extFromImageMime(contentType), kind: resolvedKind };
    }
    return { ok: true, contentType, size: null, ext: extFromImageMime(contentType), kind: resolvedKind };
};

const MIME_TO_EXT = {
    'video/mp4': 'mp4',
    'video/quicktime': 'mov',
    'video/webm': 'webm',
    'video/x-matroska': 'mkv',
    'video/x-msvideo': 'avi',
};

export const extFromMime = (mime) => MIME_TO_EXT[mime] || 'mp4';

/**
 * How many clips of a batch may fall through to Veo.
 *
 * Veo is the only rescue for Omni's non-deterministic block on photorealistic
 * people, so it stays enabled — but it is pay-as-you-go. Without a cap, "Omni is
 * out of quota" quietly becomes a whole batch of billable Veo renders. The
 * default leaves room for the occasional rescue while keeping the tail bounded.
 */
export const veoBudgetFor = (totalClips, override = null) => {
    if (override !== null && override !== undefined && Number.isFinite(Number(override))) {
        return Math.max(0, Number(override));
    }
    return Math.max(4, Math.ceil(Number(totalClips || 0) * 0.25));
};

/**
 * Validate an upload-url request.
 *
 * Signed-URL uploads bypass the application entirely, so everything that can be
 * checked has to be checked before the URL is handed out.
 *
 * @returns {{ok: true, contentType: string, size: number, ext: string}
 *          | {ok: false, status: number, error: string}}
 */
export const validateUploadRequest = ({ contentType, sizeBytes }, { maxBytes }) => {
    if (!contentType || typeof contentType !== 'string') {
        return { ok: false, status: 400, error: 'contentType is required' };
    }
    if (!ALLOWED_GAMEPLAY_MIME.includes(contentType)) {
        return {
            ok: false,
            status: 400,
            error: `Unsupported gameplay type "${contentType}". `
                 + `Allowed: ${ALLOWED_GAMEPLAY_MIME.join(', ')}`,
        };
    }
    const size = Number(sizeBytes);
    if (!Number.isFinite(size) || size <= 0) {
        return { ok: false, status: 400, error: 'sizeBytes must be a positive number' };
    }
    if (size > maxBytes) {
        return {
            ok: false,
            status: 413,
            error: `Gameplay file is ${(size / 1048576).toFixed(0)} MB, over the `
                 + `${(maxBytes / 1048576).toFixed(0)} MB limit.`,
        };
    }
    return { ok: true, contentType, size, ext: extFromMime(contentType) };
};

/**
 * Split a gs:// URI, refusing anything outside the application bucket.
 *
 * Autopilot accepts a caller-supplied gameplay URI when a job is created, so the
 * same rule the signed-URL endpoints follow applies here: never touch an object
 * in a bucket this app does not own.
 */
export const parseOwnBucketUri = (uri, ownBucket) => {
    if (!uri || typeof uri !== 'string' || !uri.startsWith('gs://')) {
        return { ok: false, error: 'Invalid or missing gs:// uri' };
    }
    const withoutScheme = uri.slice(5);
    const slashIdx = withoutScheme.indexOf('/');
    if (slashIdx === -1) return { ok: false, error: 'Invalid GCS URI' };
    const bucket = withoutScheme.slice(0, slashIdx);
    const object = withoutScheme.slice(slashIdx + 1);
    if (!object) return { ok: false, error: 'Invalid GCS URI' };
    if (!ownBucket || bucket !== ownBucket) {
        return { ok: false, error: 'URI is outside the configured application bucket.' };
    }
    return { ok: true, bucket, object };
};

/**
 * Build a Content-Disposition value that survives an awkward filename.
 *
 * The ASCII form is what every client understands; filename* carries the real
 * name so a non-Latin title still saves sensibly. Quotes, backslashes and line
 * breaks must go, or the header itself is malformed.
 */
export const attachmentDisposition = (filename) => {
    const raw = String(filename ?? '').slice(0, 120);
    const safe = raw
        .replace(/[\r\n"\\]/g, '')
        .replace(/[^\x20-\x7E]/g, '_')
        .trim() || 'download';
    const encoded = encodeURIComponent(raw || 'download');
    return `attachment; filename="${safe}"; filename*=UTF-8''${encoded}`;
};

// ── script length follows the gameplay ───────────────────────────────────────
//
// The composite lasts exactly as long as the gameplay, so the streamer's script has
// to as well. Without the gameplay length the script model was told only "16 to 40
// seconds": a 31 s recording got 22–24 s scripts and the streamer fell silent for
// the last third, while a 14.6 s recording got 24 s scripts and the call to action
// — always the last shot — was cut off.

/** Clip lengths the video models accept. */
export const SHOT_DURATIONS = [4, 6, 8];

/**
 * The script length to aim for, in seconds. Shots are 4, 6 or 8 s, so only even
 * totals are reachable. Rounding up would cut the end of the last shot, which is
 * the call to action; rounding down leaves the slot briefly empty. A cut CTA is the
 * worse failure, so the target never runs more than half a second past the
 * gameplay.
 */
export const scriptTargetSeconds = (gameplaySeconds) => {
    const d = Number(gameplaySeconds);
    if (!(d > 0)) return null;
    return Math.max(4, Math.floor((d + 0.5) / 2) * 2);
};

const fmtClock = (secs) => `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;

/** Strip bracketed/parenthetical vocal cues such as "[Worried]" before measuring speech. */
export const stripVocalCues = (s) => String(s || '')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const wordCount = (s) => stripVocalCues(s).split(/\s+/).filter(Boolean).length;

const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g;

/**
 * Estimate English syllables for one word. Used alongside word count because
 * dense multi-syllable words ("combination", "ingredients", "groceries") take
 * ~2x longer to speak than short words and were a primary cause of mid-word
 * cutoffs on real production clips.
 */
export const estimateWordSyllables = (rawWord) => {
    const w = String(rawWord || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!w) return 0;
    if (/^\d+$/.test(w)) return Math.max(1, Math.min(4, w.length));
    if (w.length <= 3) return 1;

    // Remove common silent trailing 'e' (keep "-le" after a consonant, e.g. "table").
    let core = w.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '');
    core = core.replace(/^y/, '');
    const groups = core.match(/[aeiouy]{1,2}/g);
    let count = groups ? groups.length : 1;
    if (/[^aeiouy]le$/.test(w)) count += 1;
    return Math.max(1, count);
};

export const estimateSyllables = (text) => {
    const clean = stripVocalCues(text);
    if (!clean) return 0;
    const cjk = (clean.match(CJK_CHAR_RE) || []).length;
    const latinText = clean.replace(CJK_CHAR_RE, ' ');
    const latinSyllables = latinText
        .split(/\s+/)
        .filter(Boolean)
        .reduce((sum, w) => sum + estimateWordSyllables(w), 0);
    return latinSyllables + cjk;
};

/** Measure spoken dialogue density (words, syllables, CJK chars) excluding cues. */
export const measureDialogue = (text) => {
    const clean = stripVocalCues(text);
    const cjkChars = (clean.match(CJK_CHAR_RE) || []).length;
    const latinWords = clean.replace(CJK_CHAR_RE, ' ').split(/\s+/).filter(Boolean);
    const words = latinWords.length + cjkChars;
    const syllables = estimateSyllables(clean);
    return { clean, words, latinWords: latinWords.length, cjkChars, syllables };
};

// Empirically calibrated speaking ceilings for Gemini Omni 1.2 Flash
// (live measured at ~2.8–3.3 English words/sec with ~0.6–0.8s lead-in and
// ~0.6–1.2s clean tail silence). Enforcing BOTH a minimum floor and maximum
// ceiling eliminates both mid-word cutoffs (too long) and dead-air stalls or
// phrase repetition (too short).
const PACING_RATES = {
    Slow:   { wordsPerSec: 2.30, syllablesPerSec: 3.55, cjkPerSec: 3.6 },
    Normal: { wordsPerSec: 2.85, syllablesPerSec: 4.35, cjkPerSec: 4.3 },
    Fast:   { wordsPerSec: 3.20, syllablesPerSec: 4.90, cjkPerSec: 4.9 },
};

/**
 * Safe speech budget (min floor + target + max ceiling) for a clip of
 * `durationSeconds`. Works continuously from 3 s to 15 s (optimal at 6–10 s).
 */
export const speechBudgetFor = (durationSeconds, pacing = 'Normal') => {
    const d = Math.max(3, Number(durationSeconds) || 6);
    const rate = PACING_RATES[pacing] || PACING_RATES.Normal;
    // Reserve ~0.7 s lead-in + ~0.6 s clean finish silence (1.3 s total).
    const effectiveSec = Math.max(2.0, d - 1.3);
    const maxWords = Math.max(5, Math.round(effectiveSec * rate.wordsPerSec));
    const targetWords = Math.max(4, Math.round(maxWords * 0.90));
    const minWords = d >= 6 ? Math.max(4, Math.round(maxWords * 0.74)) : Math.max(3, Math.round(maxWords * 0.65));
    const maxSyllables = Math.max(8, Math.round(effectiveSec * rate.syllablesPerSec));
    const minSyllables = d >= 6 ? Math.max(6, Math.round(maxSyllables * 0.65)) : Math.max(4, Math.round(maxSyllables * 0.55));
    const maxCjkChars = Math.max(8, Math.round(effectiveSec * rate.cjkPerSec));
    const minCjkChars = d >= 6 ? Math.max(6, Math.round(maxCjkChars * 0.72)) : Math.max(5, Math.round(maxCjkChars * 0.60));
    return {
        duration: d,
        effectiveSec,
        minWords,
        targetWords,
        maxWords,
        minSyllables,
        maxSyllables,
        minCjkChars,
        maxCjkChars,
    };
};

/**
 * Two-sided dialogue fit check:
 *  - flags shots OVER budget (risk of mid-word cutoff)
 *  - flags shots UNDER minimum floor on >= 6s clips (risk of awkward silence /
 *    phrase repetition as the video model tries to fill leftover seconds).
 */
export const checkDialogueFit = (segments, pacing = 'Normal') => {
    const violations = [];
    for (let idx = 0; idx < (segments || []).length; idx += 1) {
        const seg = segments[idx];
        const budget = speechBudgetFor(seg.duration, pacing);
        const m = measureDialogue(seg.dialogue);
        const isMostlyCjk = m.cjkChars > 0 && m.cjkChars >= m.latinWords;
        const reasons = [];
        let direction = null;

        if (isMostlyCjk) {
            if (m.cjkChars > budget.maxCjkChars) {
                reasons.push(`${m.cjkChars} CJK chars > max ${budget.maxCjkChars}`);
                direction = 'too_long';
            } else if (seg.duration >= 6 && m.cjkChars < budget.minCjkChars) {
                reasons.push(`${m.cjkChars} CJK chars < min ${budget.minCjkChars} (risk of pause/repetition)`);
                direction = 'too_short';
            }
        } else {
            if (m.latinWords > budget.maxWords) {
                reasons.push(`${m.latinWords} words > max ${budget.maxWords}`);
                direction = 'too_long';
            }
            if (m.syllables > budget.maxSyllables) {
                reasons.push(`${m.syllables} syllables > max ${budget.maxSyllables}`);
                direction = 'too_long';
            }
            if (!direction && seg.duration >= 6 && m.latinWords < budget.minWords) {
                reasons.push(`${m.latinWords} words < min ${budget.minWords} (risk of pause/repetition)`);
                direction = 'too_short';
            }
        }
        if (reasons.length) {
            violations.push({
                idx,
                id: seg.id ?? idx + 1,
                duration: seg.duration,
                direction,
                words: isMostlyCjk ? m.cjkChars : m.latinWords,
                syllables: m.syllables,
                cjkChars: m.cjkChars,
                minWords: budget.minWords,
                targetWords: budget.targetWords,
                maxWords: budget.maxWords,
                minSyllables: budget.minSyllables,
                maxSyllables: budget.maxSyllables,
                minCjkChars: budget.minCjkChars,
                maxCjkChars: budget.maxCjkChars,
                reason: reasons.join(', '),
            });
        }
    }
    return { ok: violations.length === 0, violations };
};

/**
 * Plan balanced shot durations for a recording of any length (8 s, 15 s, 30 s, 60 s, 90 s+).
 *
 * Defaults to `maxShot = 10, minShot = 3, step = 1` for Gemini Omni 1.2 Flash:
 * live A/B testing proved Omni 1.2 delivers exact verbatim speech with zero
 * pauses or repetition at 7–10 s, whereas 15 s clips frequently compress speech
 * into 8–10 s and fill the remaining 5–7 s with awkward freezes or looped phrases.
 *
 * Examples (`maxShot = 10`):
 *   - <= 10 s → 1 continuous shot (e.g. [8], [10])
 *   - 11 s    → [10] (1 s end-card hold)
 *   - 14–15 s → [7, 7] / [8, 7] (2 balanced shots, both <= 8 s & Veo-rescuable)
 *   - 20 s    → [10, 10]
 *   - 30–31 s → [10, 10, 10]
 *   - 45 s    → [9, 9, 9, 9, 9]
 *   - 60 s    → [10, 10, 10, 10, 10, 10]
 *
 * With Veo (`maxShot = 8, minShot = 4, step = 2`):
 *   - Balanced 6 s / 8 s shots, avoiding 4 s stubs whenever mathematically possible.
 */
export const planShotDurations = (
    gameplaySeconds,
    { maxShot = 10, minShot = 3, step = 1 } = {},
) => {
    const d = Number(gameplaySeconds);
    if (!(d > 0)) return null;

    if (step === 2) {
        const target = scriptTargetSeconds(d);
        if (!target) return null;
        const count = Math.max(1, Math.ceil(target / maxShot));
        const durations = new Array(count).fill(minShot);
        let sum = count * minShot;
        let i = 0;
        while (sum < target) {
            if (durations[i] + 2 <= maxShot) {
                durations[i] += 2;
                sum += 2;
            }
            i = (i + 1) % count;
            if (durations.every((x) => x >= maxShot)) break;
        }
        return durations;
    }

    // Continuous integer durations (Omni 1.2: 3..15 s).
    // +0.15 s tolerance keeps 14.95 s / 15.0 s at 15 s while keeping 14.6 s at 14 s
    // so the final CTA is never clipped by the end of the recording.
    let target = Math.max(minShot, Math.floor(d + 0.15));
    // Avoid adding an entire extra shot just for 1 spare second over a clean multiple
    // of maxShot (e.g. 16 s → 15 s, 31 s → 30 s). The last frame holds cleanly on
    // the game's end card while saving a clip generation and a transition cut.
    if (target > maxShot && target % maxShot === 1) {
        target -= 1;
    }
    const count = Math.max(1, Math.ceil(target / maxShot));
    const base = Math.floor(target / count);
    const rem = target % count;
    return Array.from({ length: count }, (_, idx) => base + (idx < rem ? 1 : 0));
};

/** Expand a duration array into timestamped shot slots with per-shot speech budgets. */
export const buildShotPlan = (durations, pacing = 'Normal') => {
    let cursor = 0;
    return (durations || []).map((duration, idx) => {
        const slot = {
            id: idx + 1,
            startTime: fmtClock(cursor),
            endTime: fmtClock(cursor + duration),
            duration,
            budget: speechBudgetFor(duration, pacing),
        };
        cursor += duration;
        return slot;
    });
};

/**
 * Bring a shot list's total to `target` by moving shot lengths within `[minShot, maxShot]`.
 *
 * Defaults (`minShot = 4, maxShot = 8, step = 2`) keep full compatibility with
 * legacy Veo callers; Omni 1.2 callers pass `{ minShot: 3, maxShot: 15, step: 1 }`.
 * Lengthening is always safe — shortest shots grow first. Shortening takes from
 * the shot with the least dialogue per second, and never from the last shot (the
 * call to action) while another shot can give.
 */
export const fitSegmentsToTotal = (
    segments,
    target,
    { minShot = 4, maxShot = 8, step = 2 } = {},
) => {
    if (!Array.isArray(segments) || !segments.length || !(target > 0)) return segments;
    let segs = segments.map((s) => ({
        ...s,
        duration: Math.min(maxShot, Math.max(minShot, Math.round(Number(s.duration) || minShot))),
    }));
    // Too many shots to fit even at minShot each: drop from the middle, keeping
    // the opening hook and the call to action, rather than squeezing the last line.
    while (segs.length > 2 && segs.length * minShot > target) {
        segs = [...segs.slice(0, segs.length - 2), segs[segs.length - 1]];
    }
    const sum = () => segs.reduce((n, s) => n + s.duration, 0);
    const last = segs.length - 1;

    while (sum() < target) {
        let pick = -1;
        segs.forEach((s, i) => {
            if (s.duration + step <= maxShot && (pick < 0 || s.duration < segs[pick].duration)) pick = i;
        });
        if (pick < 0) break;
        segs[pick].duration += step;
    }
    while (sum() > target) {
        const density = (i) => wordCount(segs[i].dialogue) / segs[i].duration;
        let pick = -1;
        segs.forEach((s, i) => {
            if (s.duration - step < minShot) return;
            if (pick < 0) { pick = i; return; }
            // Prefer anything over the last shot, then the sparsest line.
            const better = (pick === last && i !== last)
                || ((i === last) === (pick === last) && density(i) < density(pick));
            if (better) pick = i;
        });
        if (pick < 0) break;
        segs[pick].duration -= step;
    }

    let t = 0;
    return segs.map((s, i) => {
        const out = { ...s, id: i + 1, startTime: fmtClock(t), endTime: fmtClock(t + s.duration) };
        t += s.duration;
        return out;
    });
};
