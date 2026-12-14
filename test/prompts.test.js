import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    TONE_MODES,
    SCENE_MOODS,
    SERIOUS_MOODS,
    resolveEffectiveDevice,
    buildAvatarPrompt,
    buildMoodStartFramePrompt,
    sanitizeActionPrompt,
    buildAutopilotScriptPrompt,
    buildTightenDialoguePrompt,
    isSeriousMood,
    buildClipVideoPrompt,
} from '../lib/prompts.js';
import { buildShotPlan } from '../lib/autopilot.js';

// ── avatar prompt ────────────────────────────────────────────────────────────

test('buildAvatarPrompt enforces phone-back-only for mobile devices and bans UI', () => {
    const p = buildAvatarPrompt({
        userPrompt: 'A friendly woman in an orange sweater on a couch',
        gamingDevice: 'Mobile (Vertical)',
    });
    assert.match(p, /ONLY the plain back of the phone is visible/i);
    assert.match(p, /visible phone screen/i);
    assert.match(p, /download buttons/i);
    assert.match(p, /URLs/i);
    assert.match(p, /emotionally neutral/i);
});

test('buildAvatarPrompt respects explicit user smile request without overriding', () => {
    const p = buildAvatarPrompt({
        userPrompt: 'A streamer with a big smile laughing at the camera',
        gamingDevice: 'PC',
    });
    assert.doesNotMatch(p, /emotionally neutral/i);
    assert.match(p, /Match the expression described by the user/i);
});

test('buildAvatarPrompt prioritizes outdoor/mobile user prompt even when dropdown defaults to PC', () => {
    // Regression test: user entered "在广场上手持手机" with default PC dropdown.
    // Prompt must NOT inject indoor webcam/desk boilerplate or forbid smartphones.
    assert.strictEqual(resolveEffectiveDevice('PC', '在广场上手持手机'), 'Mobile (Vertical)');
    assert.strictEqual(resolveEffectiveDevice('PC', '在广场上横屏玩手机'), 'Mobile (Horizontal)');
    assert.strictEqual(resolveEffectiveDevice('PC', '站在公园草坪上聊天'), 'Scene-driven');

    const p = buildAvatarPrompt({
        userPrompt: '在广场上手持手机',
        gamingDevice: 'PC',
    });
    assert.ok(p.startsWith('PRIMARY SCENE, SETTING & SUBJECT'), 'user prompt must be at top priority');
    assert.ok(p.indexOf('在广场上手持手机') < 120, 'user prompt must appear right at the top');
    assert.doesNotMatch(p, /webcam/i, 'must not force indoor webcam style');
    assert.doesNotMatch(p, /keyboard and mouse/i, 'must not force desk/keyboard over phone prompt');
    assert.doesNotMatch(p, /STRICTLY FORBIDDEN[^.]*smartphone/i, 'must not forbid smartphones');
    assert.match(p, /ONLY the plain back of the phone is visible/i, 'still prevents phone screen leaks');
    assert.match(p, /waist-up/i, 'medium waist-up framing so plaza and hands/phone are visible');

    const withRef = buildAvatarPrompt({
        userPrompt: '在广场上手持手机',
        gamingDevice: 'PC',
        hasReference: true,
    });
    assert.match(withRef, /replace the reference image's original background/i);
});

test('buildClipVideoPrompt preserves outdoor phone setting from avatarPrompt even if dropdown is PC', () => {
    const p = buildClipVideoPrompt({
        segment: {
            duration: 8,
            sceneMood: 'cozy_warm',
            vocalTone: 'warm and conversational',
            facialExpression: 'relaxed attentive look',
            prompt: 'Looks naturally at the camera with subtle nods.',
            dialogue: 'Check out this relaxing merge game right now.',
        },
        gamingDevice: 'PC',
        avatarPrompt: '在广场上手持手机',
    });
    assert.match(p, /Live-action video generated from the start frame/i);
    assert.doesNotMatch(p, /WEBCAM FOOTAGE ONLY/i);
    assert.doesNotMatch(p, /keyboard and mouse/i);
    assert.match(p, /ONLY the plain back of the phone is visible/i);
    assert.match(p, /never repeat any word or phrase/i);
});

test('buildAvatarPrompt adds chroma-key green screen and stronger retry emphasis for legacy models', () => {
    const first = buildAvatarPrompt({
        userPrompt: 'A gamer wearing headphones',
        gamingDevice: 'PC',
        removeBackground: true,
        transparentNative: false,
        retryAttempt: 0,
    });
    const retry = buildAvatarPrompt({
        userPrompt: 'A gamer wearing headphones',
        gamingDevice: 'PC',
        removeBackground: true,
        transparentNative: false,
        retryAttempt: 1,
    });
    assert.match(first, /#00FF00/);
    assert.doesNotMatch(first, /RETRY EMPHASIS/);
    assert.match(retry, /RETRY EMPHASIS/);
});

test('buildAvatarPrompt uses native transparent cutout rules when transparentNative is enabled (Nano Banana 3)', () => {
    const first = buildAvatarPrompt({
        userPrompt: 'A woman in an orange sweater holding a smartphone',
        gamingDevice: 'Mobile (Vertical)',
        removeBackground: true,
        transparentNative: true,
        retryAttempt: 0,
    });
    const retry = buildAvatarPrompt({
        userPrompt: 'A woman in an orange sweater holding a smartphone',
        gamingDevice: 'Mobile (Vertical)',
        removeBackground: true,
        transparentNative: true,
        retryAttempt: 1,
    });
    assert.match(first, /NATIVE TRANSPARENT CUTOUT/i);
    assert.match(first, /alpha = 0/i);
    assert.doesNotMatch(first, /#00FF00/);
    assert.match(first, /bright green/i, 'still warns against green clothing for downstream video compositing');
    assert.doesNotMatch(first, /RETRY EMPHASIS/);
    assert.match(retry, /RETRY EMPHASIS.*transparent background/i);
});

// ── action sanitizer ─────────────────────────────────────────────────────────

test('sanitizeActionPrompt removes phone-screen flips, pointing down at links, and URLs', () => {
    const s1 = sanitizeActionPrompt(
        'Streamer holds up the phone screen toward the camera showing the gameplay and points down at the download button.',
        'Mobile (Vertical)',
    );
    assert.doesNotMatch(s1, /holds up the phone screen/i);
    assert.doesNotMatch(s1, /points down/i);
    assert.doesNotMatch(s1, /download button/i);

    const s2 = sanitizeActionPrompt(
        'Points below at https://twitter.com/Harber popup card to click the link.',
        'PC',
    );
    assert.doesNotMatch(s2, /https?:\/\//i);
    assert.doesNotMatch(s2, /points below/i);
    assert.doesNotMatch(s2, /popup card/i);
});

test('sanitizeActionPrompt removes accidental device references in hands-free mode', () => {
    const s = sanitizeActionPrompt(
        'Streamer is gripping the phone tightly while leaning forward.',
        'Hands-free (No device)',
    );
    assert.doesNotMatch(s, /\bphone\b/i);
    assert.match(s, /empty hands/i);
});

// ── script & tighten prompts ─────────────────────────────────────────────────

test('buildAutopilotScriptPrompt encodes exact shot schedule, budgets, and mood rules', () => {
    const plan = buildShotPlan([15, 15], 'Normal');
    const prompt = buildAutopilotScriptPrompt({
        brief: {
            gameTitle: 'Gossip Harbor',
            gameUrl: 'https://example.com/gossip',
            callToAction: 'Download free now',
            gameplayGcsUri: 'gs://b/g.mp4',
            searchGrounding: true,
        },
        spec: {
            gamingDevice: 'Mobile (Vertical)',
            dialoguePacing: 'Normal',
            toneMode: 'auto',
            layoutType: 'classic-pip',
        },
        shotPlan: plan,
        angleIdx: 0,
    });
    assert.match(prompt, /TOTAL = 30s, 2 shots/);
    assert.match(prompt, /Shot 1 \(0:00–0:15, EXACT duration=15s\)/);
    assert.match(prompt, /Shot 2 \(0:15–0:30, EXACT duration=15s\)/);
    assert.match(prompt, /MUST be \d+–\d+ English words/);
    assert.match(prompt, /dramatic_sad/);
    assert.match(prompt, /NEVER turn, tilt, or hold up the phone screen/i);
    assert.match(prompt, /NEVER describe pointing down/i);
});

test('buildTightenDialoguePrompt targets only violating shots for both too_long and too_short', () => {
    const segments = [
        { id: 1, duration: 4, sceneMood: 'cozy_warm', dialogue: 'Too many dense multi syllable combination words here right now today' },
        { id: 2, duration: 10, sceneMood: 'relieved_hopeful', dialogue: 'Download now!' },
    ];
    const p = buildTightenDialoguePrompt(segments, [{
        idx: 0, id: 1, duration: 4, direction: 'too_long', words: 10, syllables: 19, cjkChars: 0,
        minWords: 5, targetWords: 7, maxWords: 8, maxSyllables: 12, minCjkChars: 8, maxCjkChars: 12,
    }], 'Normal');
    assert.match(p, /Shot 1 \(4s/);
    assert.match(p, /SHORTEN/);
    assert.match(p, /5–8 words.*≤12 syllables/);
    assert.doesNotMatch(p, /Shot 2/);

    const pShort = buildTightenDialoguePrompt(segments, [{
        idx: 1, id: 2, duration: 10, direction: 'too_short', words: 2, syllables: 3, cjkChars: 0,
        minWords: 19, targetWords: 23, maxWords: 25, maxSyllables: 38, minCjkChars: 27, maxCjkChars: 37,
    }], 'Normal');
    assert.match(pShort, /EXPAND slightly/);
    assert.match(pShort, /FINAL SHOT/);
});

// ── mood & clip video prompt ─────────────────────────────────────────────────

test('isSeriousMood flags tragic/crisis/suspense scenes and locked empathetic/urgent tones', () => {
    for (const m of SERIOUS_MOODS) {
        assert.strictEqual(isSeriousMood(m, 'auto'), true);
    }
    assert.strictEqual(isSeriousMood('cozy_warm', 'auto'), false);
    assert.strictEqual(isSeriousMood('cozy_warm', 'empathetic'), true);
    assert.strictEqual(isSeriousMood('relieved_hopeful', 'empathetic'), false, 'warm rescue resolution may soften');
    assert.strictEqual(isSeriousMood('exciting_hype', 'urgent'), true);
    assert.ok(TONE_MODES.includes('auto'));
    assert.ok(SCENE_MOODS.includes('dramatic_sad'));
});

test('buildClipVideoPrompt enforces anti-smiling and vocal cue tag for serious scenes', () => {
    const prompt = buildClipVideoPrompt({
        segment: {
            duration: 14,
            sceneMood: 'dramatic_sad',
            vocalTone: 'deeply worried, empathetic, urgent',
            facialExpression: 'furrowed brows, concerned eyes, no smiling',
            prompt: 'Holds up the phone screen toward the camera and points down at the download button.',
            dialogue: 'Oh no, she is freezing in the snow. Help her rebuild the diner now.',
        },
        gamingDevice: 'Mobile (Vertical)',
        toneMode: 'auto',
    });

    assert.match(prompt, /do not smile, grin, laugh/i);
    assert.match(prompt, /\[deeply worried, empathetic, urgent\] Oh no, she is freezing/);
    assert.match(prompt, /Clean real-world footage only:.*no URLs.*no download buttons.*no ad popups/i);
    assert.match(prompt, /ONLY the plain back of the phone is visible/i);
    assert.doesNotMatch(prompt, /holds up the phone screen/i);
    assert.doesNotMatch(prompt, /points down/i);
    assert.match(prompt, /14s clip/);
    assert.match(prompt, /never repeat any word or phrase/i);
});

test('buildClipVideoPrompt softens framing on RAI retry without dropping anti-UI guards', () => {
    const retryPrompt = buildClipVideoPrompt({
        segment: {
            duration: 10,
            sceneMood: 'cozy_warm',
            vocalTone: 'warm and friendly',
            facialExpression: 'relaxed attentive look',
            prompt: 'Nods gently while looking at the lens.',
            dialogue: 'Come unwind and restore the cozy harbor cafe today.',
        },
        gamingDevice: 'Hands-free (No device)',
        toneMode: 'auto',
        softened: true,
    });
    assert.match(retryPrompt, /relaxed medium waist-up/i);
    assert.match(retryPrompt, /Clean real-world footage only/);
    assert.doesNotMatch(retryPrompt, /do not smile, grin, laugh/i);
});

test('buildClipVideoPrompt injects targeted QC refinement lines on QC retry', () => {
    const qcRetryPrompt = buildClipVideoPrompt({
        segment: {
            duration: 9,
            sceneMood: 'dramatic_sad',
            vocalTone: 'concerned and urgent',
            facialExpression: 'furrowed brows',
            prompt: 'Looks seriously into the lens.',
            dialogue: 'She needs shelter before the storm hits.',
        },
        gamingDevice: 'Mobile (Vertical)',
        toneMode: 'auto',
        qcFeedback: [
            'Keep any smartphone angled strictly toward the speaker so only the plain back case is visible.',
            'Maintain a genuinely serious, concerned facial expression throughout.',
        ],
    });
    assert.match(qcRetryPrompt, /Quality refinements for this take:/);
    assert.match(qcRetryPrompt, /plain back case is visible/);
    assert.match(qcRetryPrompt, /genuinely serious, concerned/);
});

test('buildMoodStartFramePrompt preserves identity/scene/green-screen and enforces zero smiling', () => {
    const p = buildMoodStartFramePrompt({
        userPrompt: '在广场上手持手机',
        gamingDevice: 'PC',
        removeBackground: false,
    });
    assert.match(p, /EXPRESSION-ONLY REFINEMENT/i);
    assert.match(p, /ZERO smiling/i);
    assert.match(p, /ONLY the plain back of the phone is visible/i);
    assert.match(p, /在广场上手持手机/);

    const green = buildMoodStartFramePrompt({
        userPrompt: 'A gamer at desk',
        gamingDevice: 'PC',
        removeBackground: true,
        transparentNative: false,
        retryAttempt: 1,
    });
    assert.match(green, /#00FF00/);
    assert.match(green, /RETRY EMPHASIS/);

    const transparent = buildMoodStartFramePrompt({
        userPrompt: 'A woman holding a phone',
        gamingDevice: 'Mobile (Vertical)',
        removeBackground: true,
        transparentNative: true,
        retryAttempt: 0,
    });
    assert.match(transparent, /100% transparent background/i);
    assert.match(transparent, /ZERO smiling/i);
    assert.doesNotMatch(transparent, /#00FF00/);
});

test('buildClipVideoPrompt locks flat #00FF00 chroma-key backdrop when removeBackground is enabled', () => {
    const seg = {
        duration: 8,
        sceneMood: 'cozy_warm',
        vocalTone: 'warm and conversational',
        facialExpression: 'attentive natural expression',
        prompt: 'Nods warmly toward camera.',
        dialogue: 'Try this relaxing harbor puzzle game today.',
    };
    const cutout = buildClipVideoPrompt({
        segment: seg,
        gamingDevice: 'Mobile (Vertical)',
        removeBackground: true,
    });
    const normal = buildClipVideoPrompt({
        segment: seg,
        gamingDevice: 'Mobile (Vertical)',
        removeBackground: false,
    });
    assert.match(cutout, /Chroma-key background lock/i);
    assert.match(cutout, /#00FF00/);
    assert.doesNotMatch(normal, /Chroma-key background lock/i);
});

test('buildClipVideoPrompt switches opening instruction cleanly for Omni 1.2 video extend', () => {
    const ext = buildClipVideoPrompt({
        segment: {
            duration: 9,
            sceneMood: 'urgent_crisis',
            vocalTone: 'worried and urgent',
            facialExpression: 'furrowed brows',
            prompt: 'Keeps concerned gaze forward.',
            dialogue: 'Hurry and fix that broken cabin door right away.',
        },
        gamingDevice: 'Mobile (Vertical)',
        isExtension: true,
    });
    assert.match(ext, /Seamlessly continue directly from the final frame and voice of the input video/i);
    assert.match(ext, /zero jump cut/i);
});
