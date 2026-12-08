/**
 * Shared prompt construction, action sanitization, and emotional delivery rules
 * for Autopilot (and aligned with the interactive Studio wizard).
 *
 * Pure module (no I/O) so every safety constraint — preventing phone-screen
 * leaks, hallucinated download popups / fake URLs, mid-sentence speech cutoffs,
 * and tone-deaf cheerful delivery over tragic footage — is directly unit-tested.
 */

export const TONE_MODES = ['auto', 'empathetic', 'urgent', 'cozy', 'energetic'];

export const SCENE_MOODS = [
    'dramatic_sad',
    'urgent_crisis',
    'tense_suspense',
    'cozy_warm',
    'exciting_hype',
    'funny_playful',
    'relieved_hopeful',
];

export const SERIOUS_MOODS = new Set([
    'dramatic_sad',
    'urgent_crisis',
    'tense_suspense',
]);

const TONE_MODE_INSTRUCTIONS = {
    auto: [
        'EMOTIONAL MATCHING (CRITICAL — AUTO): Watch the actual gameplay visuals in each timestamp window and match the streamer\'s emotion, facial expression, and vocal tone to what is happening on screen.',
        '- If the footage shows characters suffering, freezing, crying, abandoned, injured, betrayed, or in danger/crisis (common in dramatic story ads), set sceneMood to "dramatic_sad" or "urgent_crisis". The streamer MUST react with genuine empathy, shock, worry, or urgency — NEVER cheerful, bubbly, or smiling.',
        '- If the footage shifts mid-video from crisis to rescue, repair, warmth, or reward, shift sceneMood from "dramatic_sad"/"urgent_crisis" in the earlier shot to "relieved_hopeful" in the later shot.',
        '- If the footage is cozy, relaxing, or satisfying (merging, decorating, cooking), use "cozy_warm" or "relieved_hopeful" with a warm, natural conversational tone.',
        '- If the footage is fast action, combat, or big rewards, use "exciting_hype".',
    ].join('\n'),
    empathetic: 'EMOTIONAL TONE LOCK (EMPATHETIC / DRAMATIC): Keep the streamer deeply compassionate, serious, worried, and emotionally invested in helping the characters. Use sceneMood "dramatic_sad" (or "relieved_hopeful" only on a warm rescue/CTA resolution). Never sound bubbly, sarcastic, or overly cheerful.',
    urgent: 'EMOTIONAL TONE LOCK (URGENT / HIGH-STAKES): Keep the streamer tense, focused, and urgent — reacting as if every second matters. Use sceneMood "urgent_crisis" or "tense_suspense". Never sound casual or smiling.',
    cozy: 'EMOTIONAL TONE LOCK (COZY / RELAXED): Keep the streamer warm, calm, friendly, and conversational — like sharing a relaxing favorite game with a friend. Use sceneMood "cozy_warm".',
    energetic: 'EMOTIONAL TONE LOCK (HIGH ENERGY): Keep the streamer enthusiastic, upbeat, and high-energy. Use sceneMood "exciting_hype".',
};

const DEVICE_SCRIPT_HINTS = {
    'PC': 'Streamer sits at a desk using a keyboard and mouse; eyes mostly toward the monitor below camera, occasional natural glances to the lens.',
    'Console': 'Streamer holds a standard game controller with both hands; gestures stay subtle around the controller.',
    'Mobile (Vertical)': 'Streamer holds a smartphone UPRIGHT (portrait) facing themselves; ONLY the plain back of the phone is visible to the camera. NEVER turn, tilt, or hold up the phone screen toward the camera.',
    'Mobile (Horizontal)': 'Streamer holds a smartphone SIDEWAYS (landscape) with both hands facing themselves; ONLY the plain back of the phone is visible to the camera. NEVER turn, tilt, or hold up the phone screen toward the camera.',
    'Hands-free (No device)': 'Streamer holds NO device at all (no phone, controller, or keyboard visible); looks directly into the camera and uses natural subtle hand gestures.',
};

const DEVICE_AVATAR_RULES = {
    'PC': {
        action: 'Seated at a desk using a keyboard and mouse.',
        gaze: 'Looking slightly down toward the monitor below the camera lens.',
        negatives: 'game controller, gamepad, smartphone, handheld console',
    },
    'Console': {
        action: 'Holding a standard console game controller naturally with both hands.',
        gaze: 'Looking slightly down toward the screen below the camera lens.',
        negatives: 'smartphone, mobile phone, keyboard, mouse',
    },
    'Mobile (Vertical)': {
        action: 'Holding a smartphone vertically (portrait orientation) facing themselves. CRITICAL: ONLY the plain back of the phone is visible to the camera — the phone screen is turned completely away from the lens and NEVER visible.',
        gaze: 'Looking slightly down toward the phone screen they are holding.',
        negatives: 'visible phone screen, phone screen facing camera, selfie screen, game UI on phone, controller, keyboard',
    },
    'Mobile (Horizontal)': {
        action: 'Holding a smartphone horizontally (landscape orientation) with both hands facing themselves. CRITICAL: ONLY the plain back of the phone is visible to the camera — the phone screen is turned completely away from the lens and NEVER visible.',
        gaze: 'Looking slightly down toward the phone screen they are holding.',
        negatives: 'visible phone screen, phone screen facing camera, selfie screen, game UI on phone, controller, keyboard',
    },
    'Hands-free (No device)': {
        action: 'Completely hands-free with empty hands. No phone, controller, keyboard, mouse, or monitor between the streamer and the camera.',
        gaze: 'Looking directly into the camera lens.',
        negatives: 'phone, smartphone, controller, gamepad, keyboard, mouse, monitor, laptop, equipment blocking view',
    },
};

const GREEN_SCREEN_BLOCK = [
    'BACKGROUND (CRITICAL):',
    'The entire background must be one perfectly flat, uniform pure chroma-key green (#00FF00).',
    'No gradient, no vignette, no lighting falloff, no shadows cast onto the background,',
    'no props, no floor or wall lines. Nothing but flat green behind the subject.',
    'CRITICAL: Do NOT use any green, teal, or lime colour anywhere on the subject —',
    'not on skin, hair, clothing, headphones, phone case, or accessories. Green on the subject will be cut away.',
].join('\n');

const GREEN_SCREEN_RETRY_HINTS = [
    '',
    'RETRY EMPHASIS: The previous image did not have a clean green screen. Remove EVERY background object, wall, room detail, and shadow. Fill 100% of the area behind the person with solid, evenly lit chroma-key green (#00FF00).',
    'FINAL ATTEMPT EMPHASIS: Studio chroma-key green backdrop (#00FF00) ONLY behind the streamer. Zero furniture, zero gradient, zero green clothing.',
];

/**
 * Check if the user's avatar description explicitly asks for a strong smile/laugh.
 * Otherwise we bias toward an attentive neutral expression so the start frame
 * can animate cleanly into worried/serious OR upbeat scenes without locking
 * the video model's voice into a permanent cheerful grin.
 */
const userRequestedBigSmile = (text) =>
    /\b(big smile|grinning|laughing|beaming|huge smile|ecstatic|laugh)\b|大笑|灿烂微笑|哈哈/i.test(String(text || ''));

/**
 * Wrap the user's streamer description in consistent framing, device, expression,
 * and anti-UI rules for image generation (Nano Banana 2.1 / Gemini Image).
 */
export const buildAvatarPrompt = ({
    userPrompt,
    gamingDevice = 'PC',
    removeBackground = false,
    hasReference = false,
    retryAttempt = 0,
}) => {
    const cleanPrompt = String(userPrompt || '').trim();
    const device = DEVICE_AVATAR_RULES[gamingDevice] || DEVICE_AVATAR_RULES.PC;
    const expressionRule = userRequestedBigSmile(cleanPrompt)
        ? 'Expression: Match the expression described by the user while keeping it natural and photorealistic.'
        : 'Expression: Natural, attentive, emotionally neutral and engaged (relaxed closed mouth or very subtle composure — NOT an exaggerated wide grin or cheesy commercial smile), so the face can naturally express concern, surprise, or warmth when animated.';

    const parts = [
        `Generate ${hasReference ? 'an' : 'a photorealistic'} webcam-style portrait of a live gaming streamer.`,
        '',
        hasReference ? [
            'REFERENCE CHARACTER ADHERENCE:',
            '- Preserve the exact facial features, hair, skin tone, clothing, and visual style of the provided reference image.',
            '- Apply the camera framing, device posture, and background rules below.',
        ].join('\n') : 'STYLE: Photorealistic, crisp focus, natural livestream webcam lighting, realistic skin texture.',
        '',
        'CAMERA & FRAMING:',
        '- Locked webcam shot, direct frontal slight-overhead angle, head and upper shoulders/chest clearly framed.',
        `- Gaze: ${device.gaze}`,
        `- ${expressionRule}`,
        '',
        'SUBJECT & ACTION:',
        `- Description: ${cleanPrompt}`,
        `- Device posture: ${device.action}`,
    ];

    if (removeBackground) {
        parts.push('', GREEN_SCREEN_BLOCK);
        const hint = GREEN_SCREEN_RETRY_HINTS[Math.min(retryAttempt, GREEN_SCREEN_RETRY_HINTS.length - 1)];
        if (hint) parts.push(hint);
    }

    const negs = [
        'any text, captions, subtitles, watermarks, logos, URLs, links, download buttons, ad banners, popup cards, UI overlays, HUD elements',
        'microphones blocking the face, headphones covering the eyes',
        device.negatives,
        removeBackground ? 'room background, furniture, wall, window, gradient background, green clothing, green hair' : '',
    ].filter(Boolean).join(', ');

    parts.push('', `NEGATIVE CONSTRAINTS (STRICTLY FORBIDDEN): ${negs}.`);
    return parts.join('\n');
};

/**
 * Strip or neutralize action descriptions that empirically cause Gemini Omni /
 * Veo to hallucinate fake download popups, bogus URL bars, or mirror/fake phone
 * screens turned toward the camera.
 */
export const sanitizeActionPrompt = (rawPrompt, gamingDevice = 'PC') => {
    let text = String(rawPrompt || '').trim();
    if (!text) return 'Maintains natural eye contact with subtle, authentic facial expressions.';

    // Never allow literal URLs inside an action prompt.
    text = text.replace(/https?:\/\/\S+|www\.\S+/gi, '').trim();

    // Neutralize phone-screen-to-camera instructions.
    const phoneFlipPatterns = [
        /\b(holds?|lifts?|turns?|tilts?|flips?|angles?|shows?|displays?|presents?)\s+(up\s+)?(the\s+|their\s+|a\s+)?(phone|smartphone|mobile|screen|device)(\s+screen)?\s+(toward|towards|to|at)\s+(the\s+)?(camera|lens|viewer|viewers|audience)\b[^.,;!?]*/gi,
        /\bshowing\s+(the\s+)?(game|gameplay|screen|app)\s+on\s+(the\s+|their\s+)?(phone|screen|device)\b[^.,;!?]*/gi,
        /\b(phone|screen)\s+(facing|turned\s+toward|turned\s+to)\s+(the\s+)?(camera|lens|viewer|viewers)\b[^.,;!?]*/gi,
    ];
    for (const re of phoneFlipPatterns) {
        text = text.replace(re, 'keeps attention engaged without turning any screen toward the camera');
    }

    // Neutralize "pointing down at download button / link / banner" — this exact
    // gesture + CTA speech triggers hallucinated ad cards and fake URL bars.
    const pointingUiPatterns = [
        /\b(points?|pointing|gestures?|gesturing|taps?|tapping)\s+(down|downward|downwards|below|at|toward|towards)\s+(at\s+)?(the\s+)?(bottom|screen|camera|download(\s+button|\s+link|\s+banner)?|link|button|banner|popup|card|prompt|cta|overlay|store\s+link)\b[^.,;!?]*/gi,
        /\b(points?|pointing)\s+(down|downward|downwards|below)\b[^.,;!?]*/gi,
    ];
    for (const re of pointingUiPatterns) {
        text = text.replace(re, 'looks warmly into the camera with a subtle encouraging nod');
    }

    // Strip any explicit mentions of fake overlays/popups/UI banners in the streamer shot.
    text = text.replace(
        /\b(download\s+button|popup\s+card|ad\s+banner|url\s+bar|link\s+banner|on-screen\s+text|floating\s+ui)\b/gi,
        ''
    );

    // Collapse double spaces / stray punctuation from replacements.
    text = text
        .replace(/\s{2,}/g, ' ')
        .replace(/\s+([.,;!?])/g, '$1')
        .replace(/^[,;.\s]+/, '')
        .trim();

    if (gamingDevice === 'Hands-free (No device)') {
        text = text.replace(/\b(holding|tapping|gripping)\s+(the\s+|a\s+|their\s+)?(phone|smartphone|controller|gamepad)\b/gi, 'gesturing naturally with empty hands');
    }

    return text || 'Reacts naturally with authentic facial expressions and composed posture.';
};

/**
 * Distinct narrative angles for multi-variant batches.
 *
 * Gemini 4 models ignore `temperature`, so variant diversity has to come from
 * genuinely distinct narrative structures rather than sampling randomness.
 * Each angle is written to stay compatible with BOTH dramatic/sad story hooks
 * and casual/exciting gameplay.
 */
const VARIANT_ANGLES = [
    'Open with an immediate emotional reaction to the opening visual moment on screen, then connect it to what the player can do.',
    'Open with a direct, relatable question to the viewer about what is unfolding on screen.',
    'Open with the single highest-stakes problem or standout mechanic shown in the footage.',
    'Open from a personal first-person perspective ("I couldn\'t believe..." / "I just found...") reacting genuinely to the clip.',
    'Open by highlighting the contrast or turning point in the footage (before vs. after, struggle vs. rescue, or empty vs. transformed).',
    'Open with a curious detail in the footage that makes viewers want to see what happens next.',
    'Open by putting the viewer in the driver\'s seat ("Would you help them?" / "See how fast you can...").',
    'Open with the atmosphere and emotional stakes first, then smoothly transition into how the gameplay resolves it.',
    'Open with what sets this game apart from similar titles, grounded directly in what appears on screen.',
    'Open with concise urgency about jumping in to change the outcome shown on screen.',
];

/**
 * Build the Autopilot script-generation prompt for Gemini 4 Hydrogen / Argon.
 *
 * Uses a deterministic shot plan (`shotPlan`) so:
 *  - 15s recordings get a single continuous 14–15s shot (zero mid-video cuts)
 *  - 30s / 45s / 60s+ recordings get balanced 10–15s shots aligned to exact
 *    timestamp windows of the video
 *  - Every shot receives an explicit word + syllable + CJK character ceiling
 *  - Every shot classifies `sceneMood`, `vocalTone`, and `facialExpression`
 *    directly from the visuals in its timestamp window.
 */
export const buildAutopilotScriptPrompt = ({ brief, spec, shotPlan, angleIdx = 0 }) => {
    const toneMode = TONE_MODES.includes(spec.toneMode) ? spec.toneMode : 'auto';
    const pacing = spec.dialoguePacing || 'Normal';
    const deviceHint = DEVICE_SCRIPT_HINTS[spec.gamingDevice] || DEVICE_SCRIPT_HINTS.PC;
    const angle = VARIANT_ANGLES[angleIdx % VARIANT_ANGLES.length];

    const shotLines = shotPlan.map((slot) => (
        `  - Shot ${slot.id} (${slot.startTime}–${slot.endTime}, EXACT duration=${slot.duration}s): `
        + `HARD MAX ${slot.budget.maxWords} English words (ideal ${slot.budget.targetWords} words, ≤${slot.budget.maxSyllables} syllables; `
        + `if CJK, ≤${slot.budget.maxCjkChars} characters).`
    ));

    const totalSec = shotPlan.reduce((sum, s) => sum + s.duration, 0);
    const hasGameplay = Boolean(brief.gameplayGcsUri) && spec.layoutType !== 'streamer-only';

    return [
        `You are scripting a short promotional streamer commentary video for the game "${brief.gameTitle}".`,
        hasGameplay
            ? 'The attached video is the EXACT gameplay footage the streamer appears over. Watch every timestamp window carefully and react directly to what happens on screen in chronological order.'
            : '',
        brief.searchGrounding && brief.gameUrl
            ? `Use Google Search to research "${brief.gameTitle}" using its official store page (${brief.gameUrl}) for accurate game mechanics and context. NEVER speak, spell out, or display any URL or website address in dialogue or actions.`
            : 'Do NOT invent unverified game features. Base commentary strictly on the visible footage and brief.',
        `Platform / device: ${spec.gamingDevice || 'PC'}. ${deviceHint}`,
        brief.callToAction
            ? `CALL TO ACTION: The final sentence of the last shot must naturally deliver this call to action: "${brief.callToAction}" (without mentioning any URL).`
            : '',
        spec.extraInstructions ? `Additional user direction: ${spec.extraInstructions}` : '',
        '',
        TONE_MODE_INSTRUCTIONS[toneMode],
        '',
        `CREATIVE ANGLE FOR THIS VARIANT: ${angle}`,
        '',
        `EXACT SHOT SCHEDULE (TOTAL = ${totalSec}s, ${shotPlan.length} shot${shotPlan.length === 1 ? '' : 's'}):`,
        `You MUST output EXACTLY ${shotPlan.length} JSON object${shotPlan.length === 1 ? '' : 's'} matching these exact IDs, timestamps, and durations:`,
        ...shotLines,
        '',
        `STRICT SPEECH BUDGET (pacing: ${pacing}):`,
        '- Every clip has ~1.0 second of natural start/end breathing room. Dialogue that exceeds the word or syllable limit WILL BE CUT OFF MID-WORD when the clip ends.',
        '- Prefer short, punchy, conversational words over long multi-syllable words.',
        '- Finish the final sentence cleanly so the streamer finishes speaking at least 0.5 seconds before the shot ends.',
        '- Never put stage directions inside `dialogue`; put vocal delivery in `vocalTone` and physical expressions in `facialExpression`.',
        '',
        'STRICT ANTI-HALLUCINATION VISUAL RULES (for the `prompt` field):',
        '1. Describe ONLY the human streamer\'s facial expressions, posture, and subtle natural gestures (pure real-world webcam view).',
        '2. NEVER mention game graphics, game UI, popups, download buttons, ad cards, links, URLs, or text overlays.',
        '3. NEVER describe the streamer turning, lifting, tilting, or showing a phone screen toward the camera.',
        '4. NEVER describe the streamer pointing down/below at a download button, link, or banner (even during the CTA — use warm direct eye contact and a gentle nod instead).',
        '5. NEVER describe camera movement (zoom, pan, tilt, cuts) or background music/singing/dancing.',
        '6. Keep device posture consistent across every shot (do not suddenly drop or summon a phone between shots).',
        '',
        'OUTPUT FIELDS PER SHOT (JSON array only):',
        '- id, startTime, endTime, duration: MUST match the exact schedule above.',
        `- sceneMood: one of ${SCENE_MOODS.join(', ')}.`,
        '- vocalTone: concise delivery instruction matching the footage mood (e.g. "genuinely worried, urgent, empathetic — not cheerful" or "warm, relieved, encouraging").',
        '- facialExpression: specific micro-expressions matching sceneMood (e.g. "furrowed brows, concerned eyes, tense mouth, no smiling").',
        '- prompt: pure human action description following all anti-hallucination rules above.',
        '- dialogue: clean spoken lines strictly inside the word & syllable limits above.',
        'Return JSON only.',
    ].filter(Boolean).join('\n');
};

/**
 * Compact prompt to shorten ONLY the shots that exceeded their speech budget.
 */
export const buildTightenDialoguePrompt = (segments, violations, pacing = 'Normal') => {
    const items = violations.map((v) => {
        const seg = segments[v.idx];
        const isLast = v.idx === segments.length - 1;
        return [
            `Shot ${seg.id} (${seg.duration}s, sceneMood=${seg.sceneMood || 'auto'}${isLast ? ', FINAL SHOT — keep the CTA intact' : ''}):`,
            `  Current (${v.words} words, ${v.syllables} syllables${v.cjkChars ? `, ${v.cjkChars} CJK chars` : ''}): "${seg.dialogue}"`,
            `  REQUIRED LIMIT: ≤${v.maxWords} words AND ≤${v.maxSyllables} syllables (ideal ~${v.targetWords} words${v.cjkChars ? `; ≤${v.maxCjkChars} CJK chars` : ''}).`,
        ].join('\n');
    }).join('\n\n');

    return [
        `Shorten the following streamer dialogue line(s) so each one finishes comfortably within its clip duration (pacing: ${pacing}) with at least 0.5s to spare.`,
        'Rules:',
        '- Keep the EXACT emotional mood and key meaning (and keep the CTA if marked FINAL SHOT).',
        '- Use crisp, short everyday words instead of long multi-syllable words.',
        '- Do NOT include any URLs, brackets, or stage directions in the dialogue.',
        '- STRICTLY satisfy both the word limit and syllable limit for every shot listed below.',
        '',
        items,
        '',
        'Return a JSON array of { "id": number, "dialogue": string } for ONLY the shots listed above.',
    ].join('\n');
};

/**
 * Determine whether a shot should enforce strict anti-smiling / serious emotional delivery.
 */
export const isSeriousMood = (sceneMood, toneMode = 'auto') => {
    if (toneMode === 'empathetic' || toneMode === 'urgent') {
        return sceneMood !== 'relieved_hopeful';
    }
    return SERIOUS_MOODS.has(sceneMood);
};

/**
 * Construct the final video-generation prompt for a single Autopilot clip.
 *
 * Designed for `gemini-omni-1.2-flash` (3–15s) and compatible with
 * `veo-3.1-fast-generate-001` (4/6/8s fallback).
 */
export const buildClipVideoPrompt = ({
    segment,
    gamingDevice = 'PC',
    toneMode = 'auto',
    softened = false,
}) => {
    const duration = Number(segment.duration) || 8;
    const action = sanitizeActionPrompt(segment.prompt, gamingDevice);
    const dialogue = String(segment.dialogue || '').trim();
    const sceneMood = segment.sceneMood || '';
    const serious = isSeriousMood(sceneMood, toneMode);

    const vocalTone = String(segment.vocalTone || '').trim()
        || (serious
            ? 'genuinely worried, empathetic, serious and urgent'
            : toneMode === 'cozy'
                ? 'warm, calm, relaxed and friendly'
                : 'natural, authentic, conversational');

    const facialExpression = String(segment.facialExpression || '').trim()
        || (serious
            ? 'furrowed brows, concerned eyes, serious empathetic expression'
            : 'natural attentive expression');

    let deviceConstraint = '';
    if (gamingDevice === 'Mobile (Vertical)') {
        deviceConstraint = 'PHONE RULE: Streamer holds smartphone vertically facing ONLY themselves. ONLY the plain back of the phone is visible to the camera. NEVER flip, tilt, raise, or show the phone screen toward the camera. Maintain consistent hand/phone posture for the entire clip.';
    } else if (gamingDevice === 'Mobile (Horizontal)') {
        deviceConstraint = 'PHONE RULE: Streamer holds smartphone horizontally with both hands facing ONLY themselves. ONLY the plain back of the phone is visible to the camera. NEVER flip, tilt, raise, or show the phone screen toward the camera. Maintain consistent hand/phone posture for the entire clip.';
    } else if (gamingDevice === 'PC') {
        deviceConstraint = 'DEVICE RULE: Seated at desk with keyboard and mouse. No mobile phones or console controllers. Eyes stay naturally oriented toward the monitor below camera with occasional glances to the lens.';
    } else if (gamingDevice === 'Console') {
        deviceConstraint = 'DEVICE RULE: Holds a standard game controller with both hands. No mobile phones or keyboards. Keep controller posture steady throughout the clip.';
    } else if (gamingDevice === 'Hands-free (No device)') {
        deviceConstraint = 'DEVICE RULE: Completely hands-free. No phone, controller, keyboard, or equipment in frame. Streamer looks directly into the camera lens.';
    }

    const emotionBlock = serious
        ? [
            `EMOTION & VOCAL DELIVERY (CRITICAL): ${vocalTone}.`,
            `FACIAL EXPRESSION: ${facialExpression}.`,
            'ANTI-CHEERFUL CONSTRAINT: This is a serious/emotional scene. DO NOT smile, DO NOT grin, DO NOT laugh, and DO NOT use an upbeat, bubbly, or cheerful commercial voice.',
        ].join('\n')
        : [
            `EMOTION & VOCAL DELIVERY: ${vocalTone}.`,
            `FACIAL EXPRESSION: ${facialExpression}.`,
        ].join('\n');

    // Strip any accidental leading brackets before optionally prefixing an explicit
    // delivery tag for serious scenes so Omni's audio synthesis matches the mood.
    const cleanDialogue = dialogue.replace(/^\s*\[[^\]]*\]\s*/, '').trim();
    const taggedDialogue = serious && cleanDialogue
        ? `[${vocalTone.slice(0, 70)}] ${cleanDialogue}`
        : cleanDialogue;

    const framingNote = softened
        ? 'FRAMING: Relaxed medium-wide waist-up webcam shot with soft natural lighting, keeping a comfortable distance from the lens.'
        : 'CAMERA: LOCKED TRIPOD SHOT. Static framing and constant distance. Single continuous take — ZERO cuts, ZERO zoom, ZERO pan, ZERO tilt.';

    return [
        'IMAGE-TO-VIDEO GENERATION — REAL-WORLD WEBCAM FOOTAGE ONLY.',
        '',
        'STRICT TECHNICAL CONSTRAINTS (MUST FOLLOW):',
        `1. ${framingNote}`,
        '2. ZERO OVERLAYS OR UI: Pure real-world person on webcam ONLY. ABSOLUTELY NO on-screen text, NO subtitles, NO URLs, NO website links, NO download buttons, NO ad popups, NO game cards, NO HUD, NO banners, NO floating graphics, NO watermarks.',
        `3. ${deviceConstraint}`,
        '4. AUDIO: Clean natural spoken human voice ONLY with accurate lip sync. NO background music, NO sound effects.',
        `5. SPEECH TIMING: Exact clip length is ${duration} seconds. Speak clearly at a natural, unhurried pace so the ENTIRE line finishes completely with at least 0.5 seconds of quiet visual reaction remaining before the clip ends. Never cut off mid-word.`,
        '',
        emotionBlock,
        '',
        `STREAMER ACTION: ${action}`,
        '',
        taggedDialogue
            ? `SPOKEN DIALOGUE: Streamer says: "${taggedDialogue}"`
            : 'SPOKEN DIALOGUE: Streamer is silent with mouth closed.',
    ].join('\n');
};
