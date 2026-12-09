/**
 * Tests for lib/autopilot-job.js — the job state machine.
 *
 * The two properties worth the most here are the ones that cost money if wrong:
 *   - no automatic path may cross the avatar approval gate
 *   - the clip ceiling and the Veo budget must actually bound spending
 * Both are asserted directly, with no generation involved.
 *
 * Run: npm test
 */

import test from 'node:test';
import assert from 'node:assert';

import {
    JOB_STATUS,
    VARIANT_STAGE,
    ACTION,
    validateJobSpec,
    createJob,
    nextAction,
    isTerminal,
    setAvatarCandidates,
    regenerateAvatar,
    useUploadedAvatar,
    approveAvatar,
    avatarUriForVariant,
    startFrameUriForClip,
    applyMoodFrame,
    seriousMoodFrameKeyForVariant,
    applyScript,
    applyClip,
    applyCompose,
    failVariant,
    finalise,
    cancelJob,
    canUseVeo,
    summarise,
    actionKey,
    GAMING_DEVICES,
    DIALOGUE_PACING,
    LEASE_TTL_MS,
    activeLeaseKeys,
    acquireLease,
    renewLease,
    releaseLease,
    failAction,
    reserveVeo,
    isActionOutstanding,
    gameplaysOf,
    totalVariants,
    gameplayForVariant,
    briefForVariant,
} from '../lib/autopilot-job.js';

const BUCKET = 'test-bucket';
const LIMITS = { maxBatch: 10, maxClipsPerJob: 60, ownBucket: BUCKET };

const goodSpec = (over = {}) => ({
    gameTitle: 'Blockfall',
    gameUrl: 'https://example.com/blockfall',
    callToAction: 'Play free now',
    targetRatio: '16:9',
    layoutType: 'classic-pip',
    pipPlacement: 'bottom-left',
    variantCount: 2,
    gameplayGcsUri: `gs://${BUCKET}/autopilot/uploads/u1/gameplay.mp4`,
    avatarPrompt: 'An energetic streamer in a neon room',
    ...over,
});

const makeJob = (over = {}) => {
    const v = validateJobSpec(goodSpec(over), LIMITS);
    assert.strictEqual(v.ok, true, `spec should validate: ${v.error || ''}`);
    return createJob({ id: 'job-1', ownerEmail: 'a@b.c', spec: v.spec });
};

const segments = (n) => Array.from({ length: n }, (_, i) => ({
    id: i + 1, startTime: '0:00', endTime: '0:08', duration: 8,
    prompt: 'waves', dialogue: 'hello',
}));

/** Drive a job to the point where clips are being produced. */
const runningJob = (variantCount = 2, shots = 3) => {
    let job = makeJob({ variantCount });
    job = setAvatarCandidates(job, [{ gcsUri: `gs://${BUCKET}/a.png` }]);
    const app = approveAvatar(job, [0]);
    job = app.job;
    for (let i = 0; i < variantCount; i += 1) {
        const r = applyScript(job, i, segments(shots), { maxClipsPerJob: 60 });
        assert.strictEqual(r.ok, true);
        job = r.job;
    }
    return job;
};

// ── spec validation ──────────────────────────────────────────────────────────

test('a complete spec validates and is normalised', () => {
    const r = validateJobSpec(goodSpec(), LIMITS);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.spec.variantMode, 'vary-script');
    assert.strictEqual(r.spec.pipPlacement, 'bottom-left');
    assert.strictEqual(r.spec.volumes.gameplay, 0.4, 'gameplay defaults to being ducked');
    assert.strictEqual(r.spec.volumes.streamer, 1);
});

test('gameTitle and avatarPrompt are mandatory', () => {
    assert.match(validateJobSpec(goodSpec({ gameTitle: '  ' }), LIMITS).error, /gameTitle/);
    assert.match(validateJobSpec(goodSpec({ avatarPrompt: '' }), LIMITS).error, /avatarPrompt/);
});

test('ratio and layout are constrained', () => {
    assert.match(validateJobSpec(goodSpec({ targetRatio: '4:3' }), LIMITS).error, /targetRatio/);
    assert.match(validateJobSpec(goodSpec({ layoutType: 'mosaic' }), LIMITS).error, /layoutType/);
    assert.match(
        validateJobSpec(goodSpec({ pipPlacement: 'middle' }), LIMITS).error,
        /pipPlacement/
    );
});

test('stacked placement must match the orientation', () => {
    const wide = validateJobSpec(
        goodSpec({ layoutType: 'stacked', targetRatio: '16:9', stackedPlacement: 'top' }), LIMITS
    );
    assert.strictEqual(wide.ok, false, '16:9 stacked splits left/right, not top/bottom');

    const tall = validateJobSpec(
        goodSpec({ layoutType: 'stacked', targetRatio: '9:16', stackedPlacement: 'top' }), LIMITS
    );
    assert.strictEqual(tall.ok, true);

    // defaults are filled per orientation
    const wideDefault = validateJobSpec(
        goodSpec({ layoutType: 'stacked', targetRatio: '16:9' }), LIMITS
    );
    assert.strictEqual(wideDefault.spec.stackedPlacement, 'left');
});

test('variantCount is bounded by the configured batch maximum', () => {
    assert.match(validateJobSpec(goodSpec({ variantCount: 0 }), LIMITS).error, /positive integer/);
    assert.match(validateJobSpec(goodSpec({ variantCount: 2.5 }), LIMITS).error, /positive integer/);
    assert.match(validateJobSpec(goodSpec({ variantCount: 11 }), LIMITS).error, /exceeds the maximum/);
    assert.strictEqual(validateJobSpec(goodSpec({ variantCount: 10 }), LIMITS).ok, true);
});

test('gameplay must live in the application bucket', () => {
    assert.match(
        validateJobSpec(goodSpec({ gameplayGcsUri: 'gs://other/x.mp4' }), LIMITS).error,
        /application bucket/
    );
    assert.match(
        validateJobSpec(goodSpec({ gameplayGcsUri: undefined }), LIMITS).error,
        /gameplayGcsUri/
    );
});

test('streamer-only needs no gameplay footage', () => {
    const r = validateJobSpec(
        goodSpec({ layoutType: 'streamer-only', gameplayGcsUri: undefined }), LIMITS
    );
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.spec.gameplayGcsUri, null);
});

test('the clip ceiling rejects a batch that is too large up front', () => {
    // 10 variants x 4 assumed shots = 40 clips; a ceiling of 20 must refuse it.
    const r = validateJobSpec(goodSpec({ variantCount: 10 }), { ...LIMITS, maxClipsPerJob: 20 });
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /over the 20 limit/);
});

// ── the human gate ───────────────────────────────────────────────────────────

test('a new job asks for an avatar first', () => {
    const job = makeJob();
    assert.strictEqual(job.status, JOB_STATUS.CREATED);
    assert.strictEqual(nextAction(job).type, ACTION.GENERATE_AVATAR);
});

test('once candidates exist the job waits for a human', () => {
    let job = makeJob();
    job = setAvatarCandidates(job, [{ gcsUri: `gs://${BUCKET}/a.png` }]);
    assert.strictEqual(job.status, JOB_STATUS.AWAITING_AVATAR);
    assert.strictEqual(nextAction(job).type, ACTION.WAIT_APPROVAL);
});

test('NO automatic action crosses the gate, however many times it is asked', () => {
    let job = makeJob();
    job = setAvatarCandidates(job, [{ gcsUri: `gs://${BUCKET}/a.png` }]);

    // This is the property that protects the expensive half of the pipeline:
    // tick / resume / the in-process worker all route through nextAction.
    for (let i = 0; i < 50; i += 1) {
        assert.strictEqual(
            nextAction(job).type, ACTION.WAIT_APPROVAL,
            'the gate must never resolve to work'
        );
    }
    assert.strictEqual(job.status, JOB_STATUS.AWAITING_AVATAR);
    assert.strictEqual(job.counters.veoUsed, 0);
    assert.ok(job.variants.every((v) => v.stage === VARIANT_STAGE.PENDING),
        'no variant may start before approval');
});

test('regenerating keeps the job at the gate and can change the prompt', () => {
    let job = makeJob();
    job = setAvatarCandidates(job, [{ gcsUri: `gs://${BUCKET}/a1.png` }]);
    job = regenerateAvatar(job, [{ gcsUri: `gs://${BUCKET}/a2.png` }], { prompt: 'calmer streamer' });

    assert.strictEqual(job.status, JOB_STATUS.AWAITING_AVATAR);
    assert.strictEqual(job.avatar.regenCount, 1);
    assert.strictEqual(job.avatar.candidates[0].gcsUri, `gs://${BUCKET}/a2.png`);
    assert.strictEqual(job.spec.avatarPrompt, 'calmer streamer');
    assert.strictEqual(nextAction(job).type, ACTION.WAIT_APPROVAL);
});

test('regenerating any number of times costs no clips', () => {
    let job = makeJob();
    job = setAvatarCandidates(job, [{ gcsUri: `gs://${BUCKET}/a0.png` }]);
    for (let i = 1; i <= 25; i += 1) {
        job = regenerateAvatar(job, [{ gcsUri: `gs://${BUCKET}/a${i}.png` }]);
    }
    assert.strictEqual(job.avatar.regenCount, 25);
    assert.strictEqual(job.counters.veoUsed, 0);
    assert.strictEqual(nextAction(job).type, ACTION.WAIT_APPROVAL);
});

test('a user-supplied streamer image can replace the generated one', () => {
    let job = makeJob();
    job = setAvatarCandidates(job, [{ gcsUri: `gs://${BUCKET}/gen.png` }]);
    job = useUploadedAvatar(job, `gs://${BUCKET}/mine.png`);
    assert.strictEqual(job.avatar.source, 'uploaded');
    assert.strictEqual(job.avatar.candidates.length, 1);
    assert.strictEqual(nextAction(job).type, ACTION.WAIT_APPROVAL, 'still needs confirming');
});

test('approval is the only transition into running', () => {
    let job = makeJob();
    job = setAvatarCandidates(job, [{ gcsUri: `gs://${BUCKET}/a.png` }]);
    const r = approveAvatar(job, [0]);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.job.status, JOB_STATUS.RUNNING);
    assert.ok(r.job.avatar.approvedAt, 'approval is timestamped');
    assert.strictEqual(nextAction(r.job).type, ACTION.GENERATE_SCRIPT);
});

test('approval is refused when nothing is waiting', () => {
    const fresh = makeJob();
    const r = approveAvatar(fresh, [0]);
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /No avatar is waiting/);
    assert.strictEqual(r.job.status, JOB_STATUS.CREATED, 'job is unchanged');
});

test('approval is refused for a candidate that does not exist', () => {
    let job = makeJob();
    job = setAvatarCandidates(job, [{ gcsUri: `gs://${BUCKET}/a.png` }]);
    const r = approveAvatar(job, [7]);
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /does not exist/);
});

test('approval is refused on a cancelled job', () => {
    let job = makeJob();
    job = setAvatarCandidates(job, [{ gcsUri: `gs://${BUCKET}/a.png` }]);
    job = cancelJob(job);
    const r = approveAvatar(job, [0]);
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /already cancelled/);
});

test('vary-script gives every variant the same approved avatar', () => {
    let job = makeJob({ variantCount: 3 });
    job = setAvatarCandidates(job, [
        { gcsUri: `gs://${BUCKET}/a.png` },
        { gcsUri: `gs://${BUCKET}/b.png` },
    ]);
    job = approveAvatar(job, [1]).job;
    for (let i = 0; i < 3; i += 1) {
        assert.strictEqual(avatarUriForVariant(job, i), `gs://${BUCKET}/b.png`);
    }
});

// ── pipeline progression ─────────────────────────────────────────────────────

test('a script sizes the clip slots and clips are then requested in order', () => {
    let job = makeJob({ variantCount: 1 });
    job = setAvatarCandidates(job, [{ gcsUri: `gs://${BUCKET}/a.png` }]);
    job = approveAvatar(job, [0]).job;

    const r = applyScript(job, 0, segments(3), { maxClipsPerJob: 60 });
    assert.strictEqual(r.ok, true);
    job = r.job;
    assert.strictEqual(job.variants[0].stage, VARIANT_STAGE.CLIPS);
    assert.strictEqual(job.variants[0].clipUris.length, 3);

    let a = nextAction(job);
    assert.strictEqual(a.type, ACTION.GENERATE_CLIP);
    assert.strictEqual(a.clipIdx, 0);

    job = applyClip(job, 0, 0, `gs://${BUCKET}/c0.mp4`);
    a = nextAction(job);
    assert.strictEqual(a.clipIdx, 1, 'the next missing clip is picked up');

    job = applyClip(job, 0, 1, `gs://${BUCKET}/c1.mp4`);
    job = applyClip(job, 0, 2, `gs://${BUCKET}/c2.mp4`);
    assert.strictEqual(job.variants[0].stage, VARIANT_STAGE.COMPOSE);
    assert.strictEqual(nextAction(job).type, ACTION.COMPOSE);

    job = applyCompose(job, 0, `gs://${BUCKET}/final.mp4`);
    assert.strictEqual(job.variants[0].stage, VARIANT_STAGE.DONE);
    assert.strictEqual(nextAction(job).type, ACTION.FINALISE);
});

test('an empty script is rejected rather than producing a zero-clip variant', () => {
    const job = runningJob(1, 3);
    const r = applyScript(job, 0, [], { maxClipsPerJob: 60 });
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /no segments/);
});

test('a script whose real shot count blows the ceiling fails the whole job', () => {
    let job = makeJob({ variantCount: 10 });
    job = setAvatarCandidates(job, [{ gcsUri: `gs://${BUCKET}/a.png` }]);
    job = approveAvatar(job, [0]).job;

    // Validation assumed 4 shots (40 clips, under 60). A 9-shot script would mean
    // 90 clips, so the breaker has to trip now that the truth is known.
    const r = applyScript(job, 0, segments(9), { maxClipsPerJob: 60 });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.fatal, true);
    assert.strictEqual(r.job.status, JOB_STATUS.FAILED);
    assert.match(r.error, /over the 60 limit/);
});

test('resume picks up exactly where the job stopped', () => {
    let job = runningJob(2, 2);
    job = applyClip(job, 0, 0, `gs://${BUCKET}/v0c0.mp4`);

    // Simulate an instance dying and the document being reloaded verbatim.
    const reloaded = JSON.parse(JSON.stringify(job));
    const a = nextAction(reloaded);
    assert.strictEqual(a.type, ACTION.GENERATE_CLIP);
    assert.strictEqual(a.variantIdx, 0);
    assert.strictEqual(a.clipIdx, 1, 'the finished clip is not produced twice');
});

test('work is spread over variants before any is composed', () => {
    let job = runningJob(2, 1);
    // variant 0 finishes its only clip
    job = applyClip(job, 0, 0, `gs://${BUCKET}/v0.mp4`);
    // variant 1 still needs a clip, and clips come before compose
    const a = nextAction(job);
    assert.strictEqual(a.type, ACTION.GENERATE_CLIP);
    assert.strictEqual(a.variantIdx, 1);
});

// ── partial delivery ─────────────────────────────────────────────────────────

test('one failed variant does not stop the others', () => {
    let job = runningJob(2, 1);
    job = failVariant(job, 0, 'content blocked every time');
    job = applyClip(job, 1, 0, `gs://${BUCKET}/v1c0.mp4`);
    job = applyCompose(job, 1, `gs://${BUCKET}/v1.mp4`);

    assert.strictEqual(nextAction(job).type, ACTION.FINALISE);
    const done = finalise(job);
    assert.strictEqual(done.status, JOB_STATUS.PARTIAL);

    const view = summarise(done);
    assert.strictEqual(view.doneCount, 1);
    assert.strictEqual(view.failedCount, 1);
    assert.strictEqual(view.variants[0].error, 'content blocked every time');
    assert.strictEqual(view.variants[1].hasOutput, true);
});

test('all variants succeeding gives completed', () => {
    let job = runningJob(2, 1);
    for (const i of [0, 1]) {
        job = applyClip(job, i, 0, `gs://${BUCKET}/c${i}.mp4`);
        job = applyCompose(job, i, `gs://${BUCKET}/f${i}.mp4`);
    }
    assert.strictEqual(finalise(job).status, JOB_STATUS.COMPLETED);
});

test('all variants failing gives failed', () => {
    let job = runningJob(2, 1);
    job = failVariant(job, 0, 'x');
    job = failVariant(job, 1, 'y');
    assert.strictEqual(finalise(job).status, JOB_STATUS.FAILED);
});

test('a long error is truncated before it reaches storage', () => {
    let job = runningJob(1, 1);
    job = failVariant(job, 0, 'e'.repeat(5000));
    assert.ok(job.variants[0].error.length <= 500);
});

// ── Veo budget enforcement ───────────────────────────────────────────────────

test('the Veo budget is recomputed from the real shot count', () => {
    let job = makeJob({ variantCount: 10 });
    job = setAvatarCandidates(job, [{ gcsUri: `gs://${BUCKET}/a.png` }]);
    job = approveAvatar(job, [0]).job;
    // 10 variants x 4 assumed shots = 40 → budget 10
    assert.strictEqual(job.veoBudget, 10);

    // real script has 2 shots → 20 clips → budget 5
    const r = applyScript(job, 0, segments(2), { maxClipsPerJob: 60 });
    assert.strictEqual(r.job.veoBudget, 5);
});

test('Veo use is counted and the budget eventually closes', () => {
    let job = runningJob(1, 3);
    job.veoBudget = 2;
    assert.strictEqual(canUseVeo(job), true);

    job = applyClip(job, 0, 0, `gs://${BUCKET}/c0.mp4`, { usedVeo: true });
    assert.strictEqual(job.counters.veoUsed, 1);
    assert.strictEqual(canUseVeo(job), true);

    job = applyClip(job, 0, 1, `gs://${BUCKET}/c1.mp4`, { usedVeo: true });
    assert.strictEqual(job.counters.veoUsed, 2);
    assert.strictEqual(canUseVeo(job), false, 'budget exhausted, no more pay-as-you-go');

    // Omni clips still count towards nothing
    job = applyClip(job, 0, 2, `gs://${BUCKET}/c2.mp4`, { usedVeo: false });
    assert.strictEqual(job.counters.veoUsed, 2);
    assert.strictEqual(job.variants[0].veoClips, 2);
});

test('a zero budget refuses Veo outright', () => {
    const job = runningJob(1, 1);
    assert.strictEqual(canUseVeo({ ...job, veoBudget: 0 }), false);
});

// ── cancellation and terminal safety ─────────────────────────────────────────

test('cancelling stops all further work', () => {
    let job = runningJob(2, 2);
    job = cancelJob(job);
    assert.strictEqual(job.status, JOB_STATUS.CANCELLED);
    assert.strictEqual(isTerminal(job), true);
    assert.strictEqual(nextAction(job).type, ACTION.NOTHING);
});

test('transitions on a terminal job are inert', () => {
    let job = runningJob(1, 1);
    job = applyClip(job, 0, 0, `gs://${BUCKET}/c.mp4`);
    job = applyCompose(job, 0, `gs://${BUCKET}/f.mp4`);
    const done = finalise(job);

    assert.strictEqual(applyClip(done, 0, 0, 'gs://x/y.mp4').status, JOB_STATUS.COMPLETED);
    assert.strictEqual(failVariant(done, 0, 'late').variants[0].stage, VARIANT_STAGE.DONE);
    assert.strictEqual(finalise(done).status, JOB_STATUS.COMPLETED);
    assert.strictEqual(cancelJob(done).status, JOB_STATUS.COMPLETED);
    assert.strictEqual(setAvatarCandidates(done, [{ gcsUri: 'gs://x/a.png' }]).status, JOB_STATUS.COMPLETED);
});

test('summarise carries enough to identify a batch in a list', () => {
    // A history list needs a human-readable handle; ids alone are unusable.
    const job = runningJob(2, 2);
    const view = summarise(job);
    assert.strictEqual(view.gameTitle, 'Blockfall');
    assert.strictEqual(view.layoutType, 'classic-pip');
    assert.strictEqual(view.targetRatio, '16:9');
    assert.ok(view.createdAt, 'created time is exposed for sorting');
    assert.ok(view.updatedAt);
});

test('summarise exposes progress without leaking internals', () => {
    let job = runningJob(2, 2);
    job = applyClip(job, 0, 0, `gs://${BUCKET}/c.mp4`);
    const view = summarise(job);

    assert.strictEqual(view.clipProgress.total, 4);
    assert.strictEqual(view.clipProgress.ready, 1);
    assert.strictEqual(view.awaitingApproval, false);
    assert.ok(!('spec' in view), 'the raw spec is not part of the client view');
    assert.ok(!JSON.stringify(view).includes('gameplay.mp4'), 'no storage paths leak');
});

test('summarise flags the gate so the UI knows to stop and ask', () => {
    let job = makeJob();
    job = setAvatarCandidates(job, [{ gcsUri: `gs://${BUCKET}/a.png` }]);
    const view = summarise(job);
    assert.strictEqual(view.awaitingApproval, true);
    assert.strictEqual(view.status, JOB_STATUS.AWAITING_AVATAR);
    assert.strictEqual(view.avatar.candidateCount, 1);
});

// ── concurrency: workers must not be handed the same action ──────────────────

test('actionKey distinguishes every unit of work', () => {
    const keys = new Set([
        actionKey({ type: ACTION.GENERATE_CLIP, variantIdx: 0, clipIdx: 0 }),
        actionKey({ type: ACTION.GENERATE_CLIP, variantIdx: 0, clipIdx: 1 }),
        actionKey({ type: ACTION.GENERATE_CLIP, variantIdx: 1, clipIdx: 0 }),
        actionKey({ type: ACTION.COMPOSE, variantIdx: 0 }),
        actionKey({ type: ACTION.GENERATE_SCRIPT, variantIdx: 0 }),
    ]);
    assert.strictEqual(keys.size, 5, 'each action must have a distinct key');
});

test('excluding claimed actions hands out distinct clips', () => {
    const job = runningJob(2, 3);   // 2 variants x 3 clips = 6 units of work
    const claimed = new Set();
    const handed = [];

    for (let i = 0; i < 6; i += 1) {
        const a = nextAction(job, { exclude: claimed });
        assert.strictEqual(a.type, ACTION.GENERATE_CLIP, `unit ${i} should be a clip`);
        const key = actionKey(a);
        assert.ok(!claimed.has(key), 'the same clip must never be handed out twice');
        claimed.add(key);
        handed.push(`v${a.variantIdx}c${a.clipIdx}`);
    }

    assert.strictEqual(new Set(handed).size, 6, 'all six clips are distinct');
    // Once everything is claimed there is nothing left to give out.
    assert.strictEqual(nextAction(job, { exclude: claimed }).type, ACTION.NOTHING);
});

test('clips are drained variant-first so the earliest video lands soonest', () => {
    const job = runningJob(3, 2);   // 3 variants x 2 clips
    const claimed = new Set();
    const order = [];
    for (let i = 0; i < 6; i += 1) {
        const a = nextAction(job, { exclude: claimed });
        claimed.add(actionKey(a));
        order.push(`v${a.variantIdx}c${a.clipIdx}`);
    }
    // Deliberate: variant 0 is completed before variant 1 is started, so the user
    // gets a finished video while the rest are still rendering. Round-robin would
    // make every variant land at the end instead.
    assert.deepStrictEqual(order, ['v0c0', 'v0c1', 'v1c0', 'v1c1', 'v2c0', 'v2c1']);
    assert.strictEqual(new Set(order).size, 6, 'still no duplicates');
});

test('the gate ignores exclusions — it can never be worked around', () => {
    let job = makeJob();
    job = setAvatarCandidates(job, [{ gcsUri: `gs://${BUCKET}/a.png` }]);
    const claimed = new Set([actionKey({ type: ACTION.WAIT_APPROVAL })]);
    // Even if a caller claims the wait action, no work may be substituted for it.
    assert.strictEqual(nextAction(job, { exclude: claimed }).type, ACTION.WAIT_APPROVAL);
});

test('scripts are handed out before clips so every variant starts early', () => {
    let job = makeJob({ variantCount: 3 });
    job = setAvatarCandidates(job, [{ gcsUri: `gs://${BUCKET}/a.png` }]);
    job = approveAvatar(job, [0]).job;
    job = applyScript(job, 0, segments(2), { maxClipsPerJob: 60 }).job;

    const claimed = new Set();
    const first = nextAction(job, { exclude: claimed });
    assert.strictEqual(first.type, ACTION.GENERATE_SCRIPT,
        'variants without a script take priority over clips');
    claimed.add(actionKey(first));
    const second = nextAction(job, { exclude: claimed });
    assert.strictEqual(second.type, ACTION.GENERATE_SCRIPT);
});

// ── image sources for the streamer ───────────────────────────────────────────

test('a supplied streamer image removes the need for a description', () => {
    const r = validateJobSpec(
        goodSpec({ avatarPrompt: '', avatarImageGcsUri: `gs://${BUCKET}/autopilot/uploads/x/streamer.png` }),
        LIMITS,
    );
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.spec.avatarImageGcsUri, `gs://${BUCKET}/autopilot/uploads/x/streamer.png`);
});

test('with neither a description nor an image the spec is refused', () => {
    const r = validateJobSpec(goodSpec({ avatarPrompt: '', avatarImageGcsUri: null }), LIMITS);
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /avatarPrompt or avatarImageGcsUri/);
});

test('a reference image is accepted alongside a description', () => {
    const uri = `gs://${BUCKET}/autopilot/uploads/y/reference.jpg`;
    const r = validateJobSpec(goodSpec({ avatarRefGcsUri: uri }), LIMITS);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.spec.avatarRefGcsUri, uri);
});

test('image URIs outside the application bucket are refused', () => {
    for (const field of ['avatarRefGcsUri', 'avatarImageGcsUri']) {
        const r = validateJobSpec(goodSpec({ [field]: 'gs://someone-else/pic.png' }), LIMITS);
        assert.strictEqual(r.ok, false, `${field} in a foreign bucket must be refused`);
        assert.match(r.error, /application bucket/);
        // The message has to point at the upload route, not just complain.
        assert.match(r.error, /image-upload-url/);
    }
});

test('a bare filename or http URL is not accepted as an image', () => {
    for (const bad of ['reference.png', 'https://example.com/a.png', '/tmp/a.png', 42]) {
        const r = validateJobSpec(goodSpec({ avatarRefGcsUri: bad }), LIMITS);
        assert.strictEqual(r.ok, false, `${String(bad)} must be refused`);
    }
});

test('empty image fields are normalised to null rather than kept as blanks', () => {
    const r = validateJobSpec(goodSpec({ avatarRefGcsUri: '', avatarImageGcsUri: '' }), LIMITS);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.spec.avatarRefGcsUri, null);
    assert.strictEqual(r.spec.avatarImageGcsUri, null);
});

test('a supplied streamer image still has to pass the gate', () => {
    const v = validateJobSpec(
        goodSpec({ avatarPrompt: '', avatarImageGcsUri: `gs://${BUCKET}/u/streamer.png` }), LIMITS,
    );
    let job = createJob({ id: 'job-img', ownerEmail: 'a@b.c', spec: v.spec });
    // The server adopts it as the single candidate, exactly like a generated one.
    job = useUploadedAvatar(job, v.spec.avatarImageGcsUri);
    assert.strictEqual(job.status, JOB_STATUS.AWAITING_AVATAR);
    assert.strictEqual(job.avatar.source, 'uploaded');
    assert.strictEqual(nextAction(job).type, ACTION.WAIT_APPROVAL,
        'bringing your own image does not skip confirmation');
});

// ── Google Search grounding ──────────────────────────────────────────────────

test('grounding is kept when a store URL is present', () => {
    const r = validateJobSpec(goodSpec({ searchGrounding: true }), LIMITS);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.spec.searchGrounding, true);
});

test('grounding is dropped without a store URL rather than silently ignored', () => {
    // Nothing to search means the flag would mislead: the UI would claim the
    // script was grounded when it was not.
    const r = validateJobSpec(goodSpec({ searchGrounding: true, gameUrl: '' }), LIMITS);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.spec.searchGrounding, false);

    const blank = validateJobSpec(goodSpec({ searchGrounding: true, gameUrl: '   ' }), LIMITS);
    assert.strictEqual(blank.spec.searchGrounding, false);
});

test('grounding defaults to off', () => {
    assert.strictEqual(validateJobSpec(goodSpec(), LIMITS).spec.searchGrounding, false);
});

// ── fixed option sets ────────────────────────────────────────────────────────
// Device and pacing are not free text. The device changes how the streamer is
// described relating to the game, and the pacing picks a word-count table — a
// shot is a fixed 4, 6 or 8 seconds, so dialogue that runs long is cut off.

test('device and pacing accept every listed option', () => {
    for (const d of GAMING_DEVICES) {
        assert.strictEqual(validateJobSpec(goodSpec({ gamingDevice: d }), LIMITS).spec.gamingDevice, d);
    }
    for (const p of DIALOGUE_PACING) {
        assert.strictEqual(validateJobSpec(goodSpec({ dialoguePacing: p }), LIMITS).spec.dialoguePacing, p);
    }
});

test('an unknown device or pacing falls back to a sane default', () => {
    // Free text used to reach the prompt verbatim; now anything off-list becomes a
    // known value rather than silently degrading the script.
    for (const bad of ['Switch', 'punchy and fast', '', null, undefined, 42, 'PC ']) {
        const r = validateJobSpec(goodSpec({ gamingDevice: bad, dialoguePacing: bad }), LIMITS);
        assert.strictEqual(r.ok, true);
        assert.ok(GAMING_DEVICES.includes(r.spec.gamingDevice), `device fallback for ${String(bad)}`);
        assert.ok(DIALOGUE_PACING.includes(r.spec.dialoguePacing), `pacing fallback for ${String(bad)}`);
    }
});

test('the defaults are PC and Normal', () => {
    const r = validateJobSpec(goodSpec(), LIMITS);
    assert.strictEqual(r.spec.gamingDevice, 'PC');
    assert.strictEqual(r.spec.dialoguePacing, 'Normal');
});

test('the option sets match what the wizard offers', () => {
    // Divergence here would mean the two paths produce different scripts from the
    // same-looking choice.
    assert.deepStrictEqual(GAMING_DEVICES, [
        'PC', 'Console', 'Mobile (Vertical)', 'Mobile (Horizontal)', 'Hands-free (No device)',
    ]);
    assert.deepStrictEqual(DIALOGUE_PACING, ['Slow', 'Normal', 'Fast']);
});

// ── background removal (cutout mode) ─────────────────────────────────────────

test('cutout mode is kept for picture-in-picture', () => {
    const r = validateJobSpec(goodSpec({ layoutType: 'classic-pip', removeBackground: true }), LIMITS);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.spec.removeBackground, true);
});

test('cutout mode is dropped for layouts where it cannot work', () => {
    // stacked fills its whole slot with the streamer, so keying would leave a hole;
    // streamer-only has no gameplay to sit on. Silently honouring the flag there
    // would produce a broken video instead of an obvious no-op.
    for (const layout of ['stacked', 'streamer-only']) {
        const spec = layout === 'streamer-only'
            ? goodSpec({ layoutType: layout, removeBackground: true, gameplayGcsUri: undefined })
            : goodSpec({ layoutType: layout, removeBackground: true, stackedPlacement: 'left' });
        const r = validateJobSpec(spec, LIMITS);
        assert.strictEqual(r.ok, true, `${layout} spec should still validate`);
        assert.strictEqual(r.spec.removeBackground, false, `${layout} must not keep the flag`);
    }
});

test('cutout mode defaults to off', () => {
    assert.strictEqual(validateJobSpec(goodSpec(), LIMITS).spec.removeBackground, false);
});


// ── cross-instance leases ────────────────────────────────────────────────────
//
// These model the production failure: several Cloud Run instances each running
// workers on one job, with only an in-process claim set to keep them apart.

const clip = (v, c) => ({ type: ACTION.GENERATE_CLIP, variantIdx: v, clipIdx: c });

test('only one worker anywhere can lease an action', () => {
    const job = runningJob(1, 2);
    const a = acquireLease(job, clip(0, 0), 'inst-A:1', { now: 1000 });
    assert.strictEqual(a.ok, true);
    // Instance B sees the committed lease and is refused.
    const b = acquireLease(a.job, clip(0, 0), 'inst-B:1', { now: 2000 });
    assert.strictEqual(b.ok, false);
    assert.strictEqual(b.reason, 'leased');
    // A different clip is free.
    assert.strictEqual(acquireLease(a.job, clip(0, 1), 'inst-B:1', { now: 2000 }).ok, true);
});

test('leased actions are skipped by nextAction on every instance', () => {
    let job = runningJob(1, 2);
    job = acquireLease(job, clip(0, 0), 'inst-A:1', { now: Date.now() }).job;
    const next = nextAction(job, { exclude: activeLeaseKeys(job) });
    assert.deepStrictEqual([next.type, next.clipIdx], [ACTION.GENERATE_CLIP, 1]);
});

test('an expired lease is taken over, so a vanished instance does not strand work', () => {
    const job = runningJob(1, 1);
    const a = acquireLease(job, clip(0, 0), 'inst-A:1', { now: 0 });
    assert.strictEqual(acquireLease(a.job, clip(0, 0), 'inst-B:1', { now: LEASE_TTL_MS - 1 }).ok, false);
    assert.strictEqual(acquireLease(a.job, clip(0, 0), 'inst-B:1', { now: LEASE_TTL_MS + 1 }).ok, true);
    assert.strictEqual(activeLeaseKeys(a.job, { now: LEASE_TTL_MS + 1 }).size, 0);
});

test('renewal keeps a long action leased and fails once the lease is someone else’s', () => {
    const job = runningJob(1, 1);
    let j = acquireLease(job, clip(0, 0), 'inst-A:1', { now: 0 }).job;
    j = renewLease(j, clip(0, 0), 'inst-A:1', { now: LEASE_TTL_MS - 10 }).job;
    assert.strictEqual(acquireLease(j, clip(0, 0), 'inst-B:1', { now: LEASE_TTL_MS + 10 }).ok, false,
        'renewed lease still holds past the original expiry');
    const takenOver = acquireLease(j, clip(0, 0), 'inst-B:1', { now: 3 * LEASE_TTL_MS }).job;
    assert.strictEqual(renewLease(takenOver, clip(0, 0), 'inst-A:1', { now: 3 * LEASE_TTL_MS }).ok, false);
});

test('releasing removes only the caller’s own lease', () => {
    const job = runningJob(1, 2);
    let j = acquireLease(job, clip(0, 0), 'inst-A:1', { now: 0 }).job;
    j = acquireLease(j, clip(0, 1), 'inst-B:1', { now: 0 }).job;
    j = releaseLease(j, clip(0, 1), 'inst-A:1', { now: 1 });
    assert.strictEqual(activeLeaseKeys(j, { now: 1 }).size, 2, 'A cannot release B’s lease');
    j = releaseLease(j, clip(0, 0), 'inst-A:1', { now: 1 });
    assert.deepStrictEqual([...activeLeaseKeys(j, { now: 1 })], [actionKey(clip(0, 1))]);
});

test('no lease is granted for work that is already done', () => {
    let job = runningJob(1, 1);
    job = applyClip(job, 0, 0, `gs://${BUCKET}/c.mp4`);
    const r = acquireLease(job, clip(0, 0), 'inst-B:1', { now: 0 });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, 'not-needed');
    assert.strictEqual(isActionOutstanding(job, { type: ACTION.COMPOSE, variantIdx: 0 }), true);
});

test('a late duplicate clip does not replace the first one', () => {
    let job = runningJob(1, 2);
    job = applyClip(job, 0, 0, `gs://${BUCKET}/first.mp4`);
    job = applyClip(job, 0, 0, `gs://${BUCKET}/duplicate.mp4`, { usedVeo: true });
    assert.strictEqual(job.variants[0].clipUris[0], `gs://${BUCKET}/first.mp4`);
    assert.strictEqual(job.counters.veoUsed, 0, 'a discarded duplicate is not counted');
});

test('a late duplicate composite does not overwrite the delivered video', () => {
    let job = runningJob(1, 1);
    job = applyClip(job, 0, 0, `gs://${BUCKET}/c.mp4`);
    job = applyCompose(job, 0, `gs://${BUCKET}/final-1.mp4`);
    job = applyCompose(job, 0, `gs://${BUCKET}/final-2.mp4`);
    assert.strictEqual(job.variants[0].finalUri, `gs://${BUCKET}/final-1.mp4`);
});

test('a duplicate worker’s failure cannot fail a variant that already moved on', () => {
    // The observed failure: clips all done, variant in compose, then a duplicate
    // worker's Veo error marked the whole variant failed.
    let job = runningJob(1, 1);
    job = acquireLease(job, clip(0, 0), 'inst-A:1', { now: Date.now() }).job;
    job = applyClip(job, 0, 0, `gs://${BUCKET}/c.mp4`);
    assert.strictEqual(job.variants[0].stage, VARIANT_STAGE.COMPOSE);
    assert.strictEqual(failAction(job, clip(0, 0), 'inst-B:1', 'Veo returned no video'), null);
    assert.strictEqual(failAction(job, clip(0, 0), 'inst-A:1', 'too late'), null,
        'even the holder cannot fail work that is already complete');
});

test('the lease holder still fails a variant when its own work fails', () => {
    let job = runningJob(1, 2);
    job = acquireLease(job, clip(0, 0), 'inst-A:1', { now: Date.now() }).job;
    const failed = failAction(job, clip(0, 0), 'inst-A:1', 'blocked');
    assert.strictEqual(failed.variants[0].stage, VARIANT_STAGE.FAILED);
    assert.strictEqual(failAction(job, clip(0, 0), 'inst-B:1', 'blocked'), null,
        'a non-holder cannot, while the lease is live');
});

test('Veo is reserved against the budget before it is called', () => {
    // Every worker reads the same job; reservations are serialised by the
    // transaction, so the budget holds however many ask at once.
    let job = runningJob(3, 4);
    assert.ok(job.veoBudget > 0);
    let granted = 0;
    for (let i = 0; i < 12; i += 1) {
        const r = reserveVeo(job);
        if (r.ok) { granted += 1; job = r.job; }
    }
    assert.strictEqual(granted, job.veoBudget);
    assert.strictEqual(job.counters.veoUsed, job.veoBudget);
});

test('a reserved Veo clip is not counted a second time when it lands', () => {
    let job = runningJob(1, 2);
    job = reserveVeo(job).job;
    job = applyClip(job, 0, 0, `gs://${BUCKET}/v.mp4`, { usedVeo: true, veoReserved: true });
    assert.strictEqual(job.counters.veoUsed, 1);
    assert.strictEqual(job.variants[0].veoClips, 1, 'the variant still records it came from Veo');
});


// ── several recordings in one batch ──────────────────────────────────────────

const gp = (n, over = {}) => ({ gcsUri: `gs://${BUCKET}/autopilot/uploads/u${n}/gameplay.mp4`, ...over });
const multiSpec = (over = {}) => goodSpec({ gameplayGcsUri: undefined, gameplays: [gp(1), gp(2), gp(3)], variantCount: 3, ...over });

test('a single gameplayGcsUri is still accepted and means one recording', () => {
    const r = validateJobSpec(goodSpec({ variantCount: 3 }), LIMITS);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.spec.gameplays.length, 1);
    assert.strictEqual(r.spec.gameplays[0].gcsUri, goodSpec().gameplayGcsUri);
    assert.strictEqual(r.spec.gameplayGcsUri, goodSpec().gameplayGcsUri, 'legacy field kept for old readers');
    const job = createJob({ id: 'j', ownerEmail: 'a@b.c', spec: r.spec });
    assert.strictEqual(job.variants.length, 3);
    assert.ok(job.variants.every((v) => v.gameplayIdx === 0));
    assert.deepStrictEqual(job.variants.map((v) => v.angleIdx), [0, 1, 2], 'angles as before');
});

test('several recordings each get the requested variants', () => {
    const r = validateJobSpec(multiSpec(), LIMITS);
    assert.strictEqual(r.ok, true);
    const job = createJob({ id: 'j', ownerEmail: 'a@b.c', spec: r.spec });
    assert.strictEqual(job.variants.length, 9);
    assert.deepStrictEqual(job.variants.map((v) => v.gameplayIdx), [0, 0, 0, 1, 1, 1, 2, 2, 2]);
    assert.deepStrictEqual(job.variants.map((v) => v.angleIdx), [0, 1, 2, 0, 1, 2, 0, 1, 2],
        'each recording gets the same spread of creative angles');
    assert.strictEqual(gameplayForVariant(job, 4).gcsUri, gp(2).gcsUri);
    assert.strictEqual(summarise(job).variantCount, 9);
    assert.strictEqual(summarise(job).variantsPerGameplay, 3);
    assert.deepStrictEqual(summarise(job).variants.map((v) => v.gameplayIdx), [0, 0, 0, 1, 1, 1, 2, 2, 2]);
});

test('the 10-video ceiling counts recordings × variants', () => {
    assert.strictEqual(validateJobSpec(multiSpec({ variantCount: 3 }), LIMITS).ok, true, '3 × 3 = 9');
    const over = validateJobSpec(multiSpec({ variantCount: 4 }), LIMITS);
    assert.strictEqual(over.ok, false);
    assert.match(over.error, /3 recordings × 4 variants = 12 videos/);
    const many = validateJobSpec(goodSpec({ gameplayGcsUri: undefined, gameplays: Array.from({ length: 11 }, (_, i) => gp(i)), variantCount: 1 }), LIMITS);
    assert.strictEqual(many.ok, false);
    assert.strictEqual(validateJobSpec(goodSpec({ gameplayGcsUri: undefined, gameplays: Array.from({ length: 10 }, (_, i) => gp(i)), variantCount: 1 }), LIMITS).ok, true);
});

test('every recording must be an uploaded object, and none may repeat', () => {
    const bad = validateJobSpec(multiSpec({ gameplays: [gp(1), { gcsUri: 'gs://other/x.mp4' }] }), LIMITS);
    assert.match(bad.error, /Recording 2: .*application bucket/);
    assert.match(validateJobSpec(multiSpec({ gameplays: [gp(1), gp(1)] }), LIMITS).error, /more than once/);
});

test('a recording can be of a different game, and inherits what it does not set', () => {
    const r = validateJobSpec(multiSpec({
        gameplays: [gp(1), gp(2, { gameTitle: 'Royal Match', gameUrl: 'https://example.com/royal', callToAction: 'Play Royal Match free' }), gp(3, { gameTitle: 'Blockfall 2' })],
        variantCount: 1, searchGrounding: true,
    }), LIMITS);
    assert.strictEqual(r.ok, true);
    const job = createJob({ id: 'j', ownerEmail: 'a@b.c', spec: r.spec });
    const b0 = briefForVariant(job, 0); const b1 = briefForVariant(job, 1); const b2 = briefForVariant(job, 2);
    assert.deepStrictEqual([b0.gameTitle, b0.gameUrl, b0.callToAction], ['Blockfall', 'https://example.com/blockfall', 'Play free now'], 'job brief');
    assert.deepStrictEqual([b1.gameTitle, b1.gameUrl, b1.callToAction], ['Royal Match', 'https://example.com/royal', 'Play Royal Match free'], 'own brief');
    assert.deepStrictEqual([b2.gameTitle, b2.gameUrl, b2.callToAction], ['Blockfall 2', 'https://example.com/blockfall', 'Play free now'], 'title overridden, rest inherited');
    assert.strictEqual(b1.gameplayGcsUri, gp(2).gcsUri);
    assert.ok([b0, b1, b2].every((b) => b.searchGrounding));
    assert.deepStrictEqual(summarise(job).gameplays.map((g) => g.gameTitle), ['Blockfall', 'Royal Match', 'Blockfall 2']);
});

test('grounding is decided per recording by whether it has a store page', () => {
    const r = validateJobSpec(multiSpec({
        gameUrl: '', searchGrounding: true, variantCount: 1,
        gameplays: [gp(1), gp(2, { gameUrl: 'https://example.com/other' })],
    }), LIMITS);
    assert.strictEqual(r.spec.searchGrounding, true, 'kept: one recording has a store page');
    const job = createJob({ id: 'j', ownerEmail: 'a@b.c', spec: r.spec });
    assert.strictEqual(briefForVariant(job, 0).searchGrounding, false);
    assert.strictEqual(briefForVariant(job, 1).searchGrounding, true);
});

test('a job stored before multi-recording support reads as one recording', () => {
    // The shape Datastore holds for every existing batch: no gameplays, no
    // gameplayIdx or angleIdx on the variants.
    const legacy = {
        id: 'old', ownerEmail: 'a@b.c', status: 'running', spec: { ...goodSpec({ variantCount: 2 }), gameplays: undefined },
        avatar: { candidates: [], approvedIdx: [] },
        variants: [0, 1].map((idx) => ({ idx, stage: 'pending', scriptSegments: null, clipUris: [], finalUri: null, error: null, veoClips: 0 })),
        counters: { veoUsed: 0 }, veoBudget: 4,
    };
    assert.strictEqual(gameplaysOf(legacy.spec).length, 1);
    assert.strictEqual(totalVariants(legacy.spec), 2);
    assert.strictEqual(gameplayForVariant(legacy, 1).gcsUri, legacy.spec.gameplayGcsUri);
    assert.strictEqual(briefForVariant(legacy, 1).angleIdx, 1, 'idx stands in for the angle');
    assert.strictEqual(summarise(legacy).variantCount, 2);
    assert.strictEqual(summarise(legacy).variants[1].gameplayIdx, 0);
});

test('the clip ceiling and Veo budget scale with every video in the batch', () => {
    const job = createJob({ id: 'j', ownerEmail: 'a@b.c', spec: validateJobSpec(multiSpec(), LIMITS).spec });
    const single = createJob({ id: 's', ownerEmail: 'a@b.c', spec: validateJobSpec(goodSpec({ variantCount: 3 }), LIMITS).spec });
    assert.ok(job.veoBudget > single.veoBudget, 'nine videos get more Veo headroom than three');
    let j = setAvatarCandidates(job, [{ gcsUri: `gs://${BUCKET}/a.png` }]);
    j = approveAvatar(j, [0]).job;
    const r = applyScript(j, 0, segments(7), { maxClipsPerJob: 60 });
    assert.strictEqual(r.ok, false, '7 shots × 9 videos = 63 clips, over 60');
    assert.match(r.error, /9 videos/);
});

test('streamer-only needs no recording at all', () => {
    const r = validateJobSpec(goodSpec({ layoutType: 'streamer-only', gameplayGcsUri: undefined, variantCount: 4 }), LIMITS);
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(r.spec.gameplays, []);
    assert.strictEqual(createJob({ id: 'j', ownerEmail: 'a@b.c', spec: r.spec }).variants.length, 4);
});

// ── a full clip queue must not hold back finished variants ───────────────────

test('with clip slots full a worker is handed a composite, not the next clip', () => {
    // The production case: variant 0's clips are done while variant 1 still has
    // clips outstanding. Clip actions come first in the queue, so without
    // skipTypes a worker blocked on full clip slots only ever saw clips.
    let job = runningJob(2, 2);
    job = applyClip(job, 0, 0, `gs://${BUCKET}/a.mp4`);
    job = applyClip(job, 0, 1, `gs://${BUCKET}/b.mp4`);
    assert.strictEqual(job.variants[0].stage, VARIANT_STAGE.COMPOSE);
    assert.strictEqual(nextAction(job).type, ACTION.GENERATE_CLIP, 'default order is unchanged');
    const a = nextAction(job, { skipTypes: new Set([ACTION.GENERATE_SCRIPT, ACTION.GENERATE_CLIP]) });
    assert.deepStrictEqual([a.type, a.variantIdx], [ACTION.COMPOSE, 0]);
});

test('with composite slots full a worker still gets clips', () => {
    let job = runningJob(2, 2);
    job = applyClip(job, 0, 0, `gs://${BUCKET}/a.mp4`);
    job = applyClip(job, 0, 1, `gs://${BUCKET}/b.mp4`);
    const a = nextAction(job, { skipTypes: new Set([ACTION.COMPOSE]) });
    assert.deepStrictEqual([a.type, a.variantIdx], [ACTION.GENERATE_CLIP, 1]);
});

test('skipping every available kind yields nothing, so the worker can tell "busy" from "done"', () => {
    const job = runningJob(1, 2);
    const all = new Set([ACTION.GENERATE_SCRIPT, ACTION.GENERATE_CLIP, ACTION.COMPOSE]);
    assert.strictEqual(nextAction(job, { skipTypes: all }).type, ACTION.NOTHING);
    assert.notStrictEqual(nextAction(job).type, ACTION.NOTHING, 'there is work, just no capacity');
});

test('skipped kinds never hide the approval gate or the final step', () => {
    let gated = makeJob();
    gated = setAvatarCandidates(gated, [{ gcsUri: `gs://${BUCKET}/a.png` }]);
    const all = new Set([ACTION.GENERATE_SCRIPT, ACTION.GENERATE_CLIP, ACTION.COMPOSE]);
    assert.strictEqual(nextAction(gated, { skipTypes: all }).type, ACTION.WAIT_APPROVAL);
    let job = runningJob(1, 1);
    job = applyClip(job, 0, 0, `gs://${BUCKET}/a.mp4`);
    job = applyCompose(job, 0, `gs://${BUCKET}/f.mp4`);
    assert.strictEqual(nextAction(job, { skipTypes: all }).type, ACTION.FINALISE);
});

// ── toneMode, veoBudgetOverride, and per-recording projection ────────────────

test('toneMode defaults to auto, falls back cleanly on unknown values, and is surfaced in summary', () => {
    const dflt = validateJobSpec(goodSpec(), LIMITS);
    assert.strictEqual(dflt.ok, true);
    assert.strictEqual(dflt.spec.toneMode, 'auto');

    const emp = validateJobSpec(goodSpec({ toneMode: 'empathetic' }), LIMITS);
    assert.strictEqual(emp.ok, true);
    assert.strictEqual(emp.spec.toneMode, 'empathetic');

    const unknown = validateJobSpec(goodSpec({ toneMode: 'chaotic' }), LIMITS);
    assert.strictEqual(unknown.ok, true);
    assert.strictEqual(unknown.spec.toneMode, 'auto');

    const job = createJob({ id: 'j-tone', ownerEmail: 'a@b.c', spec: emp.spec });
    assert.strictEqual(summarise(job).toneMode, 'empathetic');
});

test('veoBudgetOverride is honoured at createJob and preserved across applyScript', () => {
    const spec = validateJobSpec(goodSpec({ variantCount: 4 }), LIMITS).spec;
    let job = createJob({ id: 'j-vb', ownerEmail: 'a@b.c', spec, veoBudgetOverride: 2 });
    assert.strictEqual(job.veoBudget, 2);
    job = setAvatarCandidates(job, [{ gcsUri: `gs://${BUCKET}/a.png` }]);
    job = approveAvatar(job, [0]).job;
    const res = applyScript(job, 0, segments(4), { maxClipsPerJob: 60, veoBudgetOverride: 2 });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.job.veoBudget, 2, 'override must not be overwritten by 25% formula');
});

test('multi-recording clip projection averages per recording instead of using only variant 0', () => {
    // 2 recordings × 2 variants: recording 0 is a 60s video (4 shots), recording 1 is a 15s video (1 shot).
    // Actual total = 4*2 + 1*2 = 10 clips. With maxClipsPerJob = 12, once both recordings
    // have a scripted variant, projection must be 10 (allowed), not 4*4=16 (rejected).
    const spec = validateJobSpec(multiSpec({
        variantCount: 2,
        gameplays: [gp(1), gp(2)],
    }), LIMITS).spec;
    let job = createJob({ id: 'j-proj', ownerEmail: 'a@b.c', spec });
    job = setAvatarCandidates(job, [{ gcsUri: `gs://${BUCKET}/a.png` }]);
    job = approveAvatar(job, [0]).job;

    // Script recording 1 (short 1-shot video) first, then recording 0 (4-shot video).
    const r1 = applyScript(job, 2, segments(1), { maxClipsPerJob: 12 });
    assert.strictEqual(r1.ok, true);
    const r2 = applyScript(r1.job, 0, segments(4), { maxClipsPerJob: 12 });
    assert.strictEqual(r2.ok, true, '4*2 + 1*2 = 10 <= 12 should succeed');
});

// ── clip-level QC metadata & summary (v1.7) ──────────────────────────────────

test('applyClip records per-clip QC metadata, updates trimmed dialogue, and rolls up into summarise', () => {
    let job = runningJob(1, 2);
    job = applyClip(job, 0, 0, `gs://${BUCKET}/c0.mp4`, {
        qc: { checked: true, pass: true, retries: 1, issues: [], repairedIssues: ['speech_cutoff'], summary: 'Passed on retry.' },
        updatedDialogue: 'Shortened clean line.',
    });
    job = applyClip(job, 0, 1, `gs://${BUCKET}/c1.mp4`, {
        qc: { checked: true, pass: false, retries: 1, issues: ['tone_mismatch'], summary: 'Still slightly upbeat.' },
    });

    assert.strictEqual(job.variants[0].scriptSegments[0].dialogue, 'Shortened clean line.');
    assert.strictEqual(job.variants[0].scriptSegments[1].dialogue, 'hello');

    const view = summarise(job);
    assert.deepStrictEqual(view.variants[0].qc, {
        checked: 2,
        passed: 1,
        retried: 2,
        warned: 1,
        issues: ['tone_mismatch'],
        clips: [
            {
                idx: 0,
                startTime: '0:00',
                endTime: '0:08',
                duration: 8,
                pass: true,
                retries: 1,
                issues: [],
                repairedIssues: ['speech_cutoff'],
                summary: 'Passed on retry.',
            },
            {
                idx: 1,
                startTime: '0:00',
                endTime: '0:08',
                duration: 8,
                pass: false,
                retries: 1,
                issues: ['tone_mismatch'],
                repairedIssues: [],
                summary: 'Still slightly upbeat.',
            },
        ],
    });
    assert.deepStrictEqual(view.qc, {
        checked: 2,
        passed: 1,
        retried: 2,
        warned: 1,
    });
});

test('summarise stays backward-compatible with legacy Datastore jobs lacking clipQc', () => {
    const job = runningJob(1, 2);
    delete job.variants[0].clipQc;
    const view = summarise(job);
    assert.deepStrictEqual(view.variants[0].qc, {
        checked: 0,
        passed: 0,
        retried: 0,
        warned: 0,
        issues: [],
        clips: [],
    });
    assert.deepStrictEqual(view.qc, { checked: 0, passed: 0, retried: 0, warned: 0 });
});

// ── v1.8 seamless continuity & emotion-matched mood start frames ─────────────

test('seamlessContinuity serialises shots within each variant while running variants in parallel', () => {
    let job = makeJob({ variantCount: 2, seamlessContinuity: true });
    job = setAvatarCandidates(job, [{ gcsUri: `gs://${BUCKET}/a.png` }]);
    job = approveAvatar(job, [0]).job;
    job = applyScript(job, 0, segments(3), { maxClipsPerJob: 60 }).job;
    job = applyScript(job, 1, segments(3), { maxClipsPerJob: 60 }).job;

    const claimed = new Set();
    const a1 = nextAction(job, { exclude: claimed });
    assert.deepStrictEqual(a1, { type: ACTION.GENERATE_CLIP, variantIdx: 0, clipIdx: 0 });
    claimed.add(actionKey(a1));

    // Variant 0 clip 1 MUST wait for clip 0 to land; worker moves to Variant 1 clip 0 instead.
    const a2 = nextAction(job, { exclude: claimed });
    assert.deepStrictEqual(a2, { type: ACTION.GENERATE_CLIP, variantIdx: 1, clipIdx: 0 });
    claimed.add(actionKey(a2));

    // Neither variant has clip 0 finished yet, so nothing else can start.
    assert.strictEqual(nextAction(job, { exclude: claimed }).type, ACTION.NOTHING);
    assert.strictEqual(isActionOutstanding(job, { type: ACTION.GENERATE_CLIP, variantIdx: 0, clipIdx: 1 }), false);

    // Once Variant 0 clip 0 lands, Variant 0 clip 1 unlocks immediately.
    job = applyClip(job, 0, 0, `gs://${BUCKET}/v0c0.mp4`);
    assert.strictEqual(isActionOutstanding(job, { type: ACTION.GENERATE_CLIP, variantIdx: 0, clipIdx: 1 }), true);
    const a3 = nextAction(job, { exclude: claimed });
    assert.deepStrictEqual(a3, { type: ACTION.GENERATE_CLIP, variantIdx: 0, clipIdx: 1 });
});

test('moodStartFrame schedules one shared serious start frame before serious shots and skips cozy shots', () => {
    let cozyJob = makeJob({ variantCount: 1, moodStartFrame: true, seamlessContinuity: true });
    cozyJob = setAvatarCandidates(cozyJob, [{ gcsUri: `gs://${BUCKET}/base.jpg` }]);
    cozyJob = approveAvatar(cozyJob, [0]).job;
    cozyJob = applyScript(cozyJob, 0, [
        { id: 1, startTime: '0:00', endTime: '0:09', duration: 9, sceneMood: 'cozy_warm', prompt: 'smiles', dialogue: 'Cozy game!' },
    ], { maxClipsPerJob: 60 }).job;
    assert.strictEqual(nextAction(cozyJob).type, ACTION.GENERATE_CLIP, 'cozy scripts do not generate a serious mood frame');
    assert.strictEqual(startFrameUriForClip(cozyJob, 0, 0), `gs://${BUCKET}/base.jpg`);

    // Serious script triggers GENERATE_MOOD_FRAME once before clip 0
    let sadJob = makeJob({ variantCount: 2, moodStartFrame: true, seamlessContinuity: true });
    sadJob = setAvatarCandidates(sadJob, [{ gcsUri: `gs://${BUCKET}/base.jpg` }]);
    sadJob = approveAvatar(sadJob, [0]).job;
    const sadSegs = [
        { id: 1, startTime: '0:00', endTime: '0:10', duration: 10, sceneMood: 'dramatic_sad', prompt: 'worried', dialogue: 'She is freezing!' },
        { id: 2, startTime: '0:10', endTime: '0:19', duration: 9, sceneMood: 'relieved_hopeful', prompt: 'relieved', dialogue: 'Safe now!' },
    ];
    sadJob = applyScript(sadJob, 0, sadSegs, { maxClipsPerJob: 60 }).job;
    sadJob = applyScript(sadJob, 1, sadSegs, { maxClipsPerJob: 60 }).job;

    const moodKey = seriousMoodFrameKeyForVariant(sadJob, 0);
    assert.strictEqual(moodKey, '0:serious');

    const first = nextAction(sadJob);
    assert.deepStrictEqual(first, { type: ACTION.GENERATE_MOOD_FRAME, moodKey: '0:serious' });

    // While mood frame is in-flight, serious clips wait rather than starting with the unadjusted avatar.
    const whileBusy = nextAction(sadJob, { exclude: new Set([actionKey(first)]) });
    assert.strictEqual(whileBusy.type, ACTION.NOTHING);

    // Once mood frame lands, both variants immediately unlock and reuse the same serious start frame.
    sadJob = applyMoodFrame(sadJob, '0:serious', `gs://${BUCKET}/serious.jpg`);
    assert.strictEqual(startFrameUriForClip(sadJob, 0, 0), `gs://${BUCKET}/serious.jpg`);
    assert.strictEqual(startFrameUriForClip(sadJob, 1, 0), `gs://${BUCKET}/serious.jpg`);
    assert.strictEqual(nextAction(sadJob).type, ACTION.GENERATE_CLIP);
    assert.strictEqual(summarise(sadJob).avatar.moodFrameReady, true);

    // Fail-open: empty string mood frame falls back to base avatar cleanly without looping.
    const failOpen = applyMoodFrame(
        { ...sadJob, avatar: { ...sadJob.avatar, moodFrames: {} } },
        '0:serious',
        '',
    );
    assert.strictEqual(startFrameUriForClip(failOpen, 0, 0), `gs://${BUCKET}/base.jpg`);
    assert.strictEqual(nextAction(failOpen).type, ACTION.GENERATE_CLIP);
});
