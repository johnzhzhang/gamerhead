/**
 * Clip-level automated quality control (QC) for Autopilot — v1.7.
 *
 * Pure module (no I/O) so FFmpeg audio parsing, multimodal rubric construction,
 * defect combination, targeted retry guidance, and best-candidate selection
 * are all deterministically unit-tested.
 *
 * Two complementary layers run per generated clip:
 *   1. Fast deterministic FFmpeg audio QC (<100ms, $0):
 *      - detects empty/silent audio when dialogue was scripted
 *      - detects hard end-of-clip audio cutoff (active speech energy in the
 *        final 0.25s with no trailing silence)
 *      - detects long mid-speech dead-air stalls (>= 1.6s internal silence
 *        followed by resumed speech)
 *   2. Lightweight Gemini 4 Hydrogen (`LOW` thinking) multimodal review on the
 *      `gs://` clip:
 *      - phone screen turned toward camera (`phone_screen_leak`)
 *      - hallucinated download buttons, popups, URLs, text overlays (`ui_artifact`)
 *      - mid-word / mid-sentence cutoff (`speech_cutoff`)
 *      - mid-speech freeze/stall or repeated/looped phrases (`speech_repeat` / `speech_stall`)
 *      - cheerful/smiling delivery over serious/tragic footage (`tone_mismatch`)
 */

import { isSeriousMood, resolveEffectiveDevice } from './prompts.js';

export const QC_ISSUE_CODES = [
    'empty_audio',
    'green_screen_broken',
    'phone_screen_leak',
    'ui_artifact',
    'speech_cutoff',
    'speech_repeat',
    'speech_stall',
    'tone_mismatch',
];

/**
 * Penalty weights used when ranking fallback candidates (if every attempt still
 * has a defect, we always keep the cleanest take rather than failing the video).
 */
export const QC_ISSUE_WEIGHTS = {
    empty_audio: 50,
    green_screen_broken: 50,
    phone_screen_leak: 40,
    ui_artifact: 40,
    speech_cutoff: 30,
    speech_repeat: 25,
    tone_mismatch: 25,
    speech_stall: 20,
};

export const QC_ISSUE_LABELS = {
    empty_audio: 'missing audio',
    green_screen_broken: 'green screen broken',
    phone_screen_leak: 'phone screen visible',
    ui_artifact: 'fake UI / text overlay',
    speech_cutoff: 'speech cut off at end',
    speech_repeat: 'repeated phrase',
    speech_stall: 'mid-speech pause/stall',
    tone_mismatch: 'tone/expression mismatch',
};

// Empirically calibrated against real Gemini Omni 1.2 clips:
// - Clean clips: tail 0.25s mean is -46..-91 dB (22..68 dB below full mean),
//   trailing silence is 1.6..2.9s, internal breath pauses are <= 0.5s.
// - Hard cutoffs: tail 0.25s mean is -24..-29 dB (0.7..1.5 dB below full mean),
//   trailing silence is 0s.
// - Stalled clips: internal silence >= 2.3s before resumed/repeated speech.
export const AUDIO_QC_THRESHOLDS = {
    emptyMaxVolumeDb: -45,
    emptyMeanVolumeDb: -55,
    tailCutoffMinMeanDb: -34,
    tailCutoffMaxDropFromMeanDb: 8,
    tailCutoffMaxDropFromMaxDb: 14,
    tailCutoffMaxTrailingSilenceSecs: 0.15,
    mergeSilenceGapSecs: 0.18,
    minLeadingSpeechStartSecs: 0.7,
    minPostStallSpeechSecs: 0.35,
    maxInternalStallSecs: 1.6,
};

const parseDb = (text, label) => {
    const re = new RegExp(`${label}:\\s*(-?\\d+(?:\\.\\d+)?)\\s*dB`, 'i');
    const m = re.exec(String(text || ''));
    return m ? Number(m[1]) : null;
};

/**
 * Parse `Duration: HH:MM:SS.xx` from FFmpeg stderr.
 */
export const parseFfmpegDuration = (stderr) => {
    const m = /Duration:\s*(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/i.exec(String(stderr || ''));
    if (!m) return 0;
    return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
};

/**
 * Parse `volumedetect` (`mean_volume`, `max_volume`) and `silencedetect`
 * (`silence_start` / `silence_end`) lines from FFmpeg stderr output.
 */
export const parseFfmpegAudioOutput = (fullStderr, tailStderr = '') => {
    const fullText = String(fullStderr || '');
    const tailText = String(tailStderr || '');

    const durationSecs = parseFfmpegDuration(fullText);
    const fullMeanDb = parseDb(fullText, 'mean_volume');
    const fullMaxDb = parseDb(fullText, 'max_volume');
    const tailMeanDb = parseDb(tailText, 'mean_volume');
    const tailMaxDb = parseDb(tailText, 'max_volume');

    const rawSilences = [];
    let currentStart = null;
    for (const line of fullText.split(/\r?\n/)) {
        const startMatch = /silence_start:\s*(-?\d+(?:\.\d+)?)/.exec(line);
        if (startMatch) {
            currentStart = Math.max(0, Number(startMatch[1]));
            continue;
        }
        const endMatch = /silence_end:\s*(-?\d+(?:\.\d+)?)(?:\s*\|\s*silence_duration:\s*(-?\d+(?:\.\d+)?))?/.exec(line);
        if (endMatch) {
            const end = Math.max(0, Number(endMatch[1]));
            const dur = endMatch[2] !== undefined ? Number(endMatch[2]) : null;
            const start = currentStart !== null
                ? currentStart
                : (dur !== null ? Math.max(0, end - dur) : end);
            rawSilences.push({ start, end, duration: Math.max(0, end - start) });
            currentStart = null;
        }
    }
    if (currentStart !== null && durationSecs > currentStart) {
        rawSilences.push({
            start: currentStart,
            end: durationSecs,
            duration: Math.max(0, durationSecs - currentStart),
        });
    }

    return {
        durationSecs,
        fullMeanDb,
        fullMaxDb,
        tailMeanDb,
        tailMaxDb,
        silences: rawSilences,
    };
};

/**
 * Merge adjacent silence windows separated only by tiny noise clicks/breaths
 * (< mergeSilenceGapSecs) so a 40ms room-tone click during trailing silence
 * does not masquerade as resumed speech after an internal stall.
 */
const mergeAdjacentSilences = (silences, maxGap = AUDIO_QC_THRESHOLDS.mergeSilenceGapSecs) => {
    if (!Array.isArray(silences) || !silences.length) return [];
    const sorted = [...silences]
        .filter((s) => Number.isFinite(s?.start) && Number.isFinite(s?.end) && s.end >= s.start)
        .sort((a, b) => a.start - b.start);
    if (!sorted.length) return [];

    const merged = [{ ...sorted[0] }];
    for (let i = 1; i < sorted.length; i += 1) {
        const prev = merged[merged.length - 1];
        const cur = sorted[i];
        if (cur.start - prev.end <= maxGap) {
            prev.end = Math.max(prev.end, cur.end);
            prev.duration = Math.max(0, prev.end - prev.start);
        } else {
            merged.push({ ...cur });
        }
    }
    return merged;
};

/**
 * Evaluate deterministic FFmpeg audio metrics for one clip.
 */
export const evaluateAudioQc = (metrics, { hasDialogue = true } = {}) => {
    const t = AUDIO_QC_THRESHOLDS;
    const durationSecs = Number(metrics?.durationSecs) || 0;
    const fullMeanDb = metrics?.fullMeanDb ?? null;
    const fullMaxDb = metrics?.fullMaxDb ?? null;
    const tailMeanDb = metrics?.tailMeanDb ?? null;
    const tailMaxDb = metrics?.tailMaxDb ?? null;
    const mergedSilences = mergeAdjacentSilences(metrics?.silences || []);

    const issues = [];
    if (!hasDialogue) {
        return {
            checked: durationSecs > 0,
            pass: true,
            issues: [],
            metrics: {
                durationSecs,
                fullMeanDb,
                fullMaxDb,
                tailMeanDb,
                tailMaxDb,
                trailingSilenceSecs: 0,
                maxInternalStallSecs: 0,
            },
        };
    }

    // 1. Missing or completely silent audio track
    const isEmptyAudio = fullMaxDb === null
        || fullMaxDb < t.emptyMaxVolumeDb
        || (fullMeanDb !== null && fullMeanDb < t.emptyMeanVolumeDb);
    if (isEmptyAudio) {
        issues.push('empty_audio');
        return {
            checked: true,
            pass: false,
            issues,
            metrics: {
                durationSecs,
                fullMeanDb,
                fullMaxDb,
                tailMeanDb,
                tailMaxDb,
                trailingSilenceSecs: durationSecs,
                maxInternalStallSecs: 0,
            },
        };
    }

    // Trailing silence: silence window reaching within 0.18s of clip end
    let trailingSilenceSecs = 0;
    const lastSilence = mergedSilences[mergedSilences.length - 1];
    if (lastSilence && durationSecs > 0 && durationSecs - lastSilence.end <= t.mergeSilenceGapSecs) {
        trailingSilenceSecs = lastSilence.duration;
    }

    // 2. Hard tail cutoff: strong speech energy still present in the final 0.25s
    //    with no trailing silence decay.
    const hasTailReadings = tailMeanDb !== null && tailMaxDb !== null && fullMeanDb !== null && fullMaxDb !== null;
    const isTailCutoff = hasTailReadings
        && tailMeanDb > t.tailCutoffMinMeanDb
        && tailMeanDb >= fullMeanDb - t.tailCutoffMaxDropFromMeanDb
        && tailMaxDb >= fullMaxDb - t.tailCutoffMaxDropFromMaxDb
        && trailingSilenceSecs < t.tailCutoffMaxTrailingSilenceSecs;
    if (isTailCutoff) {
        issues.push('speech_cutoff');
    }

    // 3. Long mid-speech dead-air stall: a silence window that begins AFTER
    //    meaningful speech has started AND ends with meaningful speech still
    //    remaining before the clip ends.
    let maxInternalStallSecs = 0;
    for (const s of mergedSilences) {
        const isLeading = s.start < t.minLeadingSpeechStartSecs;
        const postSpeechSecs = durationSecs > 0 ? Math.max(0, durationSecs - s.end) : 0;
        const isTrailing = postSpeechSecs < t.minPostStallSpeechSecs;
        if (!isLeading && !isTrailing && s.duration > maxInternalStallSecs) {
            maxInternalStallSecs = s.duration;
        }
    }
    if (maxInternalStallSecs >= t.maxInternalStallSecs) {
        issues.push('speech_stall');
    }

    return {
        checked: true,
        pass: issues.length === 0,
        issues,
        metrics: {
            durationSecs: Number(durationSecs.toFixed(2)),
            fullMeanDb,
            fullMaxDb,
            tailMeanDb,
            tailMaxDb,
            trailingSilenceSecs: Number(trailingSilenceSecs.toFixed(2)),
            maxInternalStallSecs: Number(maxInternalStallSecs.toFixed(2)),
        },
    };
};

/**
 * Build the multimodal clip QC prompt for Gemini 4 Hydrogen (`thinkingLevel: 'LOW'`).
 */
export const buildClipQcPrompt = ({
    segment,
    gamingDevice = 'PC',
    avatarPrompt = '',
    toneMode = 'auto',
}) => {
    const duration = Number(segment?.duration) || 8;
    const dialogue = String(segment?.dialogue || '').replace(/^\s*\[[^\]]*\]\s*/, '').trim();
    const sceneMood = segment?.sceneMood || '';
    const vocalTone = String(segment?.vocalTone || '').trim();
    const serious = isSeriousMood(sceneMood, toneMode);
    const effectiveDevice = resolveEffectiveDevice(gamingDevice, avatarPrompt);
    const phoneRule = effectiveDevice === 'Mobile (Vertical)'
        || effectiveDevice === 'Mobile (Horizontal)'
        || effectiveDevice === 'Scene-driven'
        ? 'Phone-back rule applies: if the person holds a phone, ONLY the plain back case may face the camera. Showing a glowing phone screen, app UI, or selfie reflection toward the lens is a defect.'
        : 'If any phone appears in frame, its screen must not face the camera.';

    return [
        'You are a strict but fair video ad QA reviewer inspecting one generated live-action streamer clip.',
        'Watch the attached video AND listen to its audio track carefully from start to finish.',
        '',
        'EXPECTED CLIP SPECIFICATION:',
        `- Duration: ~${duration}s`,
        `- Scripted dialogue: ${dialogue ? `"${dialogue}"` : '(silent — no spoken dialogue expected)'}`,
        `- Expected mood: ${sceneMood || toneMode || 'natural'}${vocalTone ? ` (${vocalTone})` : ''}`,
        `- Serious / no-smiling required: ${serious ? 'YES — must look concerned/serious/empathetic, NOT happily smiling or upbeat' : 'NO — warm, attentive, or neutral conversational delivery is acceptable'}`,
        `- Device rule: ${phoneRule}`,
        '',
        'CHECK THESE 5 SPECIFIC DEFECTS (mark true ONLY when clearly present — avoid false positives):',
        '1. hasPhoneScreenLeak: true ONLY if a smartphone/tablet screen displaying glowing graphics, game UI, or selfie content is clearly turned toward the camera. Holding a phone with ONLY its plain back visible is GOOD (false).',
        '2. hasUiArtifact: true ONLY if the video hallucinates on-screen text, fake download buttons, ad popup cards, URL/link bars, subtitles, HUD graphics, or watermarks. Normal real-world background objects are false.',
        '3. speechCutoff: true ONLY if the speaker is cut off abruptly mid-word or mid-sentence at the end of the clip before finishing the thought. Clean minor rephrasing that finishes cleanly is false.',
        '4. speechStallOrRepeat: true ONLY if there is an awkward mid-speech freeze/dead-air pause (>1.5s before resuming speech) OR the speaker noticeably repeats a word/phrase/sentence unnaturally. Quiet natural silence AFTER finishing the final word is GOOD (false).',
        serious
            ? '5. toneMismatch: true if the speaker is visibly grinning/beaming happily or sounds cheerful/bubbly despite the serious/empathetic/urgent mood requirement. Neutral attentive concern is false.'
            : '5. toneMismatch: true ONLY if the speaker\'s emotion blatantly clashes with the expected mood (e.g. visibly crying/distressed during a warm/exciting clip). Normal neutral/attentive delivery is false.',
        '',
        'Return JSON ONLY matching the schema:',
        '- pass: true if ALL 5 defect booleans are false, otherwise false.',
        '- heardTranscript: exact short transcript of what the speaker actually says.',
        '- summary: one concise sentence (<140 chars) describing the clip quality or exact defect.',
        '- fixHint: empty string if pass=true; otherwise one short concrete instruction (<140 chars) for regenerating this clip cleanly.',
    ].join('\n');
};

/**
 * Merge FFmpeg audio QC + Gemini multimodal QC into one canonical verdict.
 *
 * Fail-open design: if neither check produced a result (e.g. transient API
 * outage + audio probe failure), returns `{ checked: false, pass: true }` so
 * QC infrastructure issues never abort a batch.
 */
export const combineQcResults = ({ audioQc = null, modelQc = null, greenScreenQc = null } = {}) => {
    const audioChecked = Boolean(audioQc?.checked);
    const modelChecked = Boolean(modelQc && typeof modelQc === 'object');
    const greenChecked = Boolean(greenScreenQc?.checked);
    const checked = audioChecked || modelChecked || greenChecked;

    if (!checked) {
        return {
            checked: false,
            pass: true,
            score: 100,
            issues: [],
            summary: '',
            fixHint: '',
            heardTranscript: '',
        };
    }

    const issueSet = new Set();
    if (audioChecked && Array.isArray(audioQc.issues)) {
        for (const code of audioQc.issues) {
            if (QC_ISSUE_CODES.includes(code)) issueSet.add(code);
        }
    }

    if (greenChecked && !greenScreenQc.isGreenScreen) {
        issueSet.add('green_screen_broken');
    }

    if (modelChecked) {
        if (modelQc.hasPhoneScreenLeak) issueSet.add('phone_screen_leak');
        if (modelQc.hasUiArtifact) issueSet.add('ui_artifact');
        if (modelQc.speechCutoff) issueSet.add('speech_cutoff');
        if (modelQc.speechStallOrRepeat) {
            // If audio QC didn't already flag a pure stall, record speech_repeat
            // so the retry hint reinforces both continuous delivery and no repetition.
            if (!issueSet.has('speech_stall')) issueSet.add('speech_repeat');
        }
        if (modelQc.toneMismatch) issueSet.add('tone_mismatch');
    }

    const issues = QC_ISSUE_CODES.filter((c) => issueSet.has(c));
    const penalty = issues.reduce((sum, code) => sum + (QC_ISSUE_WEIGHTS[code] || 15), 0);
    const score = Math.max(0, 100 - penalty);
    const pass = issues.length === 0;

    let summary = String(modelQc?.summary || '').trim().slice(0, 160);
    if (!summary) {
        summary = pass
            ? 'Passed audio and visual QC.'
            : `Flagged: ${issues.map((c) => QC_ISSUE_LABELS[c] || c).join(', ')}.`;
    } else if (!pass && issueSet.has('green_screen_broken')) {
        const pct = Number.isFinite(greenScreenQc?.minFraction)
            ? `${(greenScreenQc.minFraction * 100).toFixed(0)}%`
            : 'low';
        summary = `Green screen integrity dropped (${pct}); ${summary}`.slice(0, 160);
    } else if (!pass && audioChecked && audioQc.issues?.length && !modelQc?.speechCutoff && issueSet.has('speech_cutoff')) {
        summary = `Audio tail cutoff detected; ${summary}`.slice(0, 160);
    }

    const fixHint = pass ? '' : String(modelQc?.fixHint || '').trim().slice(0, 180);
    const heardTranscript = String(modelQc?.heardTranscript || '').trim().slice(0, 300);

    return {
        checked: true,
        pass,
        score,
        issues,
        summary,
        fixHint,
        heardTranscript,
    };
};

/**
 * Translate QC failure codes into concise, natural-prose corrective instructions
 * injected into `buildClipVideoPrompt` on a targeted single-clip retry.
 */
export const buildQcRetryGuidance = ({ issues = [], fixHint = '', serious = false } = {}) => {
    const set = new Set(Array.isArray(issues) ? issues : []);
    const lines = [];

    if (set.has('green_screen_broken')) {
        lines.push('Strictly preserve the completely flat, uniform pure chroma-key green (#00FF00) background from the start frame for the entire clip — zero room scenery, zero shadows, and zero background objects.');
    }
    if (set.has('phone_screen_leak')) {
        lines.push('Keep any smartphone angled strictly toward the speaker so only the plain back case is visible to the camera; never tilt, turn, or reveal the screen.');
    }
    if (set.has('ui_artifact')) {
        lines.push('Render pure camera footage only with zero on-screen text, no popups, no download buttons, no URLs, no banners, and no floating graphics.');
    }
    if (set.has('speech_cutoff')) {
        lines.push('Start speaking right away (~0.3s) at a clear, brisk natural cadence so the final word finishes completely with at least 0.6s of quiet pause before the clip ends.');
    }
    if (set.has('speech_repeat') || set.has('speech_stall')) {
        lines.push('Deliver the exact line smoothly in one continuous pass with zero mid-sentence pauses and zero repeated words or phrases; remain quietly closed-mouth after the last word.');
    }
    if (set.has('tone_mismatch')) {
        lines.push(serious
            ? 'Maintain a genuinely serious, concerned facial expression and empathetic urgent voice throughout — do not smile, grin, or sound upbeat.'
            : 'Match the facial expression and vocal warmth naturally to the requested tone.');
    }
    if (set.has('empty_audio')) {
        lines.push('Produce clear, well-paced natural spoken audio synchronized with accurate lip movement.');
    }

    const cleanHint = String(fixHint || '')
        .replace(/https?:\/\/\S+/gi, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 160);
    if (cleanHint && lines.length < 3) {
        lines.push(cleanHint);
    }
    return lines;
};

/**
 * Build a targeted prompt to shorten one shot's dialogue by ~15% when QC
 * detects a mid-word/end-of-clip `speech_cutoff`.
 */
export const buildQcShortenDialoguePrompt = ({
    segment,
    pacing = 'Normal',
    isFinalShot = false,
    targetMaxWords = null,
}) => {
    const dialogue = String(segment?.dialogue || '').replace(/^\s*\[[^\]]*\]\s*/, '').trim();
    const duration = Number(segment?.duration) || 8;
    const words = dialogue ? dialogue.split(/\s+/).filter(Boolean).length : 0;
    const goalWords = targetMaxWords || Math.max(5, Math.floor(words * 0.84));

    return [
        `The previous ${duration}s video take cut off the speaker right before the end.`,
        `Shorten ONLY this spoken line by about 15% (to ~${goalWords} words, pacing: ${pacing}) so it finishes comfortably with ~0.6–1.0s of breathing room.`,
        `- Current line (${words} words): "${dialogue}"`,
        `- Mood to preserve: ${segment?.sceneMood || 'natural'}${segment?.vocalTone ? ` (${segment.vocalTone})` : ''}`,
        isFinalShot
            ? '- This is the FINAL shot: keep the call to action clear and intact.'
            : '- Keep the exact hook/meaning intact using tighter everyday words.',
        '- Output clean spoken words only — no brackets, stage directions, or URLs.',
        'Return JSON only: { "dialogue": string }.',
    ].join('\n');
};

/**
 * Pick the strongest candidate from 1..N generated takes of the same clip.
 *
 * Rules:
 *  1. Any passing candidate beats a failing candidate (if multiple pass, prefer
 *     the earliest so we stay deterministic).
 *  2. If every candidate failed QC, keep the highest-scoring one (fewest /
 *     least-severe defects); tie-break in favor of the latest retry take.
 */
export const selectBestClipCandidate = (candidates = []) => {
    if (!Array.isArray(candidates) || !candidates.length) return null;
    const passing = candidates.find((c) => c?.qc?.pass);
    if (passing) return passing;

    let best = candidates[0];
    for (let i = 1; i < candidates.length; i += 1) {
        const cur = candidates[i];
        const bestScore = best?.qc?.score ?? 0;
        const curScore = cur?.qc?.score ?? 0;
        if (curScore >= bestScore) {
            best = cur;
        }
    }
    return best;
};

/**
 * Compact per-clip QC record persisted inside `variant.clipQc[clipIdx]`
 * (small enough to stay well clear of Datastore entity size limits).
 */
export const compactClipQcRecord = ({
    qc,
    retries = 0,
    repairedIssues = [],
} = {}) => ({
    checked: Boolean(qc?.checked),
    pass: qc ? Boolean(qc.pass) : true,
    retries: Math.max(0, Number(retries) || 0),
    issues: Array.isArray(qc?.issues) ? qc.issues.filter((c) => QC_ISSUE_CODES.includes(c)) : [],
    ...(Array.isArray(repairedIssues) && repairedIssues.length
        ? { repairedIssues: [...new Set(repairedIssues.filter((c) => QC_ISSUE_CODES.includes(c)))] }
        : {}),
    summary: String(qc?.summary || '').trim().slice(0, 160),
});
