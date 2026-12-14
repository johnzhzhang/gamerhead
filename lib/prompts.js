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
    'PC': 'Person uses a keyboard and mouse at a desk; eyes mostly toward the screen with occasional natural glances to the lens.',
    'Console': 'Person holds a standard game controller with both hands; gestures stay subtle around the controller.',
    'Mobile (Vertical)': 'Person holds a smartphone UPRIGHT (portrait) facing themselves; ONLY the plain back of the phone is visible to the camera. NEVER turn, tilt, or hold up the phone screen toward the camera.',
    'Mobile (Horizontal)': 'Person holds a smartphone SIDEWAYS (landscape) with both hands facing themselves; ONLY the plain back of the phone is visible to the camera. NEVER turn, tilt, or hold up the phone screen toward the camera.',
    'Hands-free (No device)': 'Person holds NO device at all (no phone, controller, or keyboard visible); looks directly into the camera and uses natural subtle hand gestures.',
    'Scene-driven': 'Person stays naturally inside the exact setting and pose shown in the start frame. If holding a phone, ONLY the plain back of the phone is visible to the camera — NEVER turn or show the phone screen toward the lens.',
};

const USER_MENTIONS_PHONE_RE = /\b(phone|smartphone|mobile\s*phone|cell\s*phone|iphone|android\s*phone|handheld\s*phone)\b|手机|拿手机|手持手机|举着手机|玩手机/i;
const USER_MENTIONS_LANDSCAPE_PHONE_RE = /\b(horizontal|landscape|sideways)\b|横屏|横握|横着拿|双手横/i;
const USER_MENTIONS_CONTROLLER_RE = /\b(controller|gamepad|joystick|ps5|xbox|switch)\b|手柄|游戏机/i;
const USER_MENTIONS_PC_RE = /\b(pc|desktop|keyboard|mouse|gaming\s*chair|monitor|desk|laptop)\b|电脑|台式|键盘|鼠标|书桌|电竞桌|显示器|笔记本/i;
const USER_MENTIONS_HANDS_FREE_RE = /\b(hands[- ]?free|empty\s*hands|no\s*device|no\s*phone)\b|空手|不拿设备|不拿手机/i;
const USER_MENTIONS_NON_DESK_SCENE_RE = /\b(plaza|square|street|park|outdoor|outdoors|outside|cafe|coffee\s*shop|couch|sofa|bed|bedroom|car|beach|mall|rooftop|garden|balcony|subway|train|airport|standing|walking|city|town)\b|广场|街头|街边|路边|公园|户外|室外|室外|大街|马路|咖啡|沙发|床上|客厅|卧室|车里|海边|草坪|商场|天台|操场|地铁|站着|走路|逛街/i;

/**
 * Reconcile the dropdown `gamingDevice` (which defaults to 'PC' in the form)
 * with explicit props or outdoor/non-desk locations the user wrote in
 * `avatarPrompt`. User intent in `avatarPrompt` always wins over a default
 * dropdown so writing "在广场上手持手机" is never overridden by "Seated at a
 * desk ... FORBIDDEN: smartphone".
 */
export const resolveEffectiveDevice = (gamingDevice = 'PC', userPrompt = '') => {
    const text = String(userPrompt || '').trim();
    const declared = gamingDevice || 'PC';
    if (!text) return declared;

    const wantsPhone = USER_MENTIONS_PHONE_RE.test(text);
    const wantsController = USER_MENTIONS_CONTROLLER_RE.test(text);
    const wantsPc = USER_MENTIONS_PC_RE.test(text);
    const wantsHandsFree = USER_MENTIONS_HANDS_FREE_RE.test(text);
    const nonDeskScene = USER_MENTIONS_NON_DESK_SCENE_RE.test(text);

    if (wantsPhone && !wantsPc) {
        if (declared === 'Mobile (Horizontal)' || USER_MENTIONS_LANDSCAPE_PHONE_RE.test(text)) {
            return 'Mobile (Horizontal)';
        }
        return 'Mobile (Vertical)';
    }
    if (wantsController && declared === 'PC' && !wantsPc) {
        return 'Console';
    }
    if (wantsHandsFree && !wantsPhone && !wantsController) {
        return 'Hands-free (No device)';
    }
    // If the dropdown is still on default 'PC' but the user explicitly asked for
    // an outdoor plaza, sofa, street, cafe, etc. with no desk/PC mentioned, do not
    // force a computer desk or ban phones.
    if (declared === 'PC' && nonDeskScene && !wantsPc) {
        return 'Scene-driven';
    }
    return declared;
};

const DEVICE_AVATAR_RULES = {
    'PC': {
        framing: 'Medium chest-up live-action shot.',
        action: 'At a desk with a keyboard and mouse unless the user description specifies a different pose.',
        gaze: 'Natural gaze toward the screen or camera.',
        negatives: 'game controller, gamepad',
    },
    'Console': {
        framing: 'Medium waist-up live-action shot so hands and controller are naturally visible.',
        action: 'Holding a standard console game controller naturally with both hands.',
        gaze: 'Natural gaze toward the screen or camera.',
        negatives: 'keyboard, mouse',
    },
    'Mobile (Vertical)': {
        framing: 'Medium waist-up live-action shot so the person, the hands holding the phone, and the full background environment are clearly visible.',
        action: 'Holding a smartphone vertically (portrait orientation) facing themselves. CRITICAL: ONLY the plain back of the phone is visible to the camera — the phone screen is turned completely away from the lens and NEVER visible.',
        gaze: 'Looking naturally toward the camera or slightly toward the phone they hold.',
        negatives: 'visible phone screen, phone screen facing camera, selfie screen, game UI on phone',
    },
    'Mobile (Horizontal)': {
        framing: 'Medium waist-up live-action shot so the person, both hands holding the phone, and the full background environment are clearly visible.',
        action: 'Holding a smartphone horizontally (landscape orientation) with both hands facing themselves. CRITICAL: ONLY the plain back of the phone is visible to the camera — the phone screen is turned completely away from the lens and NEVER visible.',
        gaze: 'Looking naturally toward the camera or slightly toward the phone they hold.',
        negatives: 'visible phone screen, phone screen facing camera, selfie screen, game UI on phone',
    },
    'Hands-free (No device)': {
        framing: 'Medium chest-up or waist-up live-action shot so the person and requested background environment are clearly visible.',
        action: 'Hands-free with empty hands (no phone, controller, keyboard, or equipment in hand).',
        gaze: 'Looking naturally toward the camera lens.',
        negatives: 'phone, smartphone, controller, gamepad, keyboard, mouse',
    },
    'Scene-driven': {
        framing: 'Medium waist-up live-action shot so the person, their pose/props, and the full requested background environment are clearly visible.',
        action: 'Follow the exact pose, environment, and props in the user description. If holding a phone, ONLY the plain back of the phone may face the camera — NEVER show a visible phone screen facing the lens.',
        gaze: 'Natural gaze toward the camera or subject of attention.',
        negatives: 'visible phone screen, phone screen facing camera, selfie screen, game UI on phone',
    },
};

const GREEN_SCREEN_BLOCK = [
    'BACKGROUND OVERRIDE (CRITICAL — REMOVE BACKGROUND ENABLED):',
    'Replace the background entirely with one perfectly flat, uniform pure chroma-key green (#00FF00).',
    'No gradient, no vignette, no lighting falloff, no shadows cast onto the background,',
    'no props, no floor or wall lines. Nothing but flat green behind the subject.',
    'CRITICAL: Do NOT use any green, teal, or lime colour anywhere on the subject —',
    'not on skin, hair, clothing, headphones, phone case, or accessories. Green on the subject will be cut away.',
].join('\n');

const GREEN_SCREEN_RETRY_HINTS = [
    '',
    'RETRY EMPHASIS: The previous image did not have a clean green screen. Remove EVERY background object, wall, room detail, and shadow. Fill 100% of the area behind the person with solid, evenly lit chroma-key green (#00FF00).',
    'FINAL ATTEMPT EMPHASIS: Studio chroma-key green backdrop (#00FF00) ONLY behind the person. Zero furniture, zero gradient, zero green clothing.',
];

const TRANSPARENT_BACKGROUND_BLOCK = [
    'BACKGROUND OVERRIDE (CRITICAL — NATIVE TRANSPARENT CUTOUT ENABLED):',
    'Render ONLY the person (and any held device/props) cleanly isolated on a 100% transparent background (alpha = 0).',
    'Zero background scenery, zero room, zero walls, zero furniture, zero backdrop, zero floor, and zero cast shadows behind the subject.',
    'Use clean natural studio lighting on the subject with crisp, natural hair and clothing edges (no artificial outline or halo).',
    'CRITICAL: Do NOT dress the subject in bright green, neon green, lime, or teal clothing or accessories (downstream video compositing uses a chroma-key pass).',
].join('\n');

const TRANSPARENT_RETRY_HINTS = [
    '',
    'RETRY EMPHASIS: The previous image did not have a fully transparent background. Remove EVERY background pixel behind the person so the background is 100% transparent alpha = 0.',
    'FINAL ATTEMPT EMPHASIS: Isolate ONLY the person on a completely transparent alpha = 0 canvas. Zero room, zero solid backdrop, zero shadows.',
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
 * Wrap the user's streamer description in scene-respecting framing, device,
 * expression, and anti-UI rules for image generation (Nano Banana 3).
 *
 * The user's own prompt is placed FIRST at top priority so outdoor locations
 * (e.g. "在广场上手持手机"), custom clothing, and custom props are strictly
 * followed instead of being drowned out by indoor gaming-desk boilerplate.
 */
export const buildAvatarPrompt = ({
    userPrompt,
    gamingDevice = 'PC',
    removeBackground = false,
    transparentNative = false,
    hasReference = false,
    retryAttempt = 0,
}) => {
    const cleanPrompt = String(userPrompt || '').trim();
    const effectiveDevice = resolveEffectiveDevice(gamingDevice, cleanPrompt);
    const device = DEVICE_AVATAR_RULES[effectiveDevice] || DEVICE_AVATAR_RULES['Scene-driven'];
    const useNativeTransparent = Boolean(removeBackground && transparentNative);
    const expressionRule = userRequestedBigSmile(cleanPrompt)
        ? 'Expression: Match the expression described by the user naturally.'
        : 'Expression: Natural, attentive, calm and emotionally neutral (relaxed mouth — not an exaggerated wide commercial grin), so the person can naturally express concern, urgency, or warmth when animated.';

    const parts = [
        'PRIMARY SCENE, SETTING & SUBJECT (HIGHEST PRIORITY — FOLLOW EXACTLY):',
        cleanPrompt,
        '',
        hasReference ? [
            'REFERENCE IDENTITY:',
            '- Keep the exact face, facial features, hair, and skin tone of the person in the reference image.',
            removeBackground
                ? (useNativeTransparent
                    ? '- Keep the person and pose from the primary prompt above cleanly isolated on a 100% transparent background.'
                    : '- Keep the person and pose from the primary prompt above on a flat chroma-key green background.')
                : '- Strictly place this person into the exact location, background environment, lighting, and pose requested in the PRIMARY SCENE above (replace the reference image\'s original background whenever the primary prompt specifies a setting).',
        ].join('\n') : [
            'PHOTOGRAPHIC STYLE:',
            removeBackground
                ? '- Photorealistic live-action portrait with clean, even, natural lighting on the subject and crisp hair/clothing edges.'
                : '- Photorealistic candid live-action portrait with natural lighting that authentically matches the exact location and setting described above (e.g. outdoor daylight for a plaza/street, natural indoor light for a room).',
        ].join('\n'),
        '',
        'COMPOSITION & GUARDRAILS:',
        `- Framing: ${device.framing}`,
        `- Posture & prop rule: ${device.action}`,
        `- Gaze: ${device.gaze}`,
        `- ${expressionRule}`,
    ];

    if (removeBackground) {
        const bgBlock = useNativeTransparent ? TRANSPARENT_BACKGROUND_BLOCK : GREEN_SCREEN_BLOCK;
        const retryHints = useNativeTransparent ? TRANSPARENT_RETRY_HINTS : GREEN_SCREEN_RETRY_HINTS;
        parts.push('', bgBlock);
        const hint = retryHints[Math.min(retryAttempt, retryHints.length - 1)];
        if (hint) parts.push(hint);
    }

    const negs = [
        'any text, captions, subtitles, watermarks, logos, URLs, links, download buttons, ad banners, popup cards, UI overlays, HUD elements',
        device.negatives,
        removeBackground ? 'room background, outdoor background, furniture, wall, window, gradient background, green clothing, green hair' : '',
    ].filter(Boolean).join(', ');

    parts.push('', `STRICTLY FORBIDDEN (DO NOT RENDER): ${negs}.`);
    return parts.join('\n');
};

/**
 * Generate a same-person concerned/serious start frame from the user-approved
 * avatar (Nano Banana 3 reference edit) when a batch targets tragic, crisis, or
 * suspenseful footage so frame 0 never starts with a cheerful grin.
 */
export const buildMoodStartFramePrompt = ({
    userPrompt = '',
    gamingDevice = 'PC',
    removeBackground = false,
    transparentNative = false,
    retryAttempt = 0,
} = {}) => {
    const cleanPrompt = String(userPrompt || '').trim();
    const effectiveDevice = resolveEffectiveDevice(gamingDevice, cleanPrompt);
    const device = DEVICE_AVATAR_RULES[effectiveDevice] || DEVICE_AVATAR_RULES['Scene-driven'];
    const useNativeTransparent = Boolean(removeBackground && transparentNative);

    const parts = [
        'EXPRESSION-ONLY REFINEMENT OF THE REFERENCE IMAGE (HIGHEST PRIORITY):',
        useNativeTransparent
            ? 'Keep the EXACT same person, face, hairstyle, clothing, body posture, hand/prop placement, camera framing, lighting, and 100% transparent background shown in the reference image.'
            : 'Keep the EXACT same person, face, hairstyle, clothing, body posture, hand/prop placement, camera framing, lighting, and background environment shown in the reference image.',
        'Change ONLY the person\'s facial expression to a genuinely concerned, empathetic, serious look:',
        '- Slightly furrowed brows, worried attentive eyes looking naturally toward the camera or phone, tense serious mouth (lips gently closed or softly parted — ZERO smiling, ZERO grinning, ZERO cheerful look).',
        cleanPrompt ? `Scene context to preserve identically: ${cleanPrompt}` : '',
        `- Posture & prop rule: ${device.action}`,
    ];

    if (removeBackground) {
        const bgBlock = useNativeTransparent ? TRANSPARENT_BACKGROUND_BLOCK : GREEN_SCREEN_BLOCK;
        const retryHints = useNativeTransparent ? TRANSPARENT_RETRY_HINTS : GREEN_SCREEN_RETRY_HINTS;
        parts.push('', bgBlock);
        const hint = retryHints[Math.min(retryAttempt, retryHints.length - 1)];
        if (hint) parts.push(hint);
    }

    const negs = [
        'smiling, grinning, laughing, cheerful expression',
        'changing clothing, changing background, changing camera angle, changing person identity',
        'any text, captions, subtitles, watermarks, logos, URLs, download buttons, popup cards, UI overlays',
        device.negatives,
        removeBackground ? 'room background, outdoor background, furniture, gradient background, green clothing' : '',
    ].filter(Boolean).join(', ');

    parts.push('', `STRICTLY FORBIDDEN (DO NOT RENDER): ${negs}.`);
    return parts.filter((line) => line !== undefined).join('\n');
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
    const effectiveDevice = resolveEffectiveDevice(spec.gamingDevice, spec.avatarPrompt);
    const deviceHint = DEVICE_SCRIPT_HINTS[effectiveDevice] || DEVICE_SCRIPT_HINTS['Scene-driven'];
    const angle = VARIANT_ANGLES[angleIdx % VARIANT_ANGLES.length];

    const shotLines = shotPlan.map((slot) => (
        `  - Shot ${slot.id} (${slot.startTime}–${slot.endTime}, EXACT duration=${slot.duration}s): `
        + `MUST be ${slot.budget.minWords}–${slot.budget.maxWords} English words (ideal ${slot.budget.targetWords} words, ≤${slot.budget.maxSyllables} syllables; `
        + `if CJK, ${slot.budget.minCjkChars}–${slot.budget.maxCjkChars} characters).`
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
        `Platform / device: ${effectiveDevice}. ${deviceHint}`,
        spec.avatarPrompt ? `On-camera streamer setting: ${spec.avatarPrompt} (keep physical actions consistent with this setting).` : '',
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
        `STRICT TWO-SIDED SPEECH BUDGET (pacing: ${pacing}):`,
        '- Stay strictly INSIDE the min–max word range for every shot:',
        '  * Too LONG (> max words/syllables) causes mid-word cutoffs when the clip ends.',
        '  * Too SHORT (< min words) leaves multi-second dead air where the video model stalls or repeats phrases.',
        '- Prefer short, punchy, natural spoken phrases that flow continuously from start to finish.',
        '- Keep ONE coherent emotional mood per shot (e.g. for a serious/crisis shot, do NOT ask to shift into a warm smile inside the same shot; put any warm/encouraging shift in the next shot).',
        '- Never put stage directions inside `dialogue`; put vocal delivery in `vocalTone` and physical expressions in `facialExpression`.',
        '',
        'STRICT ANTI-HALLUCINATION VISUAL RULES (for the `prompt` field):',
        '1. Describe ONLY the human presenter\'s facial expressions, posture, and subtle natural gestures inside their real-world setting from the start frame.',
        '2. NEVER mention game graphics, game UI, popups, download buttons, ad cards, links, URLs, or text overlays.',
        '3. NEVER describe turning, lifting, tilting, or showing a phone screen toward the camera.',
        '4. NEVER describe pointing down/below at a download button, link, or banner (even during the CTA — use warm direct eye contact and a gentle nod instead).',
        '5. NEVER describe camera movement (zoom, pan, tilt, cuts) or background music/singing/dancing.',
        '6. Keep setting and device posture consistent across every shot (do not suddenly drop or summon a phone or change locations between shots).',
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
 * Compact prompt to adjust ONLY the shots that are either too long (risk of
 * cutoff) or too short (risk of dead-air pauses and phrase repetition).
 */
export const buildTightenDialoguePrompt = (segments, violations, pacing = 'Normal') => {
    const items = violations.map((v) => {
        const seg = segments[v.idx];
        const isLast = v.idx === segments.length - 1;
        const actionLabel = v.direction === 'too_short'
            ? 'EXPAND slightly (too short — leaves awkward dead air / triggers speech repetition)'
            : 'SHORTEN (too long — will be cut off mid-word)';
        const minW = v.minWords ?? Math.max(4, Math.round((v.maxWords || 10) * 0.74));
        const minCjk = v.minCjkChars ?? Math.max(6, Math.round((v.maxCjkChars || 12) * 0.72));
        return [
            `Shot ${seg.id} (${seg.duration}s, sceneMood=${seg.sceneMood || 'auto'}${isLast ? ', FINAL SHOT — keep the CTA intact' : ''}):`,
            `  Action: ${actionLabel}`,
            `  Current (${v.words} words, ${v.syllables} syllables${v.cjkChars ? `, ${v.cjkChars} CJK chars` : ''}): "${seg.dialogue}"`,
            `  REQUIRED RANGE: ${minW}–${v.maxWords} words (ideal ~${v.targetWords} words) AND ≤${v.maxSyllables} syllables${v.cjkChars ? `; ${minCjk}–${v.maxCjkChars} CJK chars` : ''}.`,
        ].join('\n');
    }).join('\n\n');

    return [
        `Adjust the following spoken dialogue line(s) so each one lands strictly inside its target word & syllable range for its clip duration (pacing: ${pacing}).`,
        'Rules:',
        '- Too long gets cut off; too short leaves silent stalls and repeated phrases — hit the exact target range.',
        '- Keep the EXACT emotional mood and key meaning (and keep the CTA verbatim if marked FINAL SHOT).',
        '- Use crisp, natural everyday phrasing with zero repeated words or filler.',
        '- Do NOT include any URLs, brackets, or stage directions in the dialogue.',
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
    avatarPrompt = '',
    toneMode = 'auto',
    removeBackground = false,
    softened = false,
    isExtension = false,
    qcFeedback = [],
}) => {
    const duration = Number(segment.duration) || 8;
    const effectiveDevice = resolveEffectiveDevice(gamingDevice, avatarPrompt);
    const action = sanitizeActionPrompt(segment.prompt, effectiveDevice);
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
    if (effectiveDevice === 'Mobile (Vertical)') {
        deviceConstraint = 'PHONE RULE: Preserve the exact setting and phone posture from the start frame. Holds smartphone vertically facing ONLY themselves. ONLY the plain back of the phone is visible to the camera. NEVER flip, tilt, raise, or show the phone screen toward the camera. Maintain consistent hand/phone posture for the entire clip.';
    } else if (effectiveDevice === 'Mobile (Horizontal)') {
        deviceConstraint = 'PHONE RULE: Preserve the exact setting and phone posture from the start frame. Holds smartphone horizontally with both hands facing ONLY themselves. ONLY the plain back of the phone is visible to the camera. NEVER flip, tilt, raise, or show the phone screen toward the camera. Maintain consistent hand/phone posture for the entire clip.';
    } else if (effectiveDevice === 'PC') {
        deviceConstraint = 'DEVICE RULE: Preserve the exact setting and posture from the start frame (seated at desk with keyboard and mouse if present in start frame). Keep posture steady throughout the clip.';
    } else if (effectiveDevice === 'Console') {
        deviceConstraint = 'DEVICE RULE: Preserve the exact setting from the start frame. Holds a standard game controller with both hands. Keep controller posture steady throughout the clip.';
    } else if (effectiveDevice === 'Hands-free (No device)') {
        deviceConstraint = 'DEVICE RULE: Preserve the exact setting from the start frame. Completely hands-free with no phone, controller, or keyboard in hand. Looks directly into the camera lens.';
    } else {
        deviceConstraint = 'SCENE & PROP RULE: Strictly preserve the exact background environment, lighting, clothing, and prop posture shown in the start frame. If holding a phone, ONLY the plain back of the phone may ever be visible — NEVER turn or show the phone screen toward the lens.';
    }

    const emotionBlock = serious
        ? [
            `Emotion and vocal delivery: ${vocalTone}.`,
            `Facial expression: ${facialExpression}.`,
            'Keep the expression genuinely serious and concerned throughout this clip — do not smile, grin, laugh, or use a cheerful upbeat voice.',
        ].join('\n')
        : [
            `Emotion and vocal delivery: ${vocalTone}.`,
            `Facial expression: ${facialExpression}.`,
        ].join('\n');

    // Strip any accidental leading brackets before optionally prefixing an explicit
    // delivery tag for serious scenes so Omni's audio synthesis matches the mood.
    const cleanDialogue = dialogue.replace(/^\s*\[[^\]]*\]\s*/, '').trim();
    const taggedDialogue = serious && cleanDialogue
        ? `[${vocalTone.slice(0, 70)}] ${cleanDialogue}`
        : cleanDialogue;

    const framingNote = softened
        ? 'Maintain the exact setting and a relaxed medium waist-up framing from the start frame with natural lighting.'
        : 'Locked static tripod camera matching the exact framing, background environment, and lighting of the start frame. Single continuous take with no cuts, zoom, pan, or tilt.';

    const feedbackLines = (Array.isArray(qcFeedback) ? qcFeedback : [])
        .map((line) => String(line || '').trim())
        .filter(Boolean);
    const qcCorrectionBlock = feedbackLines.length
        ? [
            '',
            'Quality refinements for this take:',
            ...feedbackLines.map((line) => `- ${line}`),
        ]
        : [];

    const openingLine = isExtension
        ? 'Seamlessly continue directly from the final frame and voice of the input video with zero jump cut. Strictly preserve the exact person, voice timbre, clothing, background environment, lighting, camera framing, and hand/prop posture.'
        : 'Live-action video generated from the start frame. Strictly preserve the exact person, clothing, background environment, and lighting shown in the start frame.';

    const cutoutRequirement = removeBackground
        ? ['6. Chroma-key background lock: Strictly preserve the completely flat, uniform pure chroma-key green (#00FF00) background from the start frame for the entire clip — zero lighting gradients, zero cast shadows, zero room details, and zero background objects.']
        : [];

    return [
        openingLine,
        '',
        'Production requirements:',
        `1. Camera: ${framingNote}`,
        '2. Clean real-world footage only: zero on-screen text, no subtitles, no URLs, no website links, no download buttons, no ad popups, no game cards, no HUD, no banners, no floating graphics, and no watermarks.',
        `3. ${deviceConstraint}`,
        '4. Audio: clean natural spoken human voice only with accurate lip sync. No background music and no sound effects.',
        `5. Continuous one-pass speech delivery (${duration}s clip): begin speaking promptly (~0.3–0.5s) in a steady, continuous, natural cadence with no awkward mid-speech pauses or stalling. Speak the exact scripted line ONCE from start to finish — never repeat any word or phrase and never add improvised words. After finishing the final word, keep the mouth gently closed in silence until the clip ends.`,
        ...cutoutRequirement,
        '',
        emotionBlock,
        ...qcCorrectionBlock,
        '',
        `Subject action: ${action}`,
        '',
        taggedDialogue
            ? `Spoken dialogue (deliver once only, no repetition): Speaker says: "${taggedDialogue}"`
            : 'Spoken dialogue: Speaker is silent with mouth closed.',
    ].join('\n');
};
