/**
 * Pure server-side helpers for Interactive Studio (v1.9 Autopilot parity).
 *
 * Keeps Interactive Studio (ProjectForm / AvatarGenerator / Studio) on the exact
 * same duration planning, prompt construction, Omni 1.2 Extend, and QC state
 * machine as Autopilot — with zero Datastore or network I/O here so every branch
 * is directly unit-testable.
 */

import {
    fitSegmentsToTotal,
    parseOwnBucketUri,
} from './autopilot.js';
import {
    SCENE_MOODS,
    sanitizeActionPrompt,
    resolveEffectiveDevice,
} from './prompts.js';
import {
    selectBestClipCandidate,
    compactClipQcRecord,
} from './qc.js';

/** Snap a duration to Veo 3.1's strict 4/6/8s grid. */
export const snapVeoShotDuration = (secs) => {
    const n = Number(secs) || 6;
    if (n <= 4) return 4;
    if (n <= 6) return 6;
    return 8;
};

/** Clamp one shot duration to the active video model's legal grid. */
export const clampShotDuration = (secs, { minShot = 3, maxShot = 10, step = 1 } = {}) => {
    const raw = Math.round(Number(secs) || maxShot);
    if (step === 2) return snapVeoShotDuration(raw);
    return Math.min(maxShot, Math.max(minShot, raw));
};

/**
 * Normalize raw JSON segments returned by Gemini 4 into validated Studio/Autopilot
 * shot objects, binding to `shotPlan` when provided and sanitizing visual actions
 * against the resolved effective device (so outdoor/phone scenes never get
 * overwritten by a default PC dropdown).
 */
export const normalizeScriptSegments = (
    rawSegments,
    {
        shotPlan = null,
        targetSeconds = null,
        minShot = 3,
        maxShot = 10,
        step = 1,
        gamingDevice = '',
        avatarPrompt = '',
    } = {},
) => {
    if (!Array.isArray(rawSegments)) return [];
    const effectiveDevice = resolveEffectiveDevice(gamingDevice, avatarPrompt);
    const nonEmpty = rawSegments.filter((seg) => seg && (String(seg.dialogue || '').trim() || String(seg.prompt || '').trim()));
    if (!nonEmpty.length) return [];

    if (Array.isArray(shotPlan) && shotPlan.length > 0 && nonEmpty.length === shotPlan.length) {
        return nonEmpty.map((seg, i) => ({
            id: shotPlan[i].id,
            startTime: shotPlan[i].startTime,
            endTime: shotPlan[i].endTime,
            duration: shotPlan[i].duration,
            sceneMood: SCENE_MOODS.includes(seg.sceneMood) ? seg.sceneMood : '',
            vocalTone: String(seg.vocalTone || '').trim().slice(0, 200),
            facialExpression: String(seg.facialExpression || '').trim().slice(0, 200),
            prompt: sanitizeActionPrompt(seg.prompt, effectiveDevice).slice(0, 1000),
            dialogue: String(seg.dialogue || '').trim().slice(0, 1000),
        }));
    }

    const mapped = nonEmpty.map((seg, i) => ({
        id: Number(seg.id) || (i + 1),
        startTime: String(seg.startTime || '0:00'),
        endTime: String(seg.endTime || '0:08'),
        duration: clampShotDuration(seg.duration, { minShot, maxShot, step }),
        sceneMood: SCENE_MOODS.includes(seg.sceneMood) ? seg.sceneMood : '',
        vocalTone: String(seg.vocalTone || '').trim().slice(0, 200),
        facialExpression: String(seg.facialExpression || '').trim().slice(0, 200),
        prompt: sanitizeActionPrompt(seg.prompt, effectiveDevice).slice(0, 1000),
        dialogue: String(seg.dialogue || '').trim().slice(0, 1000),
    }));

    if (targetSeconds && targetSeconds > 0) {
        return fitSegmentsToTotal(mapped, targetSeconds, { minShot, maxShot, step });
    }
    return mapped;
};

/**
 * Format validated script segments into the human-readable script text shown /
 * downloaded in Studio.
 */
export const formatScriptFullText = (segments) => (
    (segments || []).map((s) => {
        const moodLine = s.sceneMood
            ? `\n[Mood: ${s.sceneMood}${s.vocalTone ? ` · ${s.vocalTone}` : ''}]`
            : '';
        return `[${s.startTime}]\n[Duration: ${s.duration}s]${moodLine}\n[Streamer Action: ${s.prompt}]\n[Streamer Dialogue: ${s.dialogue || '(No Dialogue)'}]\n`;
    }).join('\n')
);

/**
 * Decide whether an interactive Studio video request can use Omni 1.2 native
 * `task: 'extend'`. Requires:
 *  - `enableExtend` true
 *  - valid `prevClipGcsUri` inside our own GCS bucket (SSRF / cross-bucket guard)
 *  - Interactions Omni 1.1/1.2 model
 *  - duration <= 10s (Omni 1.2 extend limit)
 */
export const canUseStudioExtend = ({
    enableExtend,
    prevClipGcsUri,
    ownBucket,
    modelId,
    secs,
}) => {
    if (!enableExtend || !prevClipGcsUri || !ownBucket) return { ok: false, uri: null };
    if (!/omni-1\.[12]/i.test(String(modelId || ''))) return { ok: false, uri: null };
    if (!(Number(secs) > 0 && Number(secs) <= 10)) return { ok: false, uri: null };
    const parsed = parseOwnBucketUri(prevClipGcsUri, ownBucket);
    if (!parsed.ok) return { ok: false, uri: null };
    return { ok: true, uri: prevClipGcsUri };
};

/** Fields that must be excluded from Datastore indexes on `VideoJob`. */
export const VIDEO_JOB_UNINDEXED_FIELDS = [
    'prompt',
    'avatarPrompt',
    'originalDialogue',
    'segmentJson',
    'qcFeedbackJson',
    'initialFailedIssuesJson',
    'candidatesJson',
];

/**
 * Build a Datastore-safe `VideoJob` data object where every large string or JSON
 * blob is flat and listed in `VIDEO_JOB_UNINDEXED_FIELDS`.
 */
export const serializeVideoJobContext = (ctx = {}) => ({
    prompt: String(ctx.prompt || ''),
    frameUri: ctx.frameUri || null,
    ratio: ctx.ratio || '16:9',
    secs: Number(ctx.secs) || 8,
    wantedResolution: ctx.wantedResolution || '720p',
    durationSeconds: ctx.durationSeconds ?? null,
    blockRetries: Number(ctx.blockRetries) || 0,
    isExtension: Boolean(ctx.isExtension),
    prevClipGcsUri: ctx.prevClipGcsUri || null,
    extendBlockRetries: Number(ctx.extendBlockRetries) || 0,
    enableQc: Boolean(ctx.enableQc),
    qcAttempt: Number(ctx.qcAttempt) || 0,
    maxQcRetries: Math.max(0, Number(ctx.maxQcRetries ?? 0)),
    isFinalShot: Boolean(ctx.isFinalShot),
    gamingDevice: String(ctx.gamingDevice || ''),
    avatarPrompt: String(ctx.avatarPrompt || ''),
    toneMode: String(ctx.toneMode || 'auto'),
    dialoguePacing: String(ctx.dialoguePacing || 'Normal'),
    removeBackground: Boolean(ctx.removeBackground),
    originalDialogue: String(ctx.originalDialogue || ''),
    segmentJson: ctx.segment ? JSON.stringify(ctx.segment) : '',
    qcFeedbackJson: Array.isArray(ctx.qcFeedback) && ctx.qcFeedback.length ? JSON.stringify(ctx.qcFeedback) : '',
    initialFailedIssuesJson: Array.isArray(ctx.initialFailedIssues) && ctx.initialFailedIssues.length
        ? JSON.stringify(ctx.initialFailedIssues)
        : '',
    candidatesJson: Array.isArray(ctx.candidates) && ctx.candidates.length ? JSON.stringify(ctx.candidates) : '',
    createdAt: ctx.createdAt || new Date(),
});

const safeParseJson = (raw, fallback) => {
    if (!raw || typeof raw !== 'string') return fallback;
    try { return JSON.parse(raw); } catch { return fallback; }
};

/**
 * Reconstruct a rich `VideoJob` context from a Datastore entity (backward
 * compatible with pre-v1.9 entities that lack JSON parity fields).
 */
export const hydrateVideoJobContext = (entity) => {
    if (!entity) return null;
    return {
        ...entity,
        blockRetries: Number(entity.blockRetries) || 0,
        isExtension: Boolean(entity.isExtension),
        prevClipGcsUri: entity.prevClipGcsUri || null,
        extendBlockRetries: Number(entity.extendBlockRetries) || 0,
        enableQc: Boolean(entity.enableQc),
        qcAttempt: Number(entity.qcAttempt) || 0,
        maxQcRetries: Math.max(0, Number(entity.maxQcRetries ?? 0)),
        isFinalShot: Boolean(entity.isFinalShot),
        gamingDevice: entity.gamingDevice || '',
        avatarPrompt: entity.avatarPrompt || '',
        toneMode: entity.toneMode || 'auto',
        dialoguePacing: entity.dialoguePacing || 'Normal',
        removeBackground: Boolean(entity.removeBackground),
        originalDialogue: entity.originalDialogue || '',
        segment: safeParseJson(entity.segmentJson, null),
        qcFeedback: safeParseJson(entity.qcFeedbackJson, []),
        initialFailedIssues: safeParseJson(entity.initialFailedIssuesJson, []),
        candidates: safeParseJson(entity.candidatesJson, []),
    };
};

/**
 * Pure state-transition decision after a Studio clip finishes QC.
 *
 * Returns either:
 *  - `{ action: 'finalize', payload: { done: true, videoUri, extended, qc, updatedDialogue } }`
 *  - `{ action: 'retry', nextAttempt, initialFailedIssues, candidates, needsDialogueTrim }`
 */
export const decideStudioQcOutcome = ({
    job,
    gcsUri,
    extended,
    qc,
}) => {
    const dialogue = String(job?.segment?.dialogue || '');
    const candidates = [
        ...(Array.isArray(job?.candidates) ? job.candidates : []),
        { gcsUri, extended: Boolean(extended), qc, dialogue },
    ];
    const qcAttempt = Number(job?.qcAttempt) || 0;
    const maxQcRetries = Math.max(0, Number(job?.maxQcRetries ?? 0));
    const priorFailedIssues = Array.isArray(job?.initialFailedIssues) ? job.initialFailedIssues : [];

    const shouldFinalize = Boolean(qc?.pass) || !qc?.checked || qcAttempt >= maxQcRetries;
    if (shouldFinalize) {
        const winner = selectBestClipCandidate(candidates);
        const retriesUsed = Math.max(0, candidates.length - 1);
        const repairedIssues = winner?.qc?.pass ? priorFailedIssues : [];
        const originalDialogue = String(job?.originalDialogue || '');
        const updatedDialogue = (originalDialogue && winner?.dialogue && winner.dialogue !== originalDialogue)
            ? winner.dialogue
            : null;
        return {
            action: 'finalize',
            payload: {
                done: true,
                videoUri: winner.gcsUri,
                extended: Boolean(winner.extended),
                qc: compactClipQcRecord({
                    qc: winner.qc,
                    retries: retriesUsed,
                    repairedIssues,
                }),
                ...(updatedDialogue ? { updatedDialogue } : {}),
            },
        };
    }

    const initialFailedIssues = qcAttempt === 0 ? [...(qc?.issues || [])] : priorFailedIssues;
    return {
        action: 'retry',
        nextAttempt: qcAttempt + 1,
        initialFailedIssues,
        candidates,
        needsDialogueTrim: Array.isArray(qc?.issues) && qc.issues.includes('speech_cutoff'),
    };
};

/**
 * Fallback response when a QC retry take fails permanently but we already have
 * at least one completed candidate from an earlier attempt.
 */
export const finalizeFromPriorCandidates = (job) => {
    const candidates = Array.isArray(job?.candidates) ? job.candidates : [];
    if (!candidates.length) return null;
    const winner = selectBestClipCandidate(candidates);
    const retriesUsed = Math.max(0, candidates.length - 1);
    const priorFailedIssues = Array.isArray(job?.initialFailedIssues) ? job.initialFailedIssues : [];
    const repairedIssues = winner?.qc?.pass ? priorFailedIssues : [];
    const originalDialogue = String(job?.originalDialogue || '');
    const updatedDialogue = (originalDialogue && winner?.dialogue && winner.dialogue !== originalDialogue)
        ? winner.dialogue
        : null;
    return {
        done: true,
        videoUri: winner.gcsUri,
        extended: Boolean(winner.extended),
        qc: compactClipQcRecord({
            qc: winner.qc,
            retries: retriesUsed,
            repairedIssues,
        }),
        ...(updatedDialogue ? { updatedDialogue } : {}),
    };
};

const VALID_LAYOUTS = new Set(['classic-pip', 'stacked', 'streamer-only']);
const VALID_RATIOS = new Set(['16:9', '9:16']);
const VALID_PIP = new Set(['top-left', 'top-right', 'bottom-left', 'bottom-right']);
const VALID_STACKED = new Set(['top', 'bottom', 'left', 'right']);

/**
 * Validate and normalize a POST /api/gemini/compose-mix payload.
 * Enforces own-bucket GCS URIs on every clip and gameplay input so the server
 * FFmpeg compositor can never read foreign buckets or arbitrary paths.
 */
export const validateStudioComposeRequest = (body, { ownBucket } = {}) => {
    if (!ownBucket) {
        return { ok: false, status: 503, error: 'GCS_BUCKET_NAME is required for server-side composition.' };
    }
    const rawClips = Array.isArray(body?.clipGcsUris) ? body.clipGcsUris : [];
    if (!rawClips.length) {
        return { ok: false, status: 400, error: 'clipGcsUris must be a non-empty array.' };
    }
    if (rawClips.length > 60) {
        return { ok: false, status: 400, error: 'Too many clips (maximum 60).' };
    }
    const clipGcsUris = [];
    for (const uri of rawClips) {
        const check = parseOwnBucketUri(uri, ownBucket);
        if (!check.ok) {
            return { ok: false, status: 403, error: `Invalid clip URI: ${check.error}` };
        }
        clipGcsUris.push(String(uri));
    }

    const layoutType = VALID_LAYOUTS.has(body?.layoutType) ? body.layoutType : 'classic-pip';
    const targetRatio = VALID_RATIOS.has(body?.targetRatio) ? body.targetRatio : '16:9';
    const pipPlacement = VALID_PIP.has(body?.pipPlacement) ? body.pipPlacement : 'bottom-left';
    const stackedPlacement = VALID_STACKED.has(body?.stackedPlacement)
        ? body.stackedPlacement
        : (targetRatio === '9:16' ? 'top' : 'left');

    let gameplayGcsUri = null;
    if (layoutType !== 'streamer-only') {
        if (!body?.gameplayGcsUri) {
            return { ok: false, status: 400, error: 'gameplayGcsUri is required for composite layouts.' };
        }
        const gpCheck = parseOwnBucketUri(body.gameplayGcsUri, ownBucket);
        if (!gpCheck.ok) {
            return { ok: false, status: 403, error: `Invalid gameplay URI: ${gpCheck.error}` };
        }
        gameplayGcsUri = String(body.gameplayGcsUri);
    }

    const rawStreamerVol = Number(body?.volumes?.streamer);
    const rawGameplayVol = Number(body?.volumes?.gameplay);
    const volumes = {
        streamer: Number.isFinite(rawStreamerVol) ? Math.min(2, Math.max(0, rawStreamerVol)) : 1.2,
        gameplay: Number.isFinite(rawGameplayVol) ? Math.min(1, Math.max(0, rawGameplayVol)) : 0.3,
    };

    const subtitleSrt = typeof body?.subtitleSrt === 'string' ? body.subtitleSrt.trim() : '';
    const removeBackground = Boolean(body?.removeBackground) && layoutType === 'classic-pip';

    return {
        ok: true,
        spec: {
            clipGcsUris,
            gameplayGcsUri,
            layoutType,
            targetRatio,
            pipPlacement,
            stackedPlacement,
            volumes,
            subtitleSrt,
            removeBackground,
        },
    };
};
