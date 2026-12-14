
import { GameInfo, AvatarConfig, DialoguePacking } from "../types";

// --- SHARED CONSTANTS ---
const BASE_PERSONA = `
You are an authentic, top-tier gaming livestreamer (Streamer).
You speak naturally, react genuinely to what is unfolding on screen, and know how to retain viewers.
You are NOT a generic AI assistant. Match your emotional energy directly to the gameplay footage:
- Dramatic, sad, freezing, abandoned, or crisis story footage → genuinely empathetic, worried, urgent, NEVER smiling or bubbly.
- Cozy, relaxing, or satisfying gameplay → warm, friendly, conversational.
- Fast action, combat, or big rewards → enthusiastic and high-energy.

CRITICAL PRONOUN RULE: Always use gender-neutral pronouns ('they' or 'them') when referring to the streamer in all descriptions and prompts. Do not use 'he', 'she', 'him', 'his', or 'her'.
`;

const PHONE_HINT_RE = /\b(phone|smartphone|mobile\s*phone|cell\s*phone|iphone|android\s*phone)\b|手机|手持手机|拿着手机|拿着电话/i;
const OUTDOOR_OR_NON_DESK_RE = /\b(plaza|square|park|street|sidewalk|outdoor|outside|mall|cafe|coffee\s*shop|beach|garden|balcony|courtyard|rooftop|station|subway|bus|car|couch|sofa|bed|living\s*room|kitchen|standing)\b|广场|街头|大街|户外|室外|公园|商场|咖啡馆|咖啡厅|海边|阳台|站着|沙发|床上|客厅/i;

const resolveClientEffectiveDevice = (gamingDevice?: string, text?: string): string => {
    const dev = String(gamingDevice || '').trim();
    const desc = String(text || '');
    if (PHONE_HINT_RE.test(desc)) {
        if (dev === 'Mobile (Horizontal)' || /\b(horizontal|landscape|two\s*hands|both\s*hands)\b|横屏|横着/i.test(desc)) {
            return 'Mobile (Horizontal)';
        }
        return 'Mobile (Vertical)';
    }
    if (dev === 'PC' && OUTDOOR_OR_NON_DESK_RE.test(desc)) {
        return 'Hands-free (No device)';
    }
    return dev;
};

const getStreamerRules = (dialoguePacking: DialoguePacking) => {
    let wordCountText = '';
    if (dialoguePacking === 'Slow') {
        wordCountText = `
   - **4s Segment**: MUST BE strictly between 6 and 9 words.
   - **6s Segment**: MUST BE strictly between 10 and 14 words.
   - **8s Segment**: MUST BE strictly between 14 and 18 words.
   - **9s–10s Segment**: MUST BE strictly between 16 and 23 words.`;
    } else if (dialoguePacking === 'Fast') {
        wordCountText = `
   - **4s Segment**: MUST BE strictly between 8 and 11 words.
   - **6s Segment**: MUST BE strictly between 13 and 17 words.
   - **8s Segment**: MUST BE strictly between 18 and 23 words.
   - **9s–10s Segment**: MUST BE strictly between 21 and 29 words.`;
    } else {
        wordCountText = `
   - **4s Segment**: MUST BE strictly between 7 and 10 words.
   - **6s Segment**: MUST BE strictly between 11 and 15 words.
   - **8s Segment**: MUST BE strictly between 16 and 21 words.
   - **9s–10s Segment**: MUST BE strictly between 18 and 26 words.`;
    }

    return `
CRITICAL DURATION & PACING RULES:
1. **TOTAL DURATION**: The sum of all segment durations MUST closely match the length of the uploaded video.
2. **ROUNDING**: If the total video duration has milliseconds (e.g., 29.3s or 29.8s), ROUND UP the total target script duration to the nearest second (e.g., 30s) to ensure full coverage.
3. **SEGMENTATION**: Break the script into balanced shots between **4 and 10 seconds** (typically 7–10s each so dialogue flows smoothly without mid-sentence cuts or silent stalls).
4. **STRICT WORD COUNT LIMITS**: The generated dialogue for each segment must strictly adhere to the following word count rules based on its duration (pacing is set to '${dialoguePacking}'):
${wordCountText}
   - Count the words in your generated 'dialogue' for each segment and ensure they fall strictly inside these ranges so the streamer finishes speaking cleanly with ~0.5–1.0s to spare (NEVER cut off mid-sentence, NEVER finish so early that they pause or repeat phrases).
   - Prefer short, punchy words over long multi-syllable words.
   - EXCLUDE TONALITY DESCRIPTORS: Any vocal effects or tone descriptions written in brackets or parentheses (e.g., "[Worried and urgent]", "[Warm and relieved]") MUST NOT be counted towards the word count. Only count the actual spoken words.
5. **TIMESTAMPS**: You must calculate the cumulative timestamp for each segment (e.g., "00:00", "00:08").

VISUAL DESCRIPTION RULES (CRITICAL FOR VIDEO GENERATION):
1. **STREAMER ACTION**: Must be EXTREMELY DETAILED (Micro-Expression Level) and MUST match the emotional mood of the footage.
   - Describe specific facial features: "Furrowed brows, concerned eyes, tense expression" for sad/crisis scenes; "Eyes wide open, jaw dropped" for shock; "Warm relaxed smile" for cozy/reward moments.
   - Describe body language: "Leans forward slightly," "Shakes head gently in disbelief," "Nods encouragingly."

2. **PURE HUMAN ACTION (NO GAME ELEMENTS OR UI)**:
   - The [Streamer Action] description must be 100% about the human.
   - **NEVER** mention what is on the screen (e.g. DO NOT say "Reacts to explosion", "Looking at the dragon").
   - **NEVER** mention download buttons, links, URLs, ad banners, popup cards, or on-screen text.

DIALOGUE & AUDIO RULES:
1. **VOCAL EFFECTS**: Prefix serious/dramatic scenes or custom voice styles with an explicit tone tag in brackets (e.g., "[Worried, empathetic, serious]", "[Urgent, tense]", "[ASMR whisper]") so the video model matches the vocal delivery to the scene.
2. **NO URLS**: Never speak, spell out, or mention any URL or web address.

FORMATTING RULES:
1. Refer to the character as 'Streamer'. Use gender-neutral pronouns ('they'/'them') when referring to the streamer. Do not use 'he' or 'she'.

NEGATIVE CONSTRAINTS (DO NOT INCLUDE):
1. DO NOT describe the streamer turning, lifting, tilting, or showing a phone/screen towards the camera/viewers.
2. DO NOT describe the streamer pointing down or below at a download button, link, or banner (even during the CTA — use direct eye contact and a warm nod instead).
3. DO NOT mention music, singing, or dancing.
4. DO NOT describe actions associated with music (e.g. "nodding head to beat").
5. DO NOT describe any camera movements, zoom, panning, tilting, tracking, or scene transitions. The camera perspective must remain completely static (locked tripod shot).
`;
};

// --- SCRIPT GENERATION ---
export const constructGeneratorPrompt = (info: GameInfo): string => {
    let deviceInstruction = '';
    if (info.gamingDevice === 'Mobile (Vertical)') {
        deviceInstruction = `EVERY 'prompt' MUST START WITH: "Streamer holds phone VERTICALLY (Portrait) with both hands." followed by the action. Thumbs tapping/swiping.`;
    } else if (info.gamingDevice === 'Mobile (Horizontal)') {
        deviceInstruction = `EVERY 'prompt' MUST START WITH: "Streamer holds phone HORIZONTALLY (Landscape) with both hands." followed by the action. Thumbs tapping.`;
    } else if (info.gamingDevice === 'PC') {
        deviceInstruction = `Ensure descriptions involve keyboard/mouse interaction on a desk.`;
    } else if (info.gamingDevice === 'Console') {
        deviceInstruction = `Ensure descriptions involve holding a standard Gamepad/Controller.`;
    } else if (info.gamingDevice === 'Hands-free (No device)') {
        deviceInstruction = `Ensure descriptions do NOT involve any interactions with devices (no phones, no controllers, no keyboards). Streamer is completely hands-free.`;
    }

    const groundingInstruction = info.searchGrounding && info.url
        ? `3. **GOOGLE SEARCH GROUNDING ACTIVE**: You have Google Search grounding enabled for the official Game URL: "${info.url}". Use the Google Search tool to look up details, features, launch dates, unique mechanics, platforms, pricing, or target audience for "${info.title}". You have the context and liberty to incorporate these researched facts to promote the game and sound like an authentic fan/expert, aligning your promotion naturally with the gameplay visuals.`
        : `3. **NO SEARCH GROUNDING**: Do NOT use Google Search grounding. Restrict the streamer's commentary strictly to what is directly visible in the gameplay footage. Do not make up features or facts about the game that are not visible.`;

    const videoInstruction = info.videoFile
        ? `4. **VIDEO SYNCHRONIZATION**: You have been provided with the gameplay video file. You MUST analyze the video to identify key events, actions, milestones, combat status, victories, or failures occurring at each timestamp. Your commentary [Streamer Dialogue] and physical reactions [Streamer Action] MUST synchronize directly and logically with these specific gameplay visuals in the video.`
        : '';

    const titleInstruction = `5. **GAME TITLE INTRO**: The streamer should naturally mention the Game Title ("${info.title}") in the first shot/segment of the script to introduce the game.`;
    const ctaInstruction = `6. **CALL TO ACTION (CTA) PLACEMENT**: The streamer **MUST** naturally deliver the Call to Action ("${info.cta}") in the final shot/segment of the script as a closing remark.`;
    const userInstructionRule = info.additionalInstructions
        ? `7. **USER INSTRUCTIONS ADHERENCE**: You must strictly follow and incorporate the specific instructions regarding the streamer's tone, messaging, gaming style, persona, or any specific features/actions mentioned in the User Instructions: "${info.additionalInstructions}".`
        : '';

    return `
${BASE_PERSONA}

TASK: Create a synchronized gameplay commentary script.

PROJECT CONTEXT:
- Game: "${info.title}"
- CTA: "${info.cta}"
- User Instructions (Style/Tone/Messaging/Streamer Persona/Additional notes): "${info.additionalInstructions}"
- **Gaming Device (Selected by User)**: "${info.gamingDevice}"

CRITICAL INSTRUCTION:
1. **DEVICE AUTHENTICITY**: The user has explicitly selected **${info.gamingDevice}** as the platform.
   - ${deviceInstruction}
2. If 'User Instructions' imply a specific voice style (ASMR, Screaming, etc), apply it to the [Streamer Dialogue] in brackets.
${groundingInstruction}
${videoInstruction}
${titleInstruction}
${ctaInstruction}
${userInstructionRule}

${getStreamerRules(info.dialoguePacking)}
`;
};

// --- AVATAR GENERATION ---
export const constructAvatarPrompt = (config: AvatarConfig): string => {
    const hasRef = !!config.referenceImage;
    const combinedDesc = `${config.appearance || ''} ${config.setting || ''}`;
    const effectiveDevice = resolveClientEffectiveDevice(config.gamingDevice, combinedDesc);

    let deviceInstruction = '';
    let gazeInstruction = `- Gaze: Streamer is looking slightly DOWN (at the monitor/phone), NOT directly into the lens.`;
    let negativeExtra = '';

    if (effectiveDevice) {
        if (effectiveDevice === 'Mobile (Vertical)') {
            deviceInstruction = `\n- Action: Streamer is holding and playing a mobile phone vertically (portrait mode) facing themselves. CRITICAL: ONLY the plain back of the phone is visible to the camera — the phone screen is turned completely away from the lens and NEVER visible.`;
            negativeExtra = `, visible phone screen, phone screen facing camera, selfie screen, game UI on phone`;
        } else if (effectiveDevice === 'Mobile (Horizontal)') {
            deviceInstruction = `\n- Action: Streamer is holding and playing a mobile phone horizontally (landscape mode) with both hands facing themselves. CRITICAL: ONLY the plain back of the phone is visible to the camera — the phone screen is turned completely away from the lens and NEVER visible.`;
            negativeExtra = `, visible phone screen, phone screen facing camera, selfie screen, game UI on phone`;
        } else if (effectiveDevice === 'PC') {
            deviceInstruction = `\n- Action: Streamer is using a keyboard and mouse on a desk.`;
        } else if (effectiveDevice === 'Console') {
            deviceInstruction = `\n- Action: Streamer is holding and playing with a game controller.`;
        } else if (effectiveDevice === 'Hands-free (No device)') {
            deviceInstruction = `\n- Action: Streamer is completely hands-free. Arms are visible but NOT holding or interacting with any devices. There should be NO device, monitor, or hardware in between them and the camera.`;
            gazeInstruction = `- Gaze: Streamer is looking DIRECTLY into the camera lens.`;
            negativeExtra = `, keyboard, mouse, computer, PC, laptop, monitor, monitors, desktop setup, gaming PC, controller, gamepad, phone, mobile device, equipment blocking view`;
        }
    }

    const wantsBigSmile = /\b(big smile|grinning|laughing|beaming|huge smile|ecstatic|laugh)\b|大笑|灿烂微笑|哈哈/i.test(config.appearance || '');
    const expressionInstruction = wantsBigSmile
        ? `- Expression: Match the expression described in Appearance naturally.`
        : `- Expression: Natural, attentive, emotionally neutral and engaged (relaxed closed mouth — NOT an exaggerated wide grin), so the streamer can animate authentically into either serious/empathetic or upbeat scenes.`;

    // Nano Banana 3 supports native RGBA transparent PNGs (`background: "TRANSPARENT"`),
    // which are flattened onto exact #00FF00 right before video generation. Legacy
    // image models still generate directly on flat chroma-key green (#00FF00).
    const useNativeTransparent = Boolean(config.removeBackground)
        && /nano-banana-3/i.test(config.model || 'gemini-nano-banana-3');
    const backgroundBlock = config.removeBackground
        ? (useNativeTransparent
            ? `- Setting: NONE. Render ONLY the person cleanly isolated on a 100% transparent
  background (alpha = 0). Zero background scenery, room, walls, furniture, floor,
  or cast shadows behind the subject.
- CRITICAL: do NOT dress the subject in bright green, neon green, lime, or teal
  clothing or accessories (downstream video compositing uses a chroma-key pass).`
            : `- Setting: NONE. The entire background must be one perfectly flat, uniform pure
  chroma-key green (#00FF00). No gradient, no vignette, no lighting falloff, no
  shadows cast onto the background, no props, no floor or wall lines.
- CRITICAL: do NOT use any green, teal or lime colour on the subject — not on skin,
  hair, clothing, headphones or accessories. Green on the subject will be cut away.`)
        : `- Setting: ${config.setting} (Background must be out of focus/depth of field).`;

    const wantsMobile = /\b(phone|smartphone|mobile\s*phone|iphone)\b|手机/i.test(`${config.appearance || ''} ${config.setting || ''}`);
    const isMobileOrWide = wantsMobile
        || config.gamingDevice === 'Mobile (Vertical)'
        || config.gamingDevice === 'Mobile (Horizontal)'
        || config.gamingDevice === 'Console';
    const framingInstruction = isMobileOrWide
        ? '- Framing: Medium waist-up shot so the person, their hands/device, and the full background setting are clearly visible.'
        : '- Framing: Medium chest-up shot clearly showing the person and their requested setting.';

    return `
PRIMARY SUBJECT & SETTING (FOLLOW STRICTLY):
- Appearance: ${config.appearance}
${backgroundBlock}${deviceInstruction}

${hasRef ? `
REFERENCE IDENTITY:
1. **CHARACTER**: Preserve the facial features, hair, and skin tone of the provided reference image.
2. **SCENE & OVERRIDES**: Place this character into the exact Setting, Appearance, and pose described above (replace the reference image's original background whenever Setting specifies a location).
` : `
PHOTOGRAPHIC STYLE:
- Photorealistic, crisp focus, natural lighting that authentically matches the exact Setting described above.
`}

TECHNICAL SPECS (CAMERA):
- Perspective: Natural direct frontal eye-level or slight-overhead shot.
${framingInstruction}
${gazeInstruction}
${expressionInstruction}

NEGATIVE PROMPT (DO NOT INCLUDE):
- Text, overlays, UI, HUDs, URLs, website links, download buttons, ad banners, popup cards, watermarks, microphones covering the face, headphones covering the eyes${negativeExtra}${config.removeBackground ? ', any background scenery, room, furniture, window, gradient background, green clothing, green hair' : ''}.
`;
};

// --- VEO SCRIPT ANALYSIS ---
export const constructVeoAnalysisPrompt = (script: string): string => {
    return `
You are a video production assistant. Analyze the following streamer script and convert it into a structured list of video segments.

SCRIPT TO ANALYZE:
---
${script}
---

OUTPUT REQUIREMENTS:
Return a valid JSON array (no markdown, no code fences, raw JSON only) where each element represents one segment with these exact fields:
- "id": sequential integer starting at 1
- "startTime": timestamp string "MM:SS" (e.g. "00:00")
- "endTime": timestamp string "MM:SS" for when this segment ends
- "duration": integer between 3 and 10 seconds (choose the value closest to the actual segment length)
- "sceneMood": one of "dramatic_sad", "urgent_crisis", "tense_suspense", "cozy_warm", "exciting_hype", "funny_playful", "relieved_hopeful"
- "vocalTone": short description of vocal delivery matching the sceneMood
- "facialExpression": short description of facial expression matching the sceneMood
- "prompt": a detailed visual description of the streamer's physical actions and expressions (NO game/screen references — pure human body language and facial expressions)
- "dialogue": the exact spoken words for this segment (empty string "" if silent)

CRITICAL RULES:
1. Every segment duration must be an integer between 3 and 10 seconds.
2. The "prompt" must describe ONLY the streamer's physical appearance (facial expressions, body language, gestures). NEVER mention what is on-screen or in the game.
3. Total durations should sum to match the full script length.
4. Output ONLY the raw JSON array. No explanations, no markdown.

Example output format:
[{"id":1,"startTime":"00:00","endTime":"00:08","duration":8,"sceneMood":"exciting_hype","vocalTone":"genuinely shocked, focused","facialExpression":"eyes wide open, eyebrows raised","prompt":"Streamer leans forward, eyes wide open, jaw slightly dropped in surprise, holding the device steadily.","dialogue":"Oh no way, I did not expect that twist at all!"}]
`;
};

// --- VIDEO GENERATION (FALLBACK CLIENT TEMPLATE — SERVER USES lib/prompts.js) ---
export const constructVeoGenerationPrompt = (
    visualPrompt: string,
    dialogue: string,
    durationSeconds: number,
    gamingDevice?: string
): string => {
    const hasDialogue = dialogue && dialogue.trim().length > 0;
    const effectiveDevice = resolveClientEffectiveDevice(gamingDevice, visualPrompt);

    const audioPrompt = hasDialogue
        ? `Speak the following line ONCE verbatim from start to finish in one smooth continuous pass, with steady natural pacing and accurate lip sync — NEVER stall mid-sentence, NEVER pause for more than 0.4s between clauses, and NEVER repeat any words or phrases; once finished, keep mouth closed with a natural reaction until the clip ends: "${dialogue}"`
        : `Streamer is silent. Mouth closed.`;

    let deviceNegatives = '';
    let deviceStablity = '';
    let gazeVideoInstruction = '3. STREAMER GAZE: Eyes stay focused on the device or naturally alternate toward the camera.';

    if (effectiveDevice === 'Hands-free (No device)') {
        deviceNegatives = ' No controllers. No keyboard. No mouse. No PC. No laptop. No monitor. No monitors. No desktop setup. No gaming PC. No phone. Streamer hands are completely empty and free. No equipment blocking view.';
        deviceStablity = '8. HANDS FREE: STREAMER DOES NOT HOLD OR TOUCH ANY DEVICE. NO DEVICES BETWEEN STREAMER AND CAMERA.';
        gazeVideoInstruction = '3. STREAMER GAZE: Streamer looks DIRECTLY into the camera lens.';
    } else if (effectiveDevice === 'PC') {
        deviceNegatives = ' No controllers, no gamepad, no mobile phones, no handheld devices.';
        deviceStablity = '8. PC GAMEPLAY: Streamer interacts with a keyboard and mouse on a desk. They do not hold any game controllers or phones.';
    } else if (effectiveDevice === 'Console') {
        deviceNegatives = ' No mobile phones, no keyboard, no mouse, no desk blocking the view.';
        deviceStablity = '8. CONSOLE GAMEPLAY: Streamer holds a standard game controller (gamepad) with both hands.';
    } else if (effectiveDevice === 'Mobile (Vertical)') {
        deviceNegatives = ' No game controllers, no keyboards, no mouse, no visible phone screen facing camera.';
        deviceStablity = '8. MOBILE VERTICAL: Streamer holds phone VERTICALLY (Portrait) facing ONLY themselves. ONLY the plain back of the phone is visible to the camera — NEVER turn, tilt, or show the phone screen toward the lens. Maintain steady hand/phone posture.';
    } else if (effectiveDevice === 'Mobile (Horizontal)') {
        deviceNegatives = ' No game controllers, no keyboards, no mouse, no visible phone screen facing camera.';
        deviceStablity = '8. MOBILE HORIZONTAL: Streamer holds phone HORIZONTALLY (Landscape) with both hands facing ONLY themselves. ONLY the plain back of the phone is visible to the camera — NEVER turn, tilt, or show the phone screen toward the lens. Maintain steady hand/phone posture.';
    }

    return `
    IMAGE-TO-VIDEO GENERATION — REAL-WORLD LIVE-ACTION FOOTAGE ONLY.

    STRICT TECHNICAL CONSTRAINTS (MUST FOLLOW):
    1. CAMERA: **TRIPOD SHOT**. LOCKED OFF. ABSOLUTELY NO CAMERA MOVEMENT. NO ZOOM. NO PAN. NO TILT.
    2. SHOT CONTINUITY: Single continuous take. No cuts. Preserve the exact background, lighting, clothing, and framing from the starting image.
    ${gazeVideoInstruction}
    4. ZERO OVERLAYS OR UI: Pure real-world person ONLY. ABSOLUTELY NO on-screen text, NO subtitles, NO URLs, NO website links, NO download buttons, NO ad popups, NO game cards, NO HUD, NO banners, NO floating graphics, NO watermarks.
    5. AUDIO & SPEECH TIMING: ${hasDialogue ? `Clean natural spoken human voice ONLY with accurate lip sync. Deliver the ENTIRE line ONCE in one continuous pass with steady pacing — NEVER freeze or pause mid-sentence, NEVER repeat phrases. Finish cleanly with ~0.5 seconds of quiet visual reaction (mouth closed) before the ${durationSeconds}s clip ends (never cut off mid-word).` : 'Silence.'} NO MUSIC. NO SFX.
    6. DURATION: Exactly ${durationSeconds} seconds.
    7. NEGATIVE PROMPT: No gameplay footage. No video game UI. No HUD. No download buttons, popups, banners, or URL bars. No CGI characters next to streamer. No music. No SFX. No camera movements. No scene cuts. No graphics or animations. No camera zoom, no camera panning, no camera tilting, no dolly shots, no crane shots, no tracking shots, no focus pulls.${deviceNegatives}
    ${deviceStablity}

    SUBJECT:
    Gaming Streamer. ${visualPrompt}

    DIALOGUE:
    ${audioPrompt}

    `;
};
