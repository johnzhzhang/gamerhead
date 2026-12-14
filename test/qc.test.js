import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    QC_ISSUE_CODES,
    parseFfmpegDuration,
    parseFfmpegAudioOutput,
    evaluateAudioQc,
    buildClipQcPrompt,
    combineQcResults,
    buildQcRetryGuidance,
    buildQcShortenDialoguePrompt,
    selectBestClipCandidate,
    compactClipQcRecord,
} from '../lib/qc.js';

// ── FFmpeg audio parsing & evaluation ────────────────────────────────────────

test('parseFfmpegDuration and parseFfmpegAudioOutput parse real Omni 1.2 clean clip', () => {
    const fullStderr = [
        '  Duration: 00:00:10.03, start: 0.000000, bitrate: 2400 kb/s',
        '[Parsed_silencedetect_1] silence_start: 0',
        '[Parsed_silencedetect_1] silence_end: 0.373 | silence_duration: 0.373',
        '[Parsed_silencedetect_1] silence_start: 4.031',
        '[Parsed_silencedetect_1] silence_end: 4.372 | silence_duration: 0.341',
        '[Parsed_silencedetect_1] silence_start: 7.143',
        '[Parsed_volumedetect_0] mean_volume: -22.9 dB',
        '[Parsed_volumedetect_0] max_volume: -4.3 dB',
        '[Parsed_silencedetect_1] silence_end: 10.027 | silence_duration: 2.884',
    ].join('\n');
    const tailStderr = '[Parsed_volumedetect_0] mean_volume: -50.7 dB\n[Parsed_volumedetect_0] max_volume: -39.4 dB';

    assert.strictEqual(parseFfmpegDuration(fullStderr), 10.03);
    const parsed = parseFfmpegAudioOutput(fullStderr, tailStderr);
    assert.strictEqual(parsed.fullMeanDb, -22.9);
    assert.strictEqual(parsed.tailMeanDb, -50.7);
    assert.strictEqual(parsed.silences.length, 3);

    const res = evaluateAudioQc(parsed, { hasDialogue: true });
    assert.strictEqual(res.checked, true);
    assert.strictEqual(res.pass, true);
    assert.deepStrictEqual(res.issues, []);
    assert.ok(res.metrics.trailingSilenceSecs >= 2.8);
    assert.ok(res.metrics.maxInternalStallSecs < 0.5);
});

test('evaluateAudioQc catches hard tail cutoff from real cutoff metrics', () => {
    const res = evaluateAudioQc({
        durationSecs: 4.0,
        fullMeanDb: -23.6,
        fullMaxDb: -5.4,
        tailMeanDb: -24.3,
        tailMaxDb: -10.7,
        silences: [],
    }, { hasDialogue: true });

    assert.strictEqual(res.pass, false);
    assert.deepStrictEqual(res.issues, ['speech_cutoff']);
});

test('evaluateAudioQc catches long mid-speech dead-air stall (>=1.6s) followed by resumed speech', () => {
    // Mirrors measured bad clip 12826152698999003949.mp4 (2.38s stall before repeating "Right now.")
    const res = evaluateAudioQc({
        durationSecs: 15.04,
        fullMeanDb: -24.2,
        fullMaxDb: -4.4,
        tailMeanDb: -50.0,
        tailMaxDb: -38.4,
        silences: [
            { start: 0, end: 1.15, duration: 1.15 },
            { start: 5.28, end: 5.88, duration: 0.60 },
            { start: 11.29, end: 13.67, duration: 2.38 },
            { start: 14.56, end: 15.04, duration: 0.48 },
        ],
    }, { hasDialogue: true });

    assert.strictEqual(res.pass, false);
    assert.deepStrictEqual(res.issues, ['speech_stall']);
    assert.ok(res.metrics.maxInternalStallSecs >= 2.3);
});

test('evaluateAudioQc merges tiny noise clicks in trailing silence without false-positive stall', () => {
    // Mirrors measured good clip_3.mp4 (43ms room-tone click between 8.15s and 8.19s during trailing silence)
    const res = evaluateAudioQc({
        durationSecs: 9.02,
        fullMeanDb: -24.5,
        fullMaxDb: -4.7,
        tailMeanDb: -46.6,
        tailMaxDb: -34.9,
        silences: [
            { start: 0.11, end: 0.81, duration: 0.70 },
            { start: 3.12, end: 3.32, duration: 0.20 },
            { start: 7.43, end: 8.15, duration: 0.72 },
            { start: 8.19, end: 8.86, duration: 0.67 },
        ],
    }, { hasDialogue: true });

    assert.strictEqual(res.pass, true);
    assert.deepStrictEqual(res.issues, []);
});

test('evaluateAudioQc flags missing/silent audio when dialogue was scripted, but skips silent clips', () => {
    const empty = evaluateAudioQc({
        durationSecs: 8.0,
        fullMeanDb: -91.0,
        fullMaxDb: -82.0,
        tailMeanDb: -91.0,
        tailMaxDb: -91.0,
        silences: [{ start: 0, end: 8.0, duration: 8.0 }],
    }, { hasDialogue: true });
    assert.strictEqual(empty.pass, false);
    assert.deepStrictEqual(empty.issues, ['empty_audio']);

    const silentOk = evaluateAudioQc({
        durationSecs: 8.0,
        fullMeanDb: -91.0,
        fullMaxDb: -82.0,
        silences: [],
    }, { hasDialogue: false });
    assert.strictEqual(silentOk.pass, true);
    assert.deepStrictEqual(silentOk.issues, []);
});

// ── multimodal prompt & result combination ───────────────────────────────────

test('buildClipQcPrompt includes serious no-smile check and phone-back check when applicable', () => {
    const p = buildClipQcPrompt({
        segment: {
            duration: 9,
            sceneMood: 'dramatic_sad',
            vocalTone: 'genuinely worried and empathetic',
            dialogue: 'She is freezing outside with nowhere to go.',
        },
        gamingDevice: 'PC',
        avatarPrompt: '在广场上手持手机',
        toneMode: 'auto',
    });

    assert.match(p, /Serious \/ no-smiling required: YES/);
    assert.match(p, /ONLY the plain back case may face the camera/i);
    assert.match(p, /hasPhoneScreenLeak/);
    assert.match(p, /hasUiArtifact/);
    assert.match(p, /speechCutoff/);
    assert.match(p, /speechStallOrRepeat/);
    assert.match(p, /toneMismatch/);
});

test('combineQcResults fails open when both checks errored out', () => {
    const res = combineQcResults({ audioQc: null, modelQc: null });
    assert.strictEqual(res.checked, false);
    assert.strictEqual(res.pass, true);
    assert.deepStrictEqual(res.issues, []);
});

test('combineQcResults deduplicates overlapping defects and ranks severity cleanly', () => {
    const res = combineQcResults({
        audioQc: { checked: true, pass: false, issues: ['speech_cutoff'] },
        modelQc: {
            pass: false,
            hasPhoneScreenLeak: true,
            hasUiArtifact: false,
            speechCutoff: true,
            speechStallOrRepeat: false,
            toneMismatch: true,
            heardTranscript: 'Download the ga-',
            summary: 'Phone screen visible and speech cut off.',
            fixHint: 'Keep phone back to camera and finish speaking earlier.',
        },
    });

    assert.strictEqual(res.checked, true);
    assert.strictEqual(res.pass, false);
    assert.deepStrictEqual(res.issues, ['phone_screen_leak', 'speech_cutoff', 'tone_mismatch']);
    assert.strictEqual(res.score, 5); // 100 - 40 - 30 - 25
    assert.strictEqual(res.fixHint, 'Keep phone back to camera and finish speaking earlier.');
});

test('combineQcResults maps speechStallOrRepeat to speech_stall when audio already flagged stall', () => {
    const res = combineQcResults({
        audioQc: { checked: true, pass: false, issues: ['speech_stall'] },
        modelQc: {
            pass: false,
            hasPhoneScreenLeak: false,
            hasUiArtifact: false,
            speechCutoff: false,
            speechStallOrRepeat: true,
            toneMismatch: false,
            heardTranscript: 'Play now... right now.',
            summary: 'Long pause before repeating the ending.',
            fixHint: 'Speak continuously without pausing.',
        },
    });

    assert.deepStrictEqual(res.issues, ['speech_stall']);
});

// ── targeted retry guidance & candidate ranking ──────────────────────────────

test('buildQcRetryGuidance produces targeted prose per defect and strips URLs from fixHint', () => {
    const lines = buildQcRetryGuidance({
        issues: ['phone_screen_leak', 'tone_mismatch'],
        fixHint: 'Avoid showing https://twitter.com/fake and stop smiling.',
        serious: true,
    });
    assert.strictEqual(lines.length, 3);
    assert.match(lines[0], /plain back case/i);
    assert.match(lines[1], /do not smile/i);
    assert.doesNotMatch(lines[2], /https?:\/\//i);
});

test('buildQcShortenDialoguePrompt targets ~15% shorter dialogue and preserves CTA on final shot', () => {
    const p = buildQcShortenDialoguePrompt({
        segment: {
            duration: 8,
            sceneMood: 'relieved_hopeful',
            vocalTone: 'warm and encouraging',
            dialogue: 'Help rebuild the entire cozy harbor cafe from scratch and download Gossip Harbor for free right now.',
        },
        pacing: 'Normal',
        isFinalShot: true,
    });
    assert.match(p, /about 15%/);
    assert.match(p, /FINAL shot.*call to action/i);
});

test('selectBestClipCandidate prefers passing take, or least-severe defect on fallback', () => {
    const badUi = { gcsUri: 'gs://b/1.mp4', qc: { pass: false, score: 30, issues: ['ui_artifact', 'speech_cutoff'] } };
    const mildStall = { gcsUri: 'gs://b/2.mp4', qc: { pass: false, score: 80, issues: ['speech_stall'] } };
    const clean = { gcsUri: 'gs://b/3.mp4', qc: { pass: true, score: 100, issues: [] } };

    assert.strictEqual(selectBestClipCandidate([badUi, mildStall, clean]).gcsUri, 'gs://b/3.mp4');
    assert.strictEqual(selectBestClipCandidate([badUi, mildStall]).gcsUri, 'gs://b/2.mp4');

    // Equal score tie-breaks toward the later (retried) take
    const tie1 = { gcsUri: 'gs://b/a.mp4', qc: { pass: false, score: 70, issues: ['speech_cutoff'] } };
    const tie2 = { gcsUri: 'gs://b/b.mp4', qc: { pass: false, score: 70, issues: ['speech_cutoff'] } };
    assert.strictEqual(selectBestClipCandidate([tie1, tie2]).gcsUri, 'gs://b/b.mp4');
});

test('compactClipQcRecord keeps payload small and filters unknown issue codes', () => {
    const rec = compactClipQcRecord({
        qc: {
            checked: true,
            pass: true,
            issues: ['unknown_code'],
            summary: 'A'.repeat(300),
        },
        retries: 1,
        repairedIssues: ['phone_screen_leak', 'phone_screen_leak', 'bogus'],
    });
    assert.strictEqual(rec.checked, true);
    assert.strictEqual(rec.pass, true);
    assert.strictEqual(rec.retries, 1);
    assert.deepStrictEqual(rec.issues, []);
    assert.deepStrictEqual(rec.repairedIssues, ['phone_screen_leak']);
    assert.strictEqual(rec.summary.length, 160);
    assert.ok(QC_ISSUE_CODES.includes('phone_screen_leak'));
    assert.ok(QC_ISSUE_CODES.includes('green_screen_broken'));
});

test('combineQcResults flags green_screen_broken and buildQcRetryGuidance locks #00FF00 on retry', () => {
    const cleanAudio = { checked: true, pass: true, issues: [] };
    const cleanModel = {
        pass: true,
        hasPhoneScreenLeak: false,
        hasUiArtifact: false,
        speechCutoff: false,
        speechStallOrRepeat: false,
        toneMismatch: false,
        heardTranscript: 'Check this out!',
        summary: 'Natural delivery.',
        fixHint: '',
    };
    const brokenGreen = {
        checked: true,
        isGreenScreen: false,
        fraction: 0.04,
        minFraction: 0.04,
        fractions: [0.46, 0.04, 0.05],
    };

    const failed = combineQcResults({ audioQc: cleanAudio, modelQc: cleanModel, greenScreenQc: brokenGreen });
    assert.strictEqual(failed.checked, true);
    assert.strictEqual(failed.pass, false);
    assert.deepStrictEqual(failed.issues, ['green_screen_broken']);
    assert.strictEqual(failed.score, 50);
    assert.match(failed.summary, /Green screen integrity dropped \(4%\)/);

    const guidance = buildQcRetryGuidance({ issues: failed.issues, fixHint: '', serious: false });
    assert.ok(guidance.some((line) => /#00FF00/.test(line)), 'retry guidance must reinforce pure #00FF00 backdrop');

    const okGreen = { checked: true, isGreenScreen: true, fraction: 0.45, minFraction: 0.45, fractions: [0.47, 0.46, 0.45] };
    const passed = combineQcResults({ audioQc: cleanAudio, modelQc: cleanModel, greenScreenQc: okGreen });
    assert.strictEqual(passed.pass, true);
    assert.deepStrictEqual(passed.issues, []);
});
