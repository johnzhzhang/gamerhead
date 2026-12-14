import test from 'node:test';
import assert from 'node:assert/strict';

import {
    clampShotDuration,
    normalizeScriptSegments,
    formatScriptFullText,
    canUseStudioExtend,
    VIDEO_JOB_UNINDEXED_FIELDS,
    serializeVideoJobContext,
    hydrateVideoJobContext,
    decideStudioQcOutcome,
    finalizeFromPriorCandidates,
    validateStudioComposeRequest,
} from '../lib/studio.js';
import { planShotDurations, buildShotPlan } from '../lib/autopilot.js';

test('clampShotDuration honours Omni 3–10s grid and Veo 4/6/8s grid', () => {
    assert.equal(clampShotDuration(10, { minShot: 3, maxShot: 10, step: 1 }), 10);
    assert.equal(clampShotDuration(9, { minShot: 3, maxShot: 10, step: 1 }), 9);
    assert.equal(clampShotDuration(2, { minShot: 3, maxShot: 10, step: 1 }), 3);
    assert.equal(clampShotDuration(15, { minShot: 3, maxShot: 10, step: 1 }), 10);
    assert.equal(clampShotDuration(9, { minShot: 4, maxShot: 8, step: 2 }), 8);
    assert.equal(clampShotDuration(5, { minShot: 4, maxShot: 8, step: 2 }), 6);
    assert.equal(clampShotDuration(3, { minShot: 4, maxShot: 8, step: 2 }), 4);
});

test('normalizeScriptSegments binds exact shotPlan, preserves mood fields, and sanitizes actions', () => {
    const durations = planShotDurations(46.2, { maxShot: 10, minShot: 3, step: 1 });
    assert.deepEqual(durations, [10, 9, 9, 9, 9]);
    const shotPlan = buildShotPlan(durations, 'Normal');

    const raw = shotPlan.map((slot, i) => ({
        id: 99 + i,
        startTime: '99:99',
        endTime: '99:99',
        duration: 4, // model drifted — should snap to shotPlan
        sceneMood: i === 0 ? 'dramatic_sad' : (i === 4 ? 'relieved_hopeful' : 'invalid_mood'),
        vocalTone: 'concerned, urgent',
        facialExpression: 'furrowed brows',
        prompt: i === 4
            ? 'Streamer holds up the phone screen to the camera and points down at the download link.'
            : 'Streamer reacts with worried eyes.',
        dialogue: `Line ${i + 1} spoken naturally.`,
    }));

    const out = normalizeScriptSegments(raw, {
        shotPlan,
        targetSeconds: 46,
        gamingDevice: 'PC',
        avatarPrompt: '在广场上手持手机',
    });

    assert.equal(out.length, 5);
    assert.deepEqual(out.map((s) => s.duration), [10, 9, 9, 9, 9]);
    assert.equal(out[0].startTime, shotPlan[0].startTime);
    assert.equal(out[0].endTime, shotPlan[0].endTime);
    assert.equal(out[0].sceneMood, 'dramatic_sad');
    assert.equal(out[1].sceneMood, '');
    assert.equal(out[4].sceneMood, 'relieved_hopeful');
    assert.equal(out[0].vocalTone, 'concerned, urgent');
    assert.doesNotMatch(out[4].prompt, /download link/i);
    assert.doesNotMatch(out[4].prompt, /phone screen to the camera/i);
});

test('formatScriptFullText includes mood line when present and stays compact when absent', () => {
    const text = formatScriptFullText([
        { id: 1, startTime: '00:00', duration: 9, sceneMood: 'dramatic_sad', vocalTone: 'worried', prompt: 'Brows furrowed', dialogue: 'She is freezing!' },
        { id: 2, startTime: '00:09', duration: 8, prompt: 'Nods warmly', dialogue: 'Try it today.' },
    ]);
    assert.match(text, /\[Mood: dramatic_sad · worried\]/);
    assert.match(text, /\[Duration: 9s\]/);
    assert.doesNotMatch(text.split('[00:09]')[1], /\[Mood:/);
});

test('canUseStudioExtend enforces bucket allowlist, Omni model, and <=10s limit', () => {
    assert.deepEqual(
        canUseStudioExtend({
            enableExtend: true,
            prevClipGcsUri: 'gs://my-app-bucket/videos/shot1.mp4',
            ownBucket: 'my-app-bucket',
            modelId: 'gemini-omni-1.2-flash',
            secs: 10,
        }),
        { ok: true, uri: 'gs://my-app-bucket/videos/shot1.mp4' },
    );

    // Foreign bucket SSRF rejected
    assert.equal(
        canUseStudioExtend({
            enableExtend: true,
            prevClipGcsUri: 'gs://evil-bucket/videos/shot1.mp4',
            ownBucket: 'my-app-bucket',
            modelId: 'gemini-omni-1.2-flash',
            secs: 9,
        }).ok,
        false,
    );

    // >10s rejected (Omni extend cap is 10s)
    assert.equal(
        canUseStudioExtend({
            enableExtend: true,
            prevClipGcsUri: 'gs://my-app-bucket/videos/shot1.mp4',
            ownBucket: 'my-app-bucket',
            modelId: 'gemini-omni-1.2-flash',
            secs: 12,
        }).ok,
        false,
    );

    // Veo model rejected
    assert.equal(
        canUseStudioExtend({
            enableExtend: true,
            prevClipGcsUri: 'gs://my-app-bucket/videos/shot1.mp4',
            ownBucket: 'my-app-bucket',
            modelId: 'veo-3.1-fast-generate-001',
            secs: 8,
        }).ok,
        false,
    );

    // Disabled toggle rejected
    assert.equal(
        canUseStudioExtend({
            enableExtend: false,
            prevClipGcsUri: 'gs://my-app-bucket/videos/shot1.mp4',
            ownBucket: 'my-app-bucket',
            modelId: 'gemini-omni-1.2-flash',
            secs: 8,
        }).ok,
        false,
    );
});

test('VideoJob context serializes large fields unindexed and hydrates legacy entities safely', () => {
    const serialized = serializeVideoJobContext({
        prompt: 'A'.repeat(2500),
        frameUri: 'gs://b/frames/1.jpg',
        ratio: '9:16',
        secs: 9,
        wantedResolution: '720p',
        isExtension: true,
        prevClipGcsUri: 'gs://b/videos/prev.mp4',
        enableQc: true,
        qcAttempt: 1,
        maxQcRetries: 1,
        isFinalShot: true,
        gamingDevice: 'Mobile (Vertical)',
        avatarPrompt: 'Outdoor plaza holding phone',
        toneMode: 'empathetic',
        dialoguePacing: 'Normal',
        removeBackground: true,
        originalDialogue: 'Original long spoken line',
        segment: { id: 2, duration: 9, sceneMood: 'dramatic_sad', prompt: 'Worried look', dialogue: 'Trimmed spoken line' },
        qcFeedback: ['Avoid cutoff'],
        initialFailedIssues: ['speech_cutoff'],
        candidates: [{ gcsUri: 'gs://b/videos/c0.mp4', extended: true, dialogue: 'Original long spoken line', qc: { pass: false, score: 50, issues: ['speech_cutoff'] } }],
    });

    for (const field of ['prompt', 'avatarPrompt', 'originalDialogue', 'segmentJson', 'qcFeedbackJson', 'initialFailedIssuesJson', 'candidatesJson']) {
        assert.ok(VIDEO_JOB_UNINDEXED_FIELDS.includes(field), `${field} must be excluded from Datastore indexes`);
    }

    const hydrated = hydrateVideoJobContext(serialized);
    assert.equal(hydrated.isExtension, true);
    assert.equal(hydrated.removeBackground, true);
    assert.equal(hydrated.prevClipGcsUri, 'gs://b/videos/prev.mp4');
    assert.equal(hydrated.segment.sceneMood, 'dramatic_sad');
    assert.deepEqual(hydrated.initialFailedIssues, ['speech_cutoff']);
    assert.equal(hydrated.candidates.length, 1);

    // Legacy pre-v1.9 Datastore entity without JSON parity fields
    const legacy = hydrateVideoJobContext({
        prompt: 'old prompt',
        frameUri: 'gs://b/frames/old.png',
        ratio: '16:9',
        secs: 8,
        blockRetries: 1,
    });
    assert.equal(legacy.isExtension, false);
    assert.equal(legacy.removeBackground, false);
    assert.equal(legacy.enableQc, false);
    assert.equal(legacy.segment, null);
    assert.deepEqual(legacy.candidates, []);
});

test('decideStudioQcOutcome passes, triggers retry with cutoff trim, and repairs on retake', () => {
    const baseJob = {
        qcAttempt: 0,
        maxQcRetries: 1,
        originalDialogue: 'Original line that ran slightly too long at the end of the shot.',
        segment: {
            id: 1,
            duration: 9,
            sceneMood: 'dramatic_sad',
            dialogue: 'Original line that ran slightly too long at the end of the shot.',
        },
        initialFailedIssues: [],
        candidates: [],
    };

    // 1. Clean pass on attempt 0 → finalize immediately
    const passRes = decideStudioQcOutcome({
        job: baseJob,
        gcsUri: 'gs://b/videos/pass.mp4',
        extended: true,
        qc: { checked: true, pass: true, score: 100, issues: [], summary: 'Clean' },
    });
    assert.equal(passRes.action, 'finalize');
    assert.equal(passRes.payload.done, true);
    assert.equal(passRes.payload.videoUri, 'gs://b/videos/pass.mp4');
    assert.equal(passRes.payload.extended, true);
    assert.equal(passRes.payload.qc.pass, true);
    assert.equal(passRes.payload.qc.retries, 0);
    assert.equal(passRes.payload.updatedDialogue, undefined);

    // 2. speech_cutoff on attempt 0 with budget → retry + needsDialogueTrim
    const fail0 = decideStudioQcOutcome({
        job: baseJob,
        gcsUri: 'gs://b/videos/cut.mp4',
        extended: true,
        qc: { checked: true, pass: false, score: 65, issues: ['speech_cutoff'], summary: 'Cut at end' },
    });
    assert.equal(fail0.action, 'retry');
    assert.equal(fail0.nextAttempt, 1);
    assert.equal(fail0.needsDialogueTrim, true);
    assert.deepEqual(fail0.initialFailedIssues, ['speech_cutoff']);
    assert.equal(fail0.candidates.length, 1);

    // 3. Attempt 1 passes after dialogue trim → finalize with repairedIssues + updatedDialogue
    const retryJob = {
        ...baseJob,
        qcAttempt: fail0.nextAttempt,
        initialFailedIssues: fail0.initialFailedIssues,
        candidates: fail0.candidates,
        segment: { ...baseJob.segment, dialogue: 'Trimmed line that finishes cleanly.' },
    };
    const pass1 = decideStudioQcOutcome({
        job: retryJob,
        gcsUri: 'gs://b/videos/repaired.mp4',
        extended: true,
        qc: { checked: true, pass: true, score: 100, issues: [], summary: 'Clean retake' },
    });
    assert.equal(pass1.action, 'finalize');
    assert.equal(pass1.payload.videoUri, 'gs://b/videos/repaired.mp4');
    assert.equal(pass1.payload.qc.pass, true);
    assert.equal(pass1.payload.qc.retries, 1);
    assert.deepEqual(pass1.payload.qc.repairedIssues, ['speech_cutoff']);
    assert.equal(pass1.payload.updatedDialogue, 'Trimmed line that finishes cleanly.');

    // 4. If attempt 1 fails with an error, finalizeFromPriorCandidates rescues attempt 0
    const rescued = finalizeFromPriorCandidates(retryJob);
    assert.ok(rescued);
    assert.equal(rescued.videoUri, 'gs://b/videos/cut.mp4');
    assert.equal(rescued.qc.pass, false);
    assert.equal(finalizeFromPriorCandidates(baseJob), null);
});

test('validateStudioComposeRequest validates own-bucket URIs, layouts, and volumes', () => {
    // Missing bucket → 503
    assert.equal(
        validateStudioComposeRequest({ clipGcsUris: ['gs://b/v1.mp4'] }, { ownBucket: '' }).status,
        503,
    );

    // Valid PiP mix with cutout + subtitles
    const okMix = validateStudioComposeRequest({
        clipGcsUris: ['gs://my-bucket/videos/c1.mp4', 'gs://my-bucket/videos/c2.mp4'],
        gameplayGcsUri: 'gs://my-bucket/studio/uploads/1/gameplay.mp4',
        layoutType: 'classic-pip',
        targetRatio: '9:16',
        pipPlacement: 'bottom-right',
        volumes: { streamer: 1.5, gameplay: 0.25 },
        removeBackground: true,
        subtitleSrt: '1\n00:00:00,000 --> 00:00:05,000\nHello',
    }, { ownBucket: 'my-bucket' });
    assert.equal(okMix.ok, true);
    assert.equal(okMix.spec.removeBackground, true);
    assert.equal(okMix.spec.volumes.streamer, 1.5);
    assert.equal(okMix.spec.volumes.gameplay, 0.25);

    // Foreign clip bucket blocked (SSRF / cross-bucket guard)
    const badClip = validateStudioComposeRequest({
        clipGcsUris: ['gs://evil-bucket/videos/c1.mp4'],
        gameplayGcsUri: 'gs://my-bucket/studio/uploads/1/gameplay.mp4',
        layoutType: 'classic-pip',
    }, { ownBucket: 'my-bucket' });
    assert.equal(badClip.ok, false);
    assert.equal(badClip.status, 403);

    // Foreign gameplay bucket blocked
    const badGameplay = validateStudioComposeRequest({
        clipGcsUris: ['gs://my-bucket/videos/c1.mp4'],
        gameplayGcsUri: 'gs://other-bucket/gp.mp4',
        layoutType: 'stacked',
    }, { ownBucket: 'my-bucket' });
    assert.equal(badGameplay.ok, false);
    assert.equal(badGameplay.status, 403);

    // Streamer-only needs no gameplayGcsUri and drops removeBackground
    const streamerOnly = validateStudioComposeRequest({
        clipGcsUris: ['gs://my-bucket/videos/c1.mp4'],
        layoutType: 'streamer-only',
        removeBackground: true,
        volumes: { streamer: 99, gameplay: -5 },
    }, { ownBucket: 'my-bucket' });
    assert.equal(streamerOnly.ok, true);
    assert.equal(streamerOnly.spec.gameplayGcsUri, null);
    assert.equal(streamerOnly.spec.removeBackground, false);
    assert.equal(streamerOnly.spec.volumes.streamer, 2);
    assert.equal(streamerOnly.spec.volumes.gameplay, 0);
});
