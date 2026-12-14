import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import fs, { createReadStream } from 'fs';
import { mkdtemp, writeFile, rm } from 'fs/promises';
import { execFile } from 'child_process';
import { promisify } from 'util';
import os from 'os';
import { randomUUID } from 'crypto';
import { createRequire } from 'module';
import { Datastore } from '@google-cloud/datastore';
import { Storage } from '@google-cloud/storage';
import compression from 'compression';
import { GoogleGenAI, Type } from '@google/genai';
import {
    ALLOWED_GAMEPLAY_MIME,
    extFromMime,
    veoBudgetFor,
    validateUploadRequest,
    validateImageUploadRequest,
    parseOwnBucketUri,
    attachmentDisposition,
    IMAGE_UPLOAD_MAX_BYTES,
    scriptTargetSeconds,
    fitSegmentsToTotal,
    planShotDurations,
    buildShotPlan,
    checkDialogueFit,
} from './lib/autopilot.js';
import {
    TONE_MODES,
    SCENE_MOODS,
    isSeriousMood,
    resolveEffectiveDevice,
    buildAvatarPrompt,
    buildMoodStartFramePrompt,
    sanitizeActionPrompt,
    buildAutopilotScriptPrompt,
    buildTightenDialoguePrompt,
    buildClipVideoPrompt,
} from './lib/prompts.js';
import {
    parseFfmpegDuration,
    parseFfmpegAudioOutput,
    evaluateAudioQc,
    buildClipQcPrompt,
    combineQcResults,
    buildQcRetryGuidance,
    buildQcShortenDialoguePrompt,
    selectBestClipCandidate,
    compactClipQcRecord,
} from './lib/qc.js';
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
    applyScript,
    applyClip,
    applyCompose,
    failVariant,
    finalise,
    cancelJob,
    canUseVeo,
    summarise,
    actionKey,
    activeLeaseKeys,
    acquireLease,
    renewLease,
    releaseLease,
    failAction,
    reserveVeo,
    gameplaysOf,
    gameplayForVariant,
    briefForVariant,
} from './lib/autopilot-job.js';
import {
    composeVideo,
    probeMedia,
    probeClipStreams,
    concatClipsSafely,
    sliceVideoTail,
    measureClipGreenScreen,
    measureGreenScreenImage,
    hasPngAlpha,
    measureTransparentImage,
    flattenTransparentToGreenScreen,
    prepareCutoutStartFrame,
    computeLayout,
} from './lib/compose.js';
import { buildSubtitleAss } from './lib/subtitles.js';
import { validateDownloadVideoUri, extractVeoVideoPayload } from './lib/security.js';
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
} from './lib/studio.js';

const require = createRequire(import.meta.url);
const multer = require('multer');
const execFileAsync = promisify(execFile);

// --- CONFIGURATION ---
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = process.env.PORT || 8080;

// Default to PRODUCTION unless explicitly 'development'
// This ensures Cloud Run behaves like production even if NODE_ENV is missing
const IS_PRODUCTION = process.env.NODE_ENV !== 'development';

console.log(`[Init] Starting server. Production Mode: ${IS_PRODUCTION}`);

// --- DATABASE SETUP ---
let dbInstance = null;
const mockDbStore = { logs: [] };

const getDb = () => {
    if (dbInstance) return dbInstance;
    try {
        const projectId = process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT;
        const databaseId = process.env.DATASTORE_DATABASE || 'gamerhead';
        const opts = { databaseId };
        if (projectId) opts.projectId = projectId;
        console.log(`🔌 [DB] Initializing Datastore — project: ${projectId || 'auto'}, database: ${databaseId}`);
        dbInstance = new Datastore(opts);
        return dbInstance;
    } catch (error) {
        console.warn("⚠️ [DB] Connection failed (using mock):", error.message);
        return null;
    }
};

// --- EXPRESS APP SETUP ---
const app = express();

// 1. TOP LEVEL REQUEST LOGGER
app.use((req, res, next) => {
    console.log(`[REQ] ${req.method} ${req.url}`);
    next();
});

app.set('trust proxy', true);
app.use(compression());
app.use(express.json({ limit: '50mb' }));

// --- AUTHENTICATION & USER IDENTITY MIDDLEWARE ---
const basicAuthUsersStr = process.env.BASIC_AUTH_USERS;

if (basicAuthUsersStr) {
    // Parse "user1:pass1,user2:pass2" into an array of objects
    const validUsers = basicAuthUsersStr.split(',').map(pair => {
        const [u, p] = pair.split(':');
        return { user: u, pass: p };
    }).filter(u => u.user && u.pass);

    console.log(`🔒 [Auth] Basic Authentication enabled for ${validUsers.length} user(s).`);
    
    app.use((req, res, next) => {
        // Skip auth for health checks
        if (req.path === '/healthz' || req.path === '/api/health') {
            return next();
        }
        
        const b64auth = (req.headers.authorization || '').split(' ')[1] || '';
        const [login, password] = Buffer.from(b64auth, 'base64').toString().split(':');

        if (login && password) {
            const isValid = validUsers.some(u => u.user === login && u.pass === password);
            if (isValid) {
                // Set the user identity for logging
                req.userEmail = login;
                return next();
            }
        }

        res.set('WWW-Authenticate', 'Basic realm="GamerHeads Login"');
        res.status(401).send('Authentication required.');
    });
} else {
    const IAP_JWT_AUDIENCE = (process.env.IAP_JWT_AUDIENCE || '').trim();
    if (IAP_JWT_AUDIENCE) {
        console.log(`🔒 [Auth] IAP JWT cryptographic verification enabled.`);
        let iapAuthClient = null;
        let iapKeysCache = { keys: null, expiresAt: 0 };
        const verifyIapAssertion = async (assertion) => {
            if (!iapAuthClient) {
                const { OAuth2Client } = await import('google-auth-library');
                iapAuthClient = new OAuth2Client();
            }
            if (!iapKeysCache.keys || Date.now() >= iapKeysCache.expiresAt) {
                const res = await iapAuthClient.getIapPublicKeys();
                iapKeysCache = { keys: res.pubkeys, expiresAt: Date.now() + 60 * 60 * 1000 };
            }
            const ticket = await iapAuthClient.verifySignedJwtWithCertsAsync(
                assertion,
                iapKeysCache.keys,
                IAP_JWT_AUDIENCE,
                ['https://cloud.google.com/iap']
            );
            return ticket.getPayload();
        };

        app.use(async (req, res, next) => {
            if (req.path === '/healthz' || req.path === '/api/health') return next();
            const assertion = req.headers['x-goog-iap-jwt-assertion'];
            if (typeof assertion === 'string' && assertion) {
                try {
                    const payload = await verifyIapAssertion(assertion);
                    if (payload?.email) req.userEmail = payload.email;
                    return next();
                } catch (err) {
                    console.warn('[Auth] Invalid IAP JWT assertion:', err.message);
                    return res.status(401).json({ error: 'Invalid IAP authentication assertion.' });
                }
            }
            return res.status(401).json({ error: 'Missing IAP authentication assertion.' });
        });
    } else {
        console.log(`🔓 [Auth] No Basic Auth configured. Relying on IAP or public access (set IAP_JWT_AUDIENCE to enforce cryptographic IAP JWT verification).`);

        // IAP Identity Extraction Middleware
        app.use((req, res, next) => {
            const iapEmail = req.headers['x-goog-authenticated-user-email'];
            if (iapEmail) {
                req.userEmail = iapEmail.replace('accounts.google.com:', '');
            }
            next();
        });
    }
}

// --- GOOGLE SIGN-IN CONFIG ---
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const AUTHORIZED_USERS = (process.env.AUTHORIZED_USERS || '')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const AUTHORIZED_DOMAIN = (process.env.AUTHORIZED_DOMAIN || '').trim().toLowerCase();

// --- ADMIN AUTHORIZATION ---
// Explicit admin allowlist. If unset, fall back to AUTHORIZED_USERS (every
// whitelisted user is an admin — the historical behaviour). If neither is set
// the app is open to any authenticated identity, so admin access is DENIED
// rather than left wide open.
const ADMIN_USERS = (process.env.ADMIN_USERS || '')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

const adminAllowlist = ADMIN_USERS.length ? ADMIN_USERS : AUTHORIZED_USERS;

const isAdminEmail = (email) => {
    if (!email) return false;
    if (!adminAllowlist.length) return false;
    return adminAllowlist.includes(String(email).trim().toLowerCase());
};

if (ADMIN_USERS.length) {
    console.log(`👑 [Auth] Admins: ${ADMIN_USERS.join(', ')}`);
} else if (AUTHORIZED_USERS.length) {
    console.log(`👑 [Auth] ADMIN_USERS unset — falling back to AUTHORIZED_USERS for admin access.`);
} else {
    console.warn(`⚠️  [Auth] Neither ADMIN_USERS nor AUTHORIZED_USERS is set — /api/admin/* is disabled.`);
}

// Gate for /api/admin/* — must run after identity has been resolved.
const adminOnly = (req, res, next) => {
    if (isAdminEmail(req.userEmail)) return next();
    console.warn(`[Auth] Admin access denied for ${req.userEmail || 'anonymous'} → ${req.originalUrl}`);
    return res.status(403).json({
        error: adminAllowlist.length
            ? 'Admin access required.'
            : 'Admin access is disabled. Set ADMIN_USERS to enable the dashboard.'
    });
};

if (GOOGLE_CLIENT_ID) {
    console.log(`🔐 [Auth] Google Sign-In enabled. Client ID: ${GOOGLE_CLIENT_ID.slice(0, 12)}...`);
    if (AUTHORIZED_USERS.length) console.log(`   Authorized users: ${AUTHORIZED_USERS.join(', ')}`);
    else if (AUTHORIZED_DOMAIN) console.log(`   Authorized domain: ${AUTHORIZED_DOMAIN}`);
    else console.log(`   Any Google account can access.`);
}

// Verify Google ID token using google-auth-library (transitive dep via @google-cloud/datastore)
const verifyGoogleToken = async (idToken) => {
    const { OAuth2Client } = await import('google-auth-library');
    const client = new OAuth2Client(GOOGLE_CLIENT_ID);
    const ticket = await client.verifyIdToken({ idToken, audience: GOOGLE_CLIENT_ID });
    return ticket.getPayload(); // { email, name, picture, ... }
};

// --- ROUTES ---

// Health Check (Root) - Useful for load balancers
app.get('/healthz', (req, res) => {
    res.status(200).send('OK');
});

// Health Check (API) - Used by Dashboard
app.get('/api/health', (req, res) => {
    const db = getDb();
    res.json({
        status: 'ok',
        route: '/api/health',
        database: db ? 'connected' : 'mock',
        env: IS_PRODUCTION ? 'production' : 'development',
        timestamp: Date.now()
    });
});

// Public config endpoint — returns non-secret settings needed by the frontend
app.get('/api/config', (req, res) => {
    // Model ids and quality-gate defaults are non-secret and keep Studio
    // aligned with the server's Autopilot pipeline settings.
    res.json({
        googleClientId: GOOGLE_CLIENT_ID || null,
        scriptModel: GEMINI_SCRIPT_MODEL,
        avatarModel: AVATAR_IMAGE_MODEL,
        videoModel: VIDEO_MODEL_DEFAULT,
        maxClipSeconds: AUTOPILOT_MAX_CLIP_SECONDS,
        qcEnabled: AUTOPILOT_QC_ENABLED,
        qcMaxRetries: AUTOPILOT_QC_MAX_RETRIES,
        seamlessContinuityDefault: AUTOPILOT_CONTINUITY_ENABLED,
        moodStartFrameDefault: AUTOPILOT_MOOD_STARTFRAME_ENABLED,
    });
});

// Token verification endpoint — called by frontend after Google Sign-In
app.post('/api/auth/verify', async (req, res) => {
    if (!GOOGLE_CLIENT_ID) return res.json({ email: null, name: null, picture: null });

    const { idToken } = req.body;
    if (!idToken) return res.status(400).json({ error: 'idToken is required' });

    try {
        const payload = await verifyGoogleToken(idToken);
        const email = (payload.email || '').toLowerCase();

        // Check authorization
        if (AUTHORIZED_USERS.length && !AUTHORIZED_USERS.includes(email)) {
            console.warn(`[Auth] Unauthorized login attempt: ${email}`);
            return res.status(403).json({ error: `Access denied. ${email} is not on the authorized users list.` });
        }
        if (AUTHORIZED_DOMAIN && !email.endsWith(`@${AUTHORIZED_DOMAIN}`)) {
            console.warn(`[Auth] Unauthorized domain login attempt: ${email}`);
            return res.status(403).json({ error: `Access denied. Only @${AUTHORIZED_DOMAIN} accounts are allowed.` });
        }

        console.log(`[Auth] Signed in: ${email}`);
        res.json({ email: payload.email, name: payload.name, picture: payload.picture });
    } catch (err) {
        console.error('[Auth] Token verification failed:', err.message);
        res.status(401).json({ error: 'Invalid or expired token. Please sign in again.' });
    }
});

// Google token verification middleware for all /api/* routes (when enabled)
const googleAuthMiddleware = async (req, res, next) => {
    if (!GOOGLE_CLIENT_ID) return next(); // Auth not configured, skip

    // Skip public endpoints
    const publicPaths = ['/api/health', '/api/config', '/api/auth/verify'];
    if (publicPaths.includes(req.path)) return next();

    const authHeader = req.headers.authorization || '';
    const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;

    if (!idToken) {
        return res.status(401).json({ error: 'Authentication required. Please sign in.' });
    }

    try {
        const payload = await verifyGoogleToken(idToken);
        const email = (payload.email || '').toLowerCase();

        if (AUTHORIZED_USERS.length && !AUTHORIZED_USERS.includes(email)) {
            return res.status(403).json({ error: 'Access denied.' });
        }
        if (AUTHORIZED_DOMAIN && !email.endsWith(`@${AUTHORIZED_DOMAIN}`)) {
            return res.status(403).json({ error: 'Access denied.' });
        }

        req.userEmail = payload.email;
        next();
    } catch (err) {
        console.warn('[Auth] Invalid token on API call:', err.message);
        res.status(401).json({ error: 'Token expired or invalid. Please sign in again.' });
    }
};

// API Router
const apiRouter = express.Router();
apiRouter.use(googleAuthMiddleware);

// Identity of the caller. Falls back to a browser-generated id so that
// deployments without any auth still keep each browser's history separate.
const ownerKeyOf = (req) => {
    if (req.userEmail) return String(req.userEmail).toLowerCase();
    const clientId = req.headers['x-gh-user-id'];
    if (typeof clientId === 'string' && clientId.trim()) return `anon:${clientId.trim()}`;
    return null;
};

// GET /api/me — who am I, and am I an admin?
apiRouter.get('/me', (req, res) => {
    res.json({
        email: req.userEmail || null,
        isAdmin: isAdminEmail(req.userEmail),
        adminEnabled: adminAllowlist.length > 0,
    });
});

// ── PROJECT HISTORY ────────────────────────────────────────────────────────
// Datastore kind 'Project' — one entity per saved project, scoped to its owner.
const PROJECT_KIND = 'Project';

// Datastore indexes every property by default and caps indexed values at 1500
// bytes. `excludeFromIndexes` only accepts explicit leaf paths, so listing the
// top-level object name does NOT cover nested fields — a base64
// `avatarConfig.referenceImage` blew up every save with
// `INVALID_ARGUMENT: The value of property "referenceImage" is longer than 1500 bytes`.
// The working set is therefore stored as one unindexed JSON string, and only
// the small fields the history list actually needs stay indexed.
const PROJECT_PAYLOAD_PROPERTY = 'payload';

// Datastore's hard entity limit is ~1 MiB; stay clear of it.
const MAX_PAYLOAD_BYTES = 900 * 1024;

// A gs:// URI is at most bucket(63) + a fixed path, so ~200 bytes is generous.
// This matters because avatarImageGcsUri is client-supplied and gets written to
// an INDEXED property, where Datastore rejects anything over 1500 bytes — the
// same failure class that made every save fail when a base64 reference image
// ended up indexed.
const MAX_GCS_URI_LENGTH = 500;

const isSaneGcsUri = (value) =>
    typeof value === 'string' &&
    value.startsWith('gs://') &&
    value.length <= MAX_GCS_URI_LENGTH;

/**
 * Remove data that must never be persisted in Datastore: inline base64 images
 * and blob/data URLs. They are either huge or meaningless outside the tab that
 * produced them.
 */
const stripHeavyFields = (payload) => {
    const clone = JSON.parse(JSON.stringify(payload ?? {}));

    if (clone.avatarConfig && typeof clone.avatarConfig === 'object') {
        // The inline base64 goes; the gs:// URI it was uploaded to stays, so a
        // restored project can put the reference image back.
        delete clone.avatarConfig.referenceImage;
    }
    if (Array.isArray(clone.avatarHistory)) {
        clone.avatarHistory = clone.avatarHistory
            .filter(a => a && isSaneGcsUri(a.gcsUri))
            .slice(0, 24)
            .map(a => ({
                gcsUri: a.gcsUri,
                prompt: typeof a.prompt === 'string' ? a.prompt.slice(0, 500) : '',
                aspectRatio: a.aspectRatio || null,
                createdAt: a.createdAt || null,
            }));
    }
    if (clone.avatarImageGcsUri !== undefined && clone.avatarImageGcsUri !== null
        && !isSaneGcsUri(clone.avatarImageGcsUri)) {
        console.warn('[Projects] Dropping implausible avatarImageGcsUri');
        delete clone.avatarImageGcsUri;
    }
    if (clone.avatarConfig && clone.avatarConfig.referenceImageGcsUri !== undefined
        && !isSaneGcsUri(clone.avatarConfig.referenceImageGcsUri)) {
        delete clone.avatarConfig.referenceImageGcsUri;
    }
    if (Array.isArray(clone.segments)) {
        clone.segments = clone.segments.map(seg => {
            const s = { ...seg };
            delete s.videoUrl;
            delete s.videoOptions;
            delete s.isGenerating;
            delete s.generatedUsingPrevUrl;
            // A data: URL here means the clip was returned inline and never
            // reached GCS — it cannot be restored, so don't store megabytes of it.
            if (s.videoGcsUri !== undefined && !isSaneGcsUri(s.videoGcsUri)) {
                delete s.videoGcsUri;
            }
            if (Array.isArray(s.videoOptionGcsUris)) {
                s.videoOptionGcsUris = s.videoOptionGcsUris.map(u => (isSaneGcsUri(u) ? u : null));
            }
            return s;
        });
    }
    return clone;
};

const projectToJson = (entity, database) => {
    const key = entity[database.KEY];
    let payload = {};
    try {
        payload = entity[PROJECT_PAYLOAD_PROPERTY] ? JSON.parse(entity[PROJECT_PAYLOAD_PROPERTY]) : {};
    } catch (err) {
        console.warn('[Projects] Corrupt payload, returning empty project body:', err.message);
    }
    return {
        id: String(key.id || key.name),
        name: entity.name || 'Untitled project',
        ownerEmail: entity.ownerEmail,
        gameInfo: payload.gameInfo || null,
        avatarConfig: payload.avatarConfig || null,
        scriptText: payload.scriptText || null,
        segments: payload.segments || [],
        exports: payload.exports || [],
        avatarImageGcsUri: payload.avatarImageGcsUri || null,
        avatarHistory: payload.avatarHistory || [],
        gameplayFileMeta: payload.gameplayFileMeta || null,
        createdAt: entity.createdAt ? new Date(entity.createdAt).getTime() : null,
        updatedAt: entity.updatedAt ? new Date(entity.updatedAt).getTime() : null,
    };
};

// GET /api/projects — list the caller's projects, newest first (summaries only)
apiRouter.get('/projects', async (req, res) => {
    const owner = ownerKeyOf(req);
    if (!owner) return res.status(401).json({ error: 'Cannot determine caller identity.' });

    const database = getDb();
    if (!database) return res.json({ projects: [] });

    try {
        const query = database.createQuery(PROJECT_KIND).filter('ownerEmail', '=', owner);
        const [entities] = await database.runQuery(query);
        const projects = entities
            .map(e => ({
                id: String(e[database.KEY].id || e[database.KEY].name),
                name: e.name || 'Untitled project',
                gameTitle: e.gameTitle || null,
                gameUrl: e.gameUrl || null,
                targetAspectRatio: e.targetAspectRatio || null,
                layoutType: e.layoutType || null,
                segmentCount: e.segmentCount || 0,
                exportCount: e.exportCount || 0,
                hasScript: Boolean(e.hasScript),
                hasAvatar: Boolean(e.hasAvatar),
                avatarImageGcsUri: e.avatarImageGcsUri || null,
                createdAt: e.createdAt ? new Date(e.createdAt).getTime() : null,
                updatedAt: e.updatedAt ? new Date(e.updatedAt).getTime() : null,
            }))
            .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
            .slice(0, 100);
        res.json({ projects });
    } catch (err) {
        console.error('[Projects] list failed:', err);
        res.status(500).json({ error: 'Failed to list projects: ' + err.message });
    }
});

// GET /api/projects/:id — full project payload (owner only)
apiRouter.get('/projects/:id', async (req, res) => {
    const owner = ownerKeyOf(req);
    if (!owner) return res.status(401).json({ error: 'Cannot determine caller identity.' });

    const database = getDb();
    if (!database) return res.status(404).json({ error: 'Project not found' });

    try {
        const key = database.key([PROJECT_KIND, database.int(req.params.id)]);
        const [entity] = await database.get(key);
        if (!entity) return res.status(404).json({ error: 'Project not found' });
        if (entity.ownerEmail !== owner) {
            console.warn(`[Projects] ${owner} tried to read project owned by ${entity.ownerEmail}`);
            return res.status(404).json({ error: 'Project not found' });
        }
        res.json(projectToJson(entity, database));
    } catch (err) {
        console.error('[Projects] get failed:', err);
        res.status(500).json({ error: 'Failed to load project: ' + err.message });
    }
});

// POST /api/projects — create or update. Body: { id?, name, gameInfo, avatarConfig,
// scriptText, segments, exports, avatarImageGcsUri }
apiRouter.post('/projects', async (req, res) => {
    const owner = ownerKeyOf(req);
    if (!owner) return res.status(401).json({ error: 'Cannot determine caller identity.' });

    const database = getDb();
    if (!database) return res.status(503).json({ error: 'Datastore unavailable; project not saved.' });

    const { id, name, gameInfo, avatarConfig, scriptText, segments,
            exports: exportList, avatarImageGcsUri, avatarHistory,
            gameplayFileMeta } = req.body || {};

    try {
        const now = new Date();
        let key;
        let createdAt = now;

        if (id) {
            key = database.key([PROJECT_KIND, database.int(id)]);
            const [existing] = await database.get(key);
            if (!existing) return res.status(404).json({ error: 'Project not found' });
            if (existing.ownerEmail !== owner) {
                console.warn(`[Projects] ${owner} tried to overwrite project owned by ${existing.ownerEmail}`);
                return res.status(404).json({ error: 'Project not found' });
            }
            createdAt = existing.createdAt ? new Date(existing.createdAt) : now;
        } else {
            key = database.key([PROJECT_KIND]);
        }

        const body = stripHeavyFields({
            gameInfo: gameInfo || null,
            avatarConfig: avatarConfig || null,
            scriptText: typeof scriptText === 'string' ? scriptText : null,
            segments: Array.isArray(segments) ? segments : [],
            exports: Array.isArray(exportList) ? exportList : [],
            avatarImageGcsUri: avatarImageGcsUri || null,
            avatarHistory: Array.isArray(avatarHistory) ? avatarHistory : [],
            gameplayFileMeta: gameplayFileMeta || null,
        });

        const payload = JSON.stringify(body);
        if (Buffer.byteLength(payload, 'utf8') > MAX_PAYLOAD_BYTES) {
            return res.status(413).json({
                error: 'Project is too large to save. Try trimming the script or the number of clips.'
            });
        }

        const data = {
            ownerEmail: owner,
            name: (typeof name === 'string' && name.trim()) ? name.trim().slice(0, 200) : 'Untitled project',
            // Indexed summary fields for the history list. Truncated so they can
            // never trip the 1500-byte index limit.
            gameTitle: (body.gameInfo?.title || '').slice(0, 300) || null,
            gameUrl: (body.gameInfo?.url || '').slice(0, 500) || null,
            targetAspectRatio: body.gameInfo?.targetAspectRatio || null,
            layoutType: body.gameInfo?.layoutType || null,
            segmentCount: body.segments.length,
            exportCount: body.exports.length,
            hasScript: Boolean(body.scriptText),
            hasAvatar: Boolean(body.avatarImageGcsUri),
            avatarImageGcsUri: body.avatarImageGcsUri || null,
            createdAt,
            updatedAt: now,
            [PROJECT_PAYLOAD_PROPERTY]: payload,
        };

        await database.save({ key, data, excludeFromIndexes: [PROJECT_PAYLOAD_PROPERTY] });
        const savedId = String(key.id || key.name);
        console.log(`[Projects] Saved ${savedId} for ${owner} (${Buffer.byteLength(payload, 'utf8')} bytes)`);
        res.json({ id: savedId, updatedAt: now.getTime(), createdAt: createdAt.getTime() });
    } catch (err) {
        console.error('[Projects] save failed:', err);
        res.status(500).json({ error: 'Failed to save project: ' + err.message });
    }
});

// DELETE /api/projects/:id — owner only
apiRouter.delete('/projects/:id', async (req, res) => {
    const owner = ownerKeyOf(req);
    if (!owner) return res.status(401).json({ error: 'Cannot determine caller identity.' });

    const database = getDb();
    if (!database) return res.status(503).json({ error: 'Datastore unavailable.' });

    try {
        const key = database.key([PROJECT_KIND, database.int(req.params.id)]);
        const [entity] = await database.get(key);
        if (!entity) return res.status(404).json({ error: 'Project not found' });
        if (entity.ownerEmail !== owner) {
            return res.status(404).json({ error: 'Project not found' });
        }
        await database.delete(key);
        res.json({ deleted: true });
    } catch (err) {
        console.error('[Projects] delete failed:', err);
        res.status(500).json({ error: 'Failed to delete project: ' + err.message });
    }
});

/**
 * Persist a GenerationLog entry (best-effort) so both interactive Studio and
 * server-side Autopilot runs appear in the Admin dashboard.
 */
const recordGenerationLog = async ({
    userId = 'autopilot',
    userEmail = null,
    type,
    model,
    status = 'success',
    meta = null,
    timestamp = new Date(),
}) => {
    const entry = {
        userId: String(userId || userEmail || 'autopilot'),
        userEmail: userEmail || null,
        type,
        model: String(model || ''),
        status,
        ...(meta ? { meta } : {}),
        timestamp: timestamp instanceof Date ? timestamp : new Date(timestamp),
        _serverTime: new Date(),
    };
    const database = getDb();
    if (database) {
        try {
            await database.save({
                key: database.key('GenerationLog'),
                data: entry,
                excludeFromIndexes: ['meta'],
            });
            return;
        } catch (dbErr) {
            console.warn('⚠️ [Log] Datastore save failed, falling back to mock storage:', dbErr.message);
        }
    }
    mockDbStore.logs.unshift(entry);
    if (mockDbStore.logs.length > 2000) mockDbStore.logs.pop();
};

apiRouter.post('/log', async (req, res) => {
    try {
        await recordGenerationLog({
            ...req.body,
            userId: req.body?.userId || req.userEmail || 'unknown',
            userEmail: req.userEmail || req.body?.userEmail || null,
            timestamp: req.body?.timestamp ? new Date(req.body.timestamp) : new Date(),
        });
        res.status(200).json({ saved: true });
    } catch (e) {
        console.error('❌ [API] Log save failed:', e);
        res.status(500).json({ error: 'Failed to save log' });
    }
});

apiRouter.get('/admin/stats', adminOnly, async (req, res) => {
    const database = getDb();
    const startTimeStr = req.query.from;
    const endTimeStr = req.query.to;

    let startDate = new Date();
    startDate.setDate(startDate.getDate() - 30); // Default to 30 days if not provided
    if (startTimeStr) startDate = new Date(startTimeStr);

    let endDate = new Date();
    if (endTimeStr) endDate = new Date(endTimeStr);

    // Limit query range to prevent massive data fetch if not using DB cursor
    // Max 100 days for safety if using full fetch
    const MAX_DAYS = 120;
    const diffTime = Math.abs(endDate - startDate);
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24)); 
    
    if (diffDays > MAX_DAYS) {
        startDate = new Date(endDate);
        startDate.setDate(startDate.getDate() - MAX_DAYS);
    }

    try {
        let rawLogs = [];

        if (database) {
            console.log(`[Admin] Fetching logs from ${startDate.toISOString()} to ${endDate.toISOString()}`);
            
            try {
                const query = database.createQuery('GenerationLog')
                    .order('timestamp', { descending: true })
                    .limit(2000);
                
                const [entities] = await database.runQuery(query);
                
                console.log(`[Admin] Retrieved ${entities.length} documents from Datastore`);
                
                // Client-side filtering by date range
                rawLogs = entities
                    .map(entity => {
                        const id = entity[database.KEY].id || entity[database.KEY].name;
                        return { id, ...entity };
                    })
                    .filter(log => {
                        const ts = log.timestamp?.toDate ? log.timestamp.toDate() : new Date(log.timestamp);
                        return ts >= startDate && ts <= endDate;
                    });
                    
                console.log(`[Admin] Filtered to ${rawLogs.length} logs in date range`);
                
            } catch (dbError) {
                console.error("❌ [Admin] Datastore query failed:", dbError.message);
                // Fallback: try without orderBy if index is missing
                console.log("[Admin] Attempting fallback query without orderBy...");
                const query = database.createQuery('GenerationLog').limit(2000);
                const [entities] = await database.runQuery(query);
                
                rawLogs = entities
                    .map(entity => {
                        const id = entity[database.KEY].id || entity[database.KEY].name;
                        return { id, ...entity };
                    })
                    .filter(log => {
                        const ts = log.timestamp?.toDate ? log.timestamp.toDate() : new Date(log.timestamp);
                        return ts >= startDate && ts <= endDate;
                    });

                console.log(`[Admin] Fallback query returned ${rawLogs.length} filtered logs`);
            }
        } else {
            console.log("[Admin] Using mock store (no database connection)");
            // Mock Store Filter
            rawLogs = mockDbStore.logs.filter(l => {
                const ts = new Date(l.timestamp);
                return ts >= startDate && ts <= endDate;
            });
        }
        
        // Normalize Timestamps for Frontend
        const cleanedLogs = rawLogs.map(log => {
            let ts = log.timestamp;
            if (ts && typeof ts.toDate === 'function') ts = ts.toDate().getTime();
            else if (ts instanceof Date) ts = ts.getTime();
            else if (typeof ts === 'string') ts = new Date(ts).getTime();
            return { ...log, timestamp: ts };
        });

        console.log(`[Admin] Returning ${cleanedLogs.length} cleaned logs`);
        res.json({ logs: cleanedLogs });
    } catch (e) {
        console.error("❌ [API] Stats error:", e);
        console.error("Stack trace:", e.stack);
        res.status(500).json({ 
            error: e.message || "Failed to fetch logs",
            details: IS_PRODUCTION ? undefined : e.stack
        });
    }
});

// ============================================================
// VERTEX AI GEMINI PROXY ROUTES
// ============================================================

const GCP_PROJECT_ID = process.env.GCP_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT;
const GCP_LOCATION = process.env.GCP_LOCATION || 'us-central1';

// Regional client — for text/multimodal Gemini models
const getVertexAIClient = () => {
    if (!GCP_PROJECT_ID) {
        throw new Error('GCP_PROJECT_ID / GOOGLE_CLOUD_PROJECT environment variable is not set.');
    }
    return new GoogleGenAI({
        vertexai: true,
        project: GCP_PROJECT_ID,
        location: GCP_LOCATION   // e.g. us-central1
    });
};

// Veo client — always uses us-central1 regardless of Cloud Run deployment region
// Veo models are only available in us-central1
const getVeoClient = () => {
    if (!GCP_PROJECT_ID) {
        throw new Error('GCP_PROJECT_ID / GOOGLE_CLOUD_PROJECT environment variable is not set.');
    }
    return new GoogleGenAI({
        vertexai: true,
        project: GCP_PROJECT_ID,
        location: 'us-central1'
    });
};

// Global client — required for Gemini 4, Nano Banana 3, and Interactions API models
const getVertexAIGlobalClient = () => {
    if (!GCP_PROJECT_ID) {
        throw new Error('GCP_PROJECT_ID / GOOGLE_CLOUD_PROJECT environment variable is not set.');
    }
    return new GoogleGenAI({
        vertexai: true,
        project: GCP_PROJECT_ID,
        location: 'global'
    });
};

// ── AI MODELS (GA STACK) ────────────────────────────────────────────────────
//
// Video generation defaults to Gemini Omni 1.2 Flash (GA 2026-11-05, Standard
// PayGo), served by the Interactions API on the `global` endpoint:
//
//   POST https://aiplatform.googleapis.com/v1beta1/projects/<p>/locations/global/interactions
//
// Key Interactions API details:
//   * Region: `global` only — there is no regional host, unlike Veo's us-central1.
//   * Image input uses a Cloud Storage `uri`, so the start frame is persisted
//     to the bucket first rather than sent as inline base64.
//   * `duration` is a string in seconds, "3s".."15s" on Omni 1.2 (Veo takes 4/6/8).
//   * `resolution` accepts 360p/720p/1080p/4k and defaults to 720p.
//   * Output arrives in `steps[]` as a `model_output` step containing a `video`
//     content item — not in `response.videos[]`.
//   * Veo 3.1 Fast (`veo-3.1-fast-generate-001`) is kept as a last-resort RAI
//     safety net for <= 8s clips only.
// Script & multimodal video understanding model (global endpoint).
// Default: Gemini 4 Hydrogen (GA 2026-11-12) — fast, cost-efficient, supports
// direct gs:// video input, structured JSON output, and Google Search grounding.
// Switchable to Gemini 4 Argon (12-month GA, 2026-10-13) via SCRIPT_MODEL=gemini-4-argon.
// Note: Gemini 4 models use thinkingConfig.thinkingLevel (LOW/MEDIUM/HIGH;
// never thinkingBudget or MINIMAL) and ignore custom temperature/topP/topK.
const GEMINI_SCRIPT_MODEL = process.env.SCRIPT_MODEL || 'gemini-4-hydrogen';

// Avatar image generation model (global endpoint).
// Default: Nano Banana 3 (GA 2026-12-08) — ~2.5x faster than 2.1 at the same
// 1K price, higher prompt/identity adherence, defaults to image/jpeg output.
// Uses thinkingConfig.thinkingLevel='MEDIUM' + includeThoughts=false (unset
// API default is HIGH) and rejects temperature/topP/topK/seed.
const AVATAR_IMAGE_MODEL = process.env.AVATAR_MODEL || 'gemini-nano-banana-3';

// Video generation model (Interactions API on global endpoint).
// Default: Gemini Omni 1.2 Flash (GA 2026-11-05, Standard PayGo, 3–15s single
// shot with synchronized audio). Official replacement for Veo 3.1.
const GEMINI_VIDEO_MODEL = 'gemini-omni-1.2-flash';
const VIDEO_MODEL_DEFAULT = process.env.VIDEO_MODEL || GEMINI_VIDEO_MODEL;
const VIDEO_MODEL_FALLBACK = process.env.VIDEO_MODEL_FALLBACK || '';
// Last-resort safety net for <= 8s clips when Omni hits RAI content_blocked
// or quota exhaustion. Veo honours personGeneration: allow_adult (4/6/8s only).
// Deliberately not exposed in the UI — set to empty string to disable.
const VIDEO_MODEL_LAST_RESORT = process.env.VIDEO_MODEL_LAST_RESORT ?? 'veo-3.1-fast-generate-001';
const VIDEO_RESOLUTION_DEFAULT = process.env.VIDEO_RESOLUTION || '720p';

const isGemini4Model = (modelId) => /^gemini-4(?:\.|-)/i.test(String(modelId || ''));
const scriptThinkingConfig = (modelId, level = 'MEDIUM') => (
    isGemini4Model(modelId) ? { thinkingConfig: { thinkingLevel: level } } : {}
);
const isNanoBanana3 = (modelId) => /nano-banana-3/i.test(String(modelId || ''));
const isNanoBanana21 = (modelId) => /nano-banana-2\.1/i.test(String(modelId || ''));
const imageMimeFromUri = (uri) => {
    const lower = String(uri || '').toLowerCase().split('?')[0];
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
    if (lower.endsWith('.webp')) return 'image/webp';
    return 'image/png';
};
const detectImageMimeFromBase64 = (b64) => {
    const head = String(b64 || '').slice(0, 16);
    if (head.startsWith('/9j/')) return 'image/jpeg';
    if (head.startsWith('UklGR')) return 'image/webp';
    return 'image/png';
};
const parseDataUrlImage = (input) => {
    const s = String(input || '');
    const m = /^data:([^;]+);base64,(.*)$/s.exec(s);
    if (m) return { mimeType: m[1] || detectImageMimeFromBase64(m[2]), base64: m[2] };
    return { mimeType: detectImageMimeFromBase64(s), base64: s };
};
const maxDurationForVideoModel = (modelId) => {
    const id = String(modelId || '').toLowerCase();
    if (id.startsWith('veo-')) return 8;
    if (id.includes('omni-1.2') || id.includes('omni-2')) return 15;
    return 10;
};
const snapVeoDuration = (secs) => {
    const n = Number(secs) || 6;
    if (n <= 4) return 4;
    if (n <= 6) return 6;
    return 8;
};

// ── Autopilot (batch one-shot production) ────────────────────────────────────
// Autopilot turns one brief into N finished videos without per-step operation.
// It is additive: when AUTOPILOT_ENABLED is unset every /api/autopilot/* route
// 404s and the existing wizard is untouched.
const AUTOPILOT_ENABLED = /^(1|true|yes|on)$/i.test(String(process.env.AUTOPILOT_ENABLED || ''));
const AUTOPILOT_MAX_BATCH = Math.max(1, Number(process.env.AUTOPILOT_MAX_BATCH) || 10);
// Clips generated in parallel, per instance. 8 measured as the best trade-off on a
// 6-video, 23-clip batch: 4 → 5m06s, 8 → 3m48s, 12 → 2m54s. Beyond 8 the compositor
// (2 vCPU) becomes the bottleneck anyway.
const AUTOPILOT_CONCURRENCY = Math.max(1, Number(process.env.AUTOPILOT_CONCURRENCY) || 8);
const AUTOPILOT_COMPOSE_CONCURRENCY = Math.max(1, Number(process.env.AUTOPILOT_COMPOSE_CONCURRENCY) || 2);
const AUTOPILOT_MAX_CLIPS_PER_JOB = Math.max(1, Number(process.env.AUTOPILOT_MAX_CLIPS_PER_JOB) || 60);
// Maximum length of one planned Autopilot shot.
// Default 10 s on Omni 1.2 Flash (empirically verified: 7–10 s clips deliver
// verbatim continuous speech with zero pauses/repetition, while 15 s clips tend
// to finish speech at ~8–10 s and fill the remaining seconds with freezes or
// looped phrases). Still overridable up to 15 s via AUTOPILOT_MAX_CLIP_SECONDS.
const DEFAULT_AUTOPILOT_MAX_CLIP = Math.min(10, maxDurationForVideoModel(VIDEO_MODEL_DEFAULT));
const AUTOPILOT_MAX_CLIP_SECONDS = Math.min(
    maxDurationForVideoModel(VIDEO_MODEL_DEFAULT),
    Math.max(4, Number(process.env.AUTOPILOT_MAX_CLIP_SECONDS) || DEFAULT_AUTOPILOT_MAX_CLIP)
);

// Automated clip-level QC gate (v1.7): FFmpeg audio tail/stall inspection +
// Gemini 4 Hydrogen (LOW thinking) multimodal audit with targeted single-clip
// retry. Enabled by default; set AUTOPILOT_QC_ENABLED=0 to disable.
const AUTOPILOT_QC_ENABLED = !/^(0|false|no|off)$/i.test(
    String(process.env.AUTOPILOT_QC_ENABLED ?? '1').trim()
);
const rawQcRetries = process.env.AUTOPILOT_QC_MAX_RETRIES ?? process.env.AUTOPILOT_QC_RETRIES;
const parsedQcRetries = rawQcRetries !== undefined && String(rawQcRetries).trim() !== ''
    ? Number(rawQcRetries)
    : 1;
const AUTOPILOT_QC_MAX_RETRIES = Number.isFinite(parsedQcRetries)
    ? Math.min(2, Math.max(0, Math.floor(parsedQcRetries)))
    : 1;
// v1.8: Omni 1.2 native video extend continuity (chains shots sequentially via
// sliding-window extend + frame-accurate slice) & same-person mood start frame
// for serious/tragic/urgent shots. Both default ON; set to 0 to disable.
const AUTOPILOT_CONTINUITY_ENABLED = !/^(0|false|no|off)$/i.test(
    String(process.env.AUTOPILOT_CONTINUITY_ENABLED ?? '1').trim()
) && /omni-1\.[12]/i.test(VIDEO_MODEL_DEFAULT);
const AUTOPILOT_MOOD_STARTFRAME_ENABLED = !/^(0|false|no|off)$/i.test(
    String(process.env.AUTOPILOT_MOOD_STARTFRAME_ENABLED ?? '1').trim()
);

const isRaiBlockError = (code, message) => (
    code === 'content_blocked'
    || code === 'prohibited_content'
    || /content_blocked|prohibited_content|Responsible AI|safety|reputational harm/i.test(String(message || ''))
);
// Veo is kept as the safety net (it honours personGeneration: allow_adult, the
// only rescue for Omni's non-deterministic block on photorealistic people), but
// it is pay-as-you-go. Cap how much of a batch may fall through to it so that
// "Omni is down" cannot silently turn into 40 billable Veo clips.
const AUTOPILOT_VEO_CLIP_BUDGET = process.env.AUTOPILOT_VEO_CLIP_BUDGET
    ? Math.max(0, Number(process.env.AUTOPILOT_VEO_CLIP_BUDGET))
    : null; // null → derive per job: max(4, ceil(totalClips * 0.25))

// Gameplay footage is uploaded straight to Cloud Storage with a signed URL.
// Cloud Run caps an HTTP/1 request body at 32 MiB and that limit cannot be
// raised, while the UI accepts gameplay up to 250 MB — so proxying the upload
// through the app is not an option.
const AUTOPILOT_UPLOAD_MAX_BYTES = Math.max(
    1,
    Number(process.env.AUTOPILOT_UPLOAD_MAX_BYTES) || 250 * 1024 * 1024
);
const AUTOPILOT_UPLOAD_TTL_MS = 60 * 60 * 1000; // 1 h: a 250 MB upload needs room
const AUTOPILOT_UPLOAD_PREFIX = 'autopilot/uploads';

const OMNI_ALLOWED_RESOLUTIONS = ['360p', '720p', '1080p', '4k'];
// gemini-omni-flash-preview only supports 720p; 1.1 supports the full set.
const OMNI_720P_ONLY_MODELS = ['gemini-omni-flash-preview'];

/** True when the model id is served by the Interactions API rather than Veo. */
const isInteractionsModel = (modelId) => !String(modelId || '').startsWith('veo-');

const interactionsUrl = (suffix = '') => {
    if (!GCP_PROJECT_ID) {
        throw new Error('GCP_PROJECT_ID / GOOGLE_CLOUD_PROJECT environment variable is not set.');
    }
    return `https://aiplatform.googleapis.com/v1beta1/projects/${GCP_PROJECT_ID}/locations/global/interactions${suffix}`;
};

/** Call the Interactions API with ADC credentials. POST to create, GET to read. */
const callInteractions = async (suffix, body, method = 'POST') => {
    const token = await getAccessToken();
    const url = interactionsUrl(suffix);
    const options = {
        method,
        headers: { 'Authorization': `Bearer ${token}` },
    };
    if (method === 'POST') {
        options.headers['Content-Type'] = 'application/json; charset=utf-8';
        options.body = JSON.stringify(body ?? {});
    }
    const resp = await fetch(url, options);
    const text = await resp.text();
    if (!resp.ok) {
        throw new Error(`Interactions API ${resp.status} on ${suffix || '/'}: ${text.slice(0, 600)}`);
    }
    try {
        return JSON.parse(text);
    } catch {
        throw new Error(`Interactions API returned non-JSON: ${text.slice(0, 300)}`);
    }
};

/**
 * Pull the generated video out of an interaction. The payload is a list of
 * `steps`; the one we want is `type: "model_output"` with a `video` content item
 * carrying either a `uri` (when response_format.gcs_uri was set) or inline `data`.
 */
const extractInteractionVideo = (interaction) => {
    const steps = Array.isArray(interaction?.steps) ? interaction.steps : [];
    for (const step of steps) {
        if (step?.type !== 'model_output') continue;
        for (const item of (Array.isArray(step.content) ? step.content : [])) {
            if (item?.type !== 'video') continue;
            if (typeof item.uri === 'string' && item.uri) return { uri: item.uri };
            if (typeof item.data === 'string' && item.data) return { data: item.data, mimeType: item.mime_type || 'video/mp4' };
        }
    }
    return null;
};

/**
 * Pull the failure reason out of a failed interaction.
 *
 * The payload carries it in a top-level `errors` ARRAY, e.g.
 *   { "errors": [ { "message": "...", "code": "content_blocked" } ] }
 * and mirrors it on the `model_output` step as `{ error: { code, message } }`.
 * There is no singular top-level `error` field.
 */
const extractInteractionError = (interaction) => {
    const first = Array.isArray(interaction?.errors) ? interaction.errors[0] : null;
    if (first?.message) return { code: first.code || null, message: String(first.message) };

    for (const step of (Array.isArray(interaction?.steps) ? interaction.steps : [])) {
        if (step?.error?.message) return { code: step.error.code || null, message: String(step.error.message) };
    }
    return { code: null, message: interaction?.status ? `status=${interaction.status}` : 'unknown failure' };
};

/** Model thoughts, useful when a generation comes back empty. */const extractInteractionThoughts = (interaction) => {
    const steps = Array.isArray(interaction?.steps) ? interaction.steps : [];
    for (const step of steps) {
        if (step?.type !== 'thought') continue;
        const texts = (Array.isArray(step.summary) ? step.summary : [])
            .filter(s => s?.type === 'text' && typeof s.text === 'string')
            .map(s => s.text);
        if (texts.length) return texts.join(' ').slice(0, 400);
    }
    return null;
};

// Get ADC access token for authenticated video download
// Works on Cloud Run (metadata server) and local dev (ADC / GOOGLE_APPLICATION_CREDENTIALS)
const getAccessToken = async () => {
    // 1. Try GCE/Cloud Run metadata server first
    try {
        const resp = await fetch(
            'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
            { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(3000) }
        );
        if (resp.ok) {
            const { access_token } = await resp.json();
            return access_token;
        }
    } catch (_) { /* not on GCE, try ADC */ }

    // 2. Fallback: google-auth-library (transitive dep from @google-cloud/datastore)
    try {
        const { GoogleAuth } = await import('google-auth-library');
        const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
        const token = await auth.getAccessToken();
        return token;
    } catch (e) {
        throw new Error('Cannot obtain access token. Ensure ADC is configured: ' + e.message);
    }
};

// GCS Storage client (lazy init)
const GCS_BUCKET_NAME = process.env.GCS_BUCKET_NAME || '';
let storageInstance = null;

const getStorage = () => {
    if (!storageInstance) {
        storageInstance = new Storage();
    }
    return storageInstance;
};

/**
 * Signed read URL for a gs:// object in this app's bucket.
 *
 * `downloadAs` makes Cloud Storage answer with Content-Disposition: attachment.
 * That is the only thing that makes a browser save the file instead of playing
 * it: the HTML `download` attribute is ignored for cross-origin URLs, and a
 * signed storage URL is always cross-origin to this app.
 */
const signedReadUrl = async (gcsUri, { ttlMs = 60 * 60 * 1000, downloadAs = null } = {}) => {
    const parsed = parseOwnBucketUri(gcsUri, GCS_BUCKET_NAME);
    if (!parsed.ok) return null;
    try {
        const [url] = await getStorage().bucket(parsed.bucket).file(parsed.object).getSignedUrl({
            version: 'v4',
            action: 'read',
            expires: Date.now() + ttlMs,
            ...(downloadAs ? { responseDisposition: attachmentDisposition(downloadAs) } : {}),
        });
        return url;
    } catch (err) {
        console.warn('[Media] signing failed:', err.message);
        return null;
    }
};


/**
 * Copy a Veo-generated video (gs:// URI) into the customer bucket.
 * Downloads via ADC bearer token (same approach as download-video),
 * then streams the upload to GCS using the Storage client.
 * Returns the new gs://bucket/object URI.
 */
const copyVideoToBucket = async (sourceUri) => {
    const check = validateDownloadVideoUri(sourceUri, {
        ownBucket: GCS_BUCKET_NAME,
        allowManagedTempBuckets: true,
    });
    if (!check.ok) {
        throw new Error(`Refused to copy unallowlisted video URI: ${check.error}`);
    }

    const objectName = `videos/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp4`;
    const storage = getStorage();
    const destFile = storage.bucket(GCS_BUCKET_NAME).file(objectName);

    if (check.kind === 'gcs') {
        await storage.bucket(check.bucket).file(check.object).copy(destFile);
        const destUri = `gs://${GCS_BUCKET_NAME}/${objectName}`;
        console.log(`[GCS] Video copied to ${destUri}`);
        return destUri;
    }

    const token = await getAccessToken();
    const resp = await fetch(check.uri, {
        headers: { 'Authorization': `Bearer ${token}` },
        redirect: 'error',
    });
    if (!resp.ok) {
        const errText = await resp.text().catch(() => resp.statusText);
        throw new Error(`Failed to download video from Veo (${resp.status}): ${errText}`);
    }

    await new Promise((resolve, reject) => {
        const writeStream = destFile.createWriteStream({
            contentType: resp.headers.get('content-type') || 'video/mp4',
            resumable: false,
        });
        writeStream.on('finish', resolve);
        writeStream.on('error', reject);
        resp.body.pipeTo(new WritableStream({
            write(chunk) { writeStream.write(chunk); },
            close() { writeStream.end(); },
            abort(err) { writeStream.destroy(err); }
        })).catch(reject);
    });

    const destUri = `gs://${GCS_BUCKET_NAME}/${objectName}`;
    console.log(`[GCS] Video copied to ${destUri}`);
    return destUri;
};

/**
 * Persist an image (data: URL or raw base64) to the customer bucket.
 * Used for generated avatars and for user-supplied reference images, so that a
 * restored project can put the streamer back on screen instead of forcing a
 * paid regeneration. Best-effort: returns null instead of throwing.
 */
const uploadImageToBucket = async ({ dataUrl, base64, mimeType = 'image/png', label = 'image', prefix = 'avatars' }) => {
    if (!GCS_BUCKET_NAME) {
        console.log('[GCS] No bucket configured — image not persisted.');
        return null;
    }

    let raw = base64;
    let mime = mimeType;
    if (dataUrl) {
        const m = /^data:([^;]+);base64,(.*)$/s.exec(dataUrl);
        if (!m) {
            console.warn('[GCS] uploadImageToBucket: unrecognised data URL');
            return null;
        }
        mime = m[1];
        raw = m[2];
    }
    if (!raw) return null;

    const ext = mime.includes('jpeg') || mime.includes('jpg') ? 'jpg'
              : mime.includes('webp') ? 'webp'
              : 'png';
    const now = new Date();
    const yyyy = now.getUTCFullYear();
    const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
    const safeLabel = String(label).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || 'image';
    const objectName = `${prefix}/${yyyy}/${mm}/${safeLabel}-${now.getTime()}-${randomUUID().slice(0, 8)}.${ext}`;

    try {
        await getStorage().bucket(GCS_BUCKET_NAME).file(objectName).save(Buffer.from(raw, 'base64'), {
            contentType: mime,
            resumable: false,
        });
        const uri = `gs://${GCS_BUCKET_NAME}/${objectName}`;
        console.log(`[GCS] Image saved to ${uri}`);
        return uri;
    } catch (err) {
        console.error('[GCS] Failed to persist image:', err.message);
        return null;
    }
};

/**
 * Persist a finished export (stitched / composited / subtitled video) to the
 * customer bucket under exports/YYYY/MM/. Returns the gs:// URI, or null when
 * no bucket is configured or the upload fails — callers must stay best-effort
 * so a storage hiccup never costs the user their render.
 */
const uploadExportToBucket = async ({ localPath, buffer, ext = 'mp4', contentType = 'video/mp4', label = 'export' }) => {
    if (!GCS_BUCKET_NAME) {
        console.log('[GCS] No bucket configured — export not persisted.');
        return null;
    }
    const now = new Date();
    const yyyy = now.getUTCFullYear();
    const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
    const objectName = `exports/${yyyy}/${mm}/${label}-${now.getTime()}-${randomUUID().slice(0, 8)}.${ext}`;

    try {
        const bucket = getStorage().bucket(GCS_BUCKET_NAME);
        if (localPath) {
            await bucket.upload(localPath, { destination: objectName, contentType, resumable: false });
        } else if (buffer) {
            await bucket.file(objectName).save(buffer, { contentType, resumable: false });
        } else {
            throw new Error('uploadExportToBucket requires localPath or buffer');
        }
        const uri = `gs://${GCS_BUCKET_NAME}/${objectName}`;
        console.log(`[GCS] Export saved to ${uri}`);
        return uri;
    } catch (err) {
        console.error('[GCS] Failed to persist export:', err.message);
        return null;
    }
};

// GET /api/admin/signed-url?uri=gs://bucket/path/file
// Returns a short-lived signed URL for a GCS object (admin only)
apiRouter.get('/admin/signed-url', adminOnly, async (req, res) => {
    const { uri } = req.query;
    if (!uri || !uri.startsWith('gs://')) {
        return res.status(400).json({ error: 'Invalid or missing gs:// uri' });
    }
    try {
        const withoutScheme = uri.slice(5); // remove "gs://"
        const slashIdx = withoutScheme.indexOf('/');
        if (slashIdx === -1) return res.status(400).json({ error: 'Invalid GCS URI' });
        const bucketName = withoutScheme.slice(0, slashIdx);

        // Only ever sign objects in this app's own bucket. Without this check the
        // endpoint can mint read URLs for any object the service account can see.
        if (!GCS_BUCKET_NAME || bucketName !== GCS_BUCKET_NAME) {
            console.warn(`[Admin] signed-url refused for foreign bucket: ${bucketName}`);
            return res.status(403).json({ error: 'URI is outside the configured application bucket.' });
        }
        const objectName = withoutScheme.slice(slashIdx + 1);

        // ?download=1 asks Cloud Storage for Content-Disposition: attachment.
        // Without it a media file simply plays in the tab, because the browser
        // ignores the `download` attribute on a cross-origin URL.
        const wantsDownload = /^(1|true|yes)$/i.test(String(req.query.download || ''));
        const storage = getStorage();
        const [signedUrl] = await storage.bucket(bucketName).file(objectName).getSignedUrl({
            version: 'v4',
            action: 'read',
            expires: Date.now() + 15 * 60 * 1000, // 15 minutes
            ...(wantsDownload
                ? { responseDisposition: attachmentDisposition(objectName.split('/').pop()) }
                : {}),
        });
        res.json({ url: signedUrl });
    } catch (err) {
        console.error('[Admin] signed-url error:', err);
        res.status(500).json({ error: 'Failed to generate signed URL: ' + err.message });
    }
});

// Safety settings for image generation
const SAFETY_SETTINGS_BLOCK_NONE = [
    { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' },
    { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' },
    { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' },
    { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
];

const avatarModelConfig = ({ modelId, aspectRatio, attempt = 1 }) => {
    const cfg = {
        responseModalities: ['IMAGE', 'TEXT'],
        imageConfig: {
            aspectRatio: aspectRatio || '16:9',
            imageSize: '1K',
        },
        safetySettings: SAFETY_SETTINGS_BLOCK_NONE,
    };
    if (isNanoBanana3(modelId)) {
        // Nano Banana 3 defaults to HIGH thinking if unset (slower) and rejects
        // temperature/topP/topK/seed. MEDIUM is the recommended production default.
        cfg.thinkingConfig = { thinkingLevel: 'MEDIUM', includeThoughts: false };
    } else if (isNanoBanana21(modelId)) {
        // Nano Banana 2.1 rejects temperature/topP/topK/seed and defaults to
        // includeThoughts: true, which can emit draft thought images ahead of
        // the final render.
        cfg.thinkingConfig = { includeThoughts: false };
    } else {
        // Nudge later attempts on legacy image models so a re-roll is not identical.
        cfg.temperature = 0.5 + (attempt - 1) * 0.15;
    }
    return cfg;
};

const extractGeneratedImagePart = (response) => {
    const parts = response?.candidates?.[0]?.content?.parts || [];
    const finalImages = parts.filter((p) => p?.inlineData && !p.thought);
    if (finalImages.length) return finalImages[finalImages.length - 1];
    const anyImages = parts.filter((p) => p?.inlineData);
    return anyImages.length ? anyImages[anyImages.length - 1] : null;
};

/**
 * Call Nano Banana 3 directly on the Vertex AI global REST endpoint when native
 * RGBA transparency (`imageConfig.background = "TRANSPARENT"`) is requested.
 *
 * `@google/genai@1.33.0` strips unknown fields inside `imageConfig` (including
 * `background`) before sending the payload, so native transparent PNG cutouts
 * bypass the SDK serializer via the official Vertex AI global REST endpoint.
 */
const callNanoBanana3GenerateContent = async ({ modelId, parts, aspectRatio, transparent = false }) => {
    if (!GCP_PROJECT_ID) {
        throw new Error('GCP_PROJECT_ID / GOOGLE_CLOUD_PROJECT environment variable is not set.');
    }
    const token = await getAccessToken();
    const url = `https://aiplatform.googleapis.com/v1beta1/projects/${GCP_PROJECT_ID}`
        + `/locations/global/publishers/google/models/${encodeURIComponent(modelId)}:generateContent`;
    const body = {
        contents: [{ role: 'user', parts }],
        generationConfig: {
            responseModalities: ['IMAGE', 'TEXT'],
            thinkingConfig: { thinkingLevel: 'MEDIUM', includeThoughts: false },
            imageConfig: {
                aspectRatio: aspectRatio || '16:9',
                imageSize: '1K',
                ...(transparent ? { background: 'TRANSPARENT' } : {}),
            },
        },
        safetySettings: SAFETY_SETTINGS_BLOCK_NONE,
    };
    const resp = await fetch(url, {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify(body),
    });
    const text = await resp.text();
    if (!resp.ok) {
        throw new Error(`Vertex AI image generateContent ${resp.status}: ${text.slice(0, 600)}`);
    }
    try {
        return JSON.parse(text);
    } catch {
        throw new Error(`Vertex AI image generateContent returned non-JSON: ${text.slice(0, 300)}`);
    }
};

/**
 * Generate an avatar or mood start-frame image, using Nano Banana 3's native
 * `TRANSPARENT` background mode when cutout is enabled on NB3 and falling back
 * to the standard `@google/genai` SDK call otherwise.
 */
const generateCutoutAwareImage = async ({
    ai,
    modelId,
    parts,
    aspectRatio,
    attempt = 1,
    transparent = false,
}) => {
    if (transparent && isNanoBanana3(modelId)) {
        return callNanoBanana3GenerateContent({ modelId, parts, aspectRatio, transparent: true });
    }
    return ai.models.generateContent({
        model: modelId,
        contents: [{ role: 'user', parts }],
        config: avatarModelConfig({ modelId, aspectRatio, attempt }),
    });
};

/**
 * Verify that a cutout-mode image actually has a usable background to key out:
 * - On Nano Banana 3 (`expectTransparent: true`), checks for >= 20% transparent
 *   alpha pixels (with a defensive fallback check for chroma-key green).
 * - On legacy image models, checks for >= 20% chroma-key green pixels.
 */
const validateCutoutImage = async (buffer, { expectTransparent = false } = {}) => {
    if (expectTransparent) {
        const alphaCheck = await measureTransparentImage(buffer);
        if (alphaCheck.isTransparent) {
            return { ok: true, fraction: alphaCheck.fraction, mode: 'transparent' };
        }
        const greenCheck = await measureGreenScreenImage(buffer);
        if (greenCheck.isGreenScreen) {
            return { ok: true, fraction: greenCheck.fraction, mode: 'green-screen' };
        }
        return { ok: false, fraction: alphaCheck.fraction, mode: 'transparent' };
    }
    const greenCheck = await measureGreenScreenImage(buffer);
    return { ok: greenCheck.isGreenScreen, fraction: greenCheck.fraction, mode: 'green-screen' };
};

/**
 * Shared two-sided speech budget gate (used by both Interactive Studio and
 * Autopilot). Checks word + syllable + CJK density per shot and runs up to 2
 * fast LOW-thinking rewrite passes on ONLY violating shots so clips neither
 * cut off mid-sentence nor finish too early with silent stalls/repeats.
 */
const runDialogueFitGate = async (ai, segments, pacing = 'Normal', logTag = '[Script]') => {
    let fitted = segments;
    for (let pass = 1; pass <= 2; pass += 1) {
        const fit = checkDialogueFit(fitted, pacing);
        if (fit.ok) break;
        console.log(
            `${logTag} dialogue outside target range (pass ${pass}): `
            + fit.violations.map((v) => `shot ${v.id}: ${v.reason}`).join('; ')
        );
        try {
            const tightenResp = await ai.models.generateContent({
                model: GEMINI_SCRIPT_MODEL,
                contents: [{ role: 'user', parts: [{ text: buildTightenDialoguePrompt(fitted, fit.violations, pacing) }] }],
                config: {
                    ...scriptThinkingConfig(GEMINI_SCRIPT_MODEL, 'LOW'),
                    systemInstruction: 'You adjust spoken video dialogue to land strictly inside the target min-max word and syllable budget (neither cut off nor leaving silent stalls) while keeping the exact emotional mood and call to action. Return JSON only.',
                    responseMimeType: 'application/json',
                    responseSchema: {
                        type: Type.ARRAY,
                        items: {
                            type: Type.OBJECT,
                            properties: {
                                id: { type: Type.INTEGER },
                                dialogue: { type: Type.STRING },
                            },
                            required: ['id', 'dialogue'],
                        },
                    },
                },
            });
            const rewrites = JSON.parse(tightenResp.text || '[]');
            if (Array.isArray(rewrites) && rewrites.length) {
                const byId = new Map(rewrites.map((r) => [Number(r.id), String(r.dialogue || '').trim()]));
                fitted = fitted.map((seg) => {
                    const next = byId.get(seg.id);
                    return next ? { ...seg, dialogue: next.slice(0, 1000) } : seg;
                });
            }
        } catch (tightenErr) {
            console.warn(`${logTag} dialogue tightening failed:`, tightenErr.message);
            break;
        }
    }
    return fitted;
};

// POST /api/gemini/generate-script
// Body: { prompt?: string, gameInfo?: object, avatarPrompt?: string, inlineData?: { data: string, mimeType: string }, videoMimeType?: string, searchGrounding?: boolean, gameUrl?: string }
apiRouter.post('/gemini/generate-script', async (req, res) => {
    const { prompt, gameInfo, avatarPrompt, inlineData, videoMimeType, searchGrounding, gameUrl } = req.body;
    if (!prompt && !gameInfo) return res.status(400).json({ error: 'prompt or gameInfo is required' });

    try {
        const ai = getVertexAIGlobalClient();
        const isVeoPrimary = !isInteractionsModel(VIDEO_MODEL_DEFAULT);
        const maxShot = AUTOPILOT_MAX_CLIP_SECONDS;
        const minShot = isVeoPrimary ? 4 : 3;
        const step = isVeoPrimary ? 2 : 1;

        let effectivePrompt = prompt || '';
        let shotPlan = null;
        let targetSeconds = null;
        let pacing = 'Normal';
        let gamingDevice = '';
        let resolvedAvatarPrompt = String(avatarPrompt || '');
        let useSearchGrounding = Boolean(searchGrounding);

        if (gameInfo && typeof gameInfo === 'object') {
            pacing = ['Slow', 'Normal', 'Fast'].includes(gameInfo.dialoguePacking)
                ? gameInfo.dialoguePacking
                : 'Normal';
            const toneMode = TONE_MODES.includes(gameInfo.toneMode) ? gameInfo.toneMode : 'auto';
            gamingDevice = String(gameInfo.gamingDevice || 'PC');
            useSearchGrounding = Boolean(gameInfo.searchGrounding ?? searchGrounding);
            const videoSecs = Number(gameInfo.videoDurationSeconds) || 0;
            const plannedDurations = videoSecs > 0
                ? planShotDurations(videoSecs, { maxShot, minShot, step })
                : (isVeoPrimary ? [8, 6] : [Math.min(10, maxShot)]);
            shotPlan = buildShotPlan(plannedDurations, pacing);
            targetSeconds = plannedDurations.reduce((a, b) => a + b, 0);

            effectivePrompt = buildAutopilotScriptPrompt({
                brief: {
                    gameTitle: String(gameInfo.title || 'Game'),
                    gameUrl: String(gameInfo.url || gameUrl || ''),
                    cta: String(gameInfo.cta || ''),
                    additionalInstructions: String(gameInfo.additionalInstructions || ''),
                    searchGrounding: useSearchGrounding,
                },
                spec: {
                    gamingDevice,
                    dialoguePacing: pacing,
                    toneMode,
                    avatarPrompt: resolvedAvatarPrompt,
                    layoutType: gameInfo.layoutType || 'classic-pip',
                },
                shotPlan,
                angleIdx: 0,
            });
            console.log(
                `[Studio] generate-script planned ${plannedDurations.join('+')}s = ${targetSeconds}s `
                + `(video=${videoSecs ? videoSecs.toFixed(1) + 's' : 'unknown'}, pacing=${pacing}, tone=${toneMode})`
            );
        }

        const parts = [{ text: effectivePrompt }];
        if (inlineData) parts.push({ inlineData });

        const response = await ai.models.generateContent({
            model: GEMINI_SCRIPT_MODEL,
            contents: [{ role: 'user', parts }],
            config: {
                ...scriptThinkingConfig(GEMINI_SCRIPT_MODEL, 'MEDIUM'),
                systemInstruction: 'You are an expert gaming ad scriptwriter and emotional director. '
                    + 'Strictly follow the exact shot schedule, word and syllable limits, emotional matching, '
                    + 'and anti-hallucination visual rules.',
                responseMimeType: 'application/json',
                responseSchema: {
                    type: Type.ARRAY,
                    items: {
                        type: Type.OBJECT,
                        properties: {
                            id: { type: Type.INTEGER },
                            startTime: { type: Type.STRING },
                            endTime: { type: Type.STRING },
                            duration: { type: Type.INTEGER },
                            sceneMood: { type: Type.STRING, enum: SCENE_MOODS },
                            vocalTone: { type: Type.STRING },
                            facialExpression: { type: Type.STRING },
                            prompt: { type: Type.STRING },
                            dialogue: { type: Type.STRING },
                        },
                        required: gameInfo
                            ? ['id', 'startTime', 'endTime', 'duration', 'sceneMood', 'vocalTone', 'facialExpression', 'prompt', 'dialogue']
                            : ['id', 'startTime', 'endTime', 'duration', 'prompt', 'dialogue'],
                    },
                },
                tools: useSearchGrounding ? [{ googleSearch: {} }] : undefined,
            },
        });

        const rawSegments = JSON.parse(response.text || '[]');
        let validatedSegments = normalizeScriptSegments(rawSegments, {
            shotPlan,
            targetSeconds,
            minShot,
            maxShot,
            step,
            gamingDevice,
            avatarPrompt: resolvedAvatarPrompt,
        });
        if (!validatedSegments.length) {
            return res.status(500).json({ error: 'Script model returned no usable shots.' });
        }

        // Run the exact same two-sided speech budget gate as Autopilot when
        // structured gameInfo is supplied (so clips never cut off or stall).
        if (gameInfo) {
            validatedSegments = await runDialogueFitGate(ai, validatedSegments, pacing, '[Studio]');
        }

        const fullText = formatScriptFullText(validatedSegments);

        const groundingUrls = [];
        if (response.candidates?.[0]?.groundingMetadata?.groundingChunks) {
            response.candidates[0].groundingMetadata.groundingChunks.forEach(chunk => {
                if (chunk.web?.uri) groundingUrls.push(chunk.web.uri);
            });
        }

        res.json({ fullText, segments: validatedSegments, groundingUrls, inlineData: inlineData || null, model: GEMINI_SCRIPT_MODEL });
    } catch (err) {
        console.error('[Gemini] generate-script error:', err);
        res.status(500).json({ error: err.message });
    }
});

// POST /api/gemini/analyze-script
// Body: { prompt: string, gamingDevice?: string, avatarPrompt?: string }
apiRouter.post('/gemini/analyze-script', async (req, res) => {
    const { prompt, gamingDevice, avatarPrompt } = req.body;
    if (!prompt) return res.status(400).json({ error: 'prompt is required' });

    try {
        const ai = getVertexAIGlobalClient();
        const isVeoPrimary = !isInteractionsModel(VIDEO_MODEL_DEFAULT);
        const maxShot = AUTOPILOT_MAX_CLIP_SECONDS;
        const minShot = isVeoPrimary ? 4 : 3;
        const step = isVeoPrimary ? 2 : 1;

        const response = await ai.models.generateContent({
            model: GEMINI_SCRIPT_MODEL,
            contents: prompt,
            config: {
                ...scriptThinkingConfig(GEMINI_SCRIPT_MODEL, 'MEDIUM'),
                responseMimeType: 'application/json',
                responseSchema: {
                    type: Type.ARRAY,
                    items: {
                        type: Type.OBJECT,
                        properties: {
                            id: { type: Type.INTEGER },
                            startTime: { type: Type.STRING },
                            endTime: { type: Type.STRING },
                            duration: { type: Type.INTEGER },
                            sceneMood: { type: Type.STRING, enum: SCENE_MOODS },
                            vocalTone: { type: Type.STRING },
                            facialExpression: { type: Type.STRING },
                            prompt: { type: Type.STRING },
                            dialogue: { type: Type.STRING },
                        },
                        required: ['id', 'startTime', 'endTime', 'duration', 'prompt', 'dialogue'],
                    },
                },
            },
        });

        const rawSegments = JSON.parse(response.text || '[]');
        const validatedSegments = normalizeScriptSegments(rawSegments, {
            minShot,
            maxShot,
            step,
            gamingDevice: gamingDevice || '',
            avatarPrompt: avatarPrompt || '',
        });

        res.json(validatedSegments);
    } catch (err) {
        console.error('[Gemini] analyze-script error:', err);
        res.status(500).json({ error: err.message });
    }
});

// POST /api/gemini/generate-avatar
// Body: { prompt?: string, avatarSpec?: { appearance, setting, gamingDevice, removeBackground, hasReference }, model?: string, aspectRatio?: string, referenceImageData?: string, referenceImageMime?: string, removeBackground?: boolean }
// How many times to re-roll an avatar that came back without a usable green
// screen. The model does not reliably honour the instruction, and an avatar with a
// real background would be punched full of holes by the key — so this is checked
// before the image is ever stored or shown.
const GREENSCREEN_RETRIES = Number(process.env.GREENSCREEN_RETRIES ?? 2);

apiRouter.post('/gemini/generate-avatar', async (req, res) => {
    const { prompt, avatarSpec, model, aspectRatio, referenceImageData, referenceImageMime, removeBackground } = req.body;
    if (!prompt && !avatarSpec) return res.status(400).json({ error: 'prompt or avatarSpec is required' });

    try {
        const ai = getVertexAIGlobalClient();   // Image model requires global endpoint
        const resolvedModel = model || AVATAR_IMAGE_MODEL;
        const effectiveRemoveBg = Boolean(avatarSpec?.removeBackground ?? removeBackground);
        const useNativeTransparent = effectiveRemoveBg && isNanoBanana3(resolvedModel);
        console.log(
            `[Gemini] Avatar model: ${resolvedModel} (global endpoint, unified=${Boolean(avatarSpec)}, `
            + `cutout=${effectiveRemoveBg}, transparentNative=${useNativeTransparent})`
        );

        // Background removal needs either a genuine transparent RGBA cutout
        // (Nano Banana 3 native `background: "TRANSPARENT"`) or a clean green
        // screen on legacy image models — verified before storing or returning.
        let chosen = null;
        let chosenCutoutCheck = null;
        let bestFallback = null;
        const attempts = effectiveRemoveBg ? 1 + GREENSCREEN_RETRIES : 1;
        for (let attempt = 1; attempt <= attempts; attempt += 1) {
            let attemptPrompt;
            if (avatarSpec && typeof avatarSpec === 'object') {
                const combinedDesc = effectiveRemoveBg
                    ? String(avatarSpec.appearance || '').trim()
                    : [avatarSpec.appearance, avatarSpec.setting]
                        .map((s) => String(s || '').trim())
                        .filter(Boolean)
                        .join('. ');
                attemptPrompt = buildAvatarPrompt({
                    userPrompt: combinedDesc || String(prompt || ''),
                    gamingDevice: avatarSpec.gamingDevice || '',
                    removeBackground: effectiveRemoveBg,
                    transparentNative: useNativeTransparent,
                    hasReference: Boolean(avatarSpec.hasReference || referenceImageData),
                    retryAttempt: attempt - 1,
                });
            } else {
                const retryEmphasis = effectiveRemoveBg && attempt > 1
                    ? (useNativeTransparent
                        ? '\n\nRETRY EMPHASIS: Render ONLY the person cleanly isolated on a 100% transparent background (alpha = 0). Remove all room details, walls, furniture, solid backdrops, and shadows.'
                        : '\n\nRETRY EMPHASIS: Fill 100% of the background behind the person with flat, solid, evenly lit chroma-key green (#00FF00). Remove all furniture, walls, lighting gradients, and shadows.')
                    : '';
                attemptPrompt = `${prompt}${retryEmphasis}`;
            }

            const parts = [{ text: attemptPrompt }];
            if (referenceImageData) {
                parts.push({ inlineData: { mimeType: referenceImageMime || 'image/png', data: referenceImageData } });
            }

            const response = await generateCutoutAwareImage({
                ai,
                modelId: resolvedModel,
                parts,
                aspectRatio,
                attempt,
                transparent: useNativeTransparent,
            });

            const part = extractGeneratedImagePart(response);
            if (!part) continue;

            if (!effectiveRemoveBg) { chosen = part; break; }

            let cutoutCheck = null;
            try {
                cutoutCheck = await validateCutoutImage(
                    Buffer.from(part.inlineData.data, 'base64'),
                    { expectTransparent: useNativeTransparent }
                );
            } catch (err) {
                console.warn('[Avatar] cutout verification failed:', err.message);
                cutoutCheck = null;
            }
            if (!cutoutCheck || cutoutCheck.ok) {
                chosen = part;
                chosenCutoutCheck = cutoutCheck;
                if (cutoutCheck) {
                    console.log(
                        `[Avatar] cutout verified (${cutoutCheck.mode}, `
                        + `${(cutoutCheck.fraction * 100).toFixed(1)}% background) on attempt ${attempt}/${attempts}`
                    );
                }
                break;
            }
            console.warn(
                `[Avatar] attempt ${attempt}/${attempts}: only `
                + `${(cutoutCheck.fraction * 100).toFixed(1)}% ${cutoutCheck.mode === 'transparent' ? 'transparent' : 'green'}, re-rolling`
            );
            // Track the candidate with the highest background fraction so the
            // fallback image and its cutout status always stay paired.
            if (!bestFallback || cutoutCheck.fraction > (bestFallback.cutoutCheck?.fraction ?? -1)) {
                bestFallback = { part, cutoutCheck };
            }
        }

        if (!chosen && bestFallback) {
            chosen = bestFallback.part;
            chosenCutoutCheck = bestFallback.cutoutCheck;
        }

        if (chosen) {
            const outMime = chosen.inlineData.mimeType || (useNativeTransparent ? 'image/png' : 'image/jpeg');
            const imageData = `data:${outMime};base64,${chosen.inlineData.data}`;
            // Persist it: a generated avatar cannot be reproduced, and without a
            // durable copy a restored project has no streamer and the Studio tab
            // stays locked.
            const gcsUri = await uploadImageToBucket({
                base64: chosen.inlineData.data,
                mimeType: outMime,
                label: 'avatar',
            });
            return res.json({
                imageData,
                gcsUri,
                ...(effectiveRemoveBg ? {
                    greenScreen: chosenCutoutCheck
                        ? { ok: chosenCutoutCheck.ok, fraction: chosenCutoutCheck.fraction, mode: chosenCutoutCheck.mode }
                        : null,
                } : {}),
            });
        }
        res.status(500).json({ error: 'No image generated in response' });
    } catch (err) {
        console.error('[Gemini] generate-avatar error:', err);
        res.status(500).json({ error: err.message });
    }
});

// POST /api/gemini/mood-start-frame
// Body: { avatarGcsUri?: string, avatarBase64?: string, avatarPrompt?: string, gamingDevice?: string, aspectRatio?: string, removeBackground?: boolean }
// Generates a same-person serious/concerned start frame via Nano Banana 3 for
// empathetic/tragic/urgent shots in Interactive Studio (matching Autopilot v1.8).
apiRouter.post('/gemini/mood-start-frame', async (req, res) => {
    const { avatarGcsUri, avatarBase64, avatarPrompt, gamingDevice, aspectRatio, removeBackground } = req.body || {};
    if (!avatarGcsUri && !avatarBase64) {
        return res.status(400).json({ error: 'avatarGcsUri or avatarBase64 is required' });
    }

    try {
        let base64;
        let mimeType;
        if (avatarGcsUri) {
            const parsed = parseOwnBucketUri(avatarGcsUri, GCS_BUCKET_NAME);
            if (!parsed.ok) {
                return res.status(403).json({ error: 'avatarGcsUri is outside the configured application bucket.' });
            }
            base64 = await gcsObjectToBase64(avatarGcsUri);
            mimeType = imageMimeFromUri(avatarGcsUri);
        } else {
            const parsedImg = parseDataUrlImage(avatarBase64);
            base64 = parsedImg.base64;
            mimeType = parsedImg.mimeType;
        }

        const ai = getVertexAIGlobalClient();
        const ratio = aspectRatio === '9:16' ? '9:16' : '16:9';
        const effectiveRemoveBg = Boolean(removeBackground);
        const useNativeTransparent = effectiveRemoveBg && isNanoBanana3(AVATAR_IMAGE_MODEL);
        const attempts = effectiveRemoveBg ? 1 + GREENSCREEN_RETRIES : 1;
        let chosen = null;
        let bestFallback = null;

        for (let attempt = 1; attempt <= attempts; attempt += 1) {
            const promptText = buildMoodStartFramePrompt({
                userPrompt: String(avatarPrompt || ''),
                gamingDevice: String(gamingDevice || ''),
                removeBackground: effectiveRemoveBg,
                transparentNative: useNativeTransparent,
                retryAttempt: attempt - 1,
            });
            const response = await generateCutoutAwareImage({
                ai,
                modelId: AVATAR_IMAGE_MODEL,
                parts: [
                    { text: promptText },
                    { inlineData: { mimeType, data: base64 } },
                ],
                aspectRatio: ratio,
                attempt,
                transparent: useNativeTransparent,
            });
            const part = extractGeneratedImagePart(response);
            if (!part) continue;
            if (!effectiveRemoveBg) { chosen = part; break; }

            let cutoutCheck = null;
            try {
                cutoutCheck = await validateCutoutImage(
                    Buffer.from(part.inlineData.data, 'base64'),
                    { expectTransparent: useNativeTransparent }
                );
            } catch (err) {
                console.warn('[Studio] mood start frame cutout check failed:', err.message);
            }
            if (!cutoutCheck || cutoutCheck.ok) {
                chosen = part;
                break;
            }
            if (!bestFallback || cutoutCheck.fraction > (bestFallback.cutoutCheck?.fraction ?? -1)) {
                bestFallback = { part, cutoutCheck };
            }
        }

        if (!chosen && bestFallback) chosen = bestFallback.part;
        if (!chosen) return res.status(500).json({ error: 'Mood start frame generation returned no image' });

        const outMime = chosen.inlineData.mimeType || (useNativeTransparent ? 'image/png' : 'image/jpeg');
        const imageData = `data:${outMime};base64,${chosen.inlineData.data}`;
        const gcsUri = await uploadImageToBucket({
            base64: chosen.inlineData.data,
            mimeType: outMime,
            label: 'studio-mood-serious',
        });

        recordGenerationLog({
            userEmail: req.userEmail || null,
            userId: req.userEmail || req.headers['x-gh-user-id'] || 'unknown',
            type: 'image',
            model: AVATAR_IMAGE_MODEL,
            status: 'success',
            meta: { source: 'studio-mood', aspectRatio: ratio, gcsUri },
        }).catch(() => {});

        return res.json({ imageData, gcsUri });
    } catch (err) {
        console.error('[Gemini] mood-start-frame error:', err);
        return res.status(500).json({ error: err.message });
    }
});

/**
 * Start an image-to-video interaction on a Gemini Omni model. Returns the
 * interaction id, or throws. Quota errors are recognisable via err.isQuota.
 */
const startOmniInteraction = async ({ modelId, prompt, frameUri, ratio, secs, resolution }) => {
    let outResolution = OMNI_ALLOWED_RESOLUTIONS.includes(resolution) ? resolution : '720p';
    if (OMNI_720P_ONLY_MODELS.includes(modelId)) outResolution = '720p';

    const body = {
        model: modelId,
        // Asynchronous: the interaction is retained for 14 days and read back by
        // id. NOTE: the docs show `background` inside input[0], but the API
        // rejects that (400 invalid_request Unknown parameter 'background' at
        // 'input[0]'). It has to be top-level. Verified against the live API.
        background: true,
        input: [
            { type: 'text', text: prompt },
            { type: 'image', uri: frameUri, mime_type: imageMimeFromUri(frameUri) },
        ],
        response_format: [{
            type: 'video',
            delivery: 'uri',
            gcs_uri: `gs://${GCS_BUCKET_NAME}/videos/`,
            aspect_ratio: ratio,
            resolution: outResolution,
            duration: `${secs}s`,
        }],
        generation_config: { video_config: { task: 'image_to_video' } },
    };

    console.log(`[Omni] interactions request — model=${modelId} ratio=${ratio} res=${outResolution} duration=${secs}s frame=${frameUri}`);
    try {
        const interaction = await callInteractions('', body);
        if (!interaction?.id) {
            throw new Error('Interactions API did not return an interaction id: ' + JSON.stringify(interaction).slice(0, 300));
        }
        return interaction.id;
    } catch (err) {
        if (/too_many_requests|Quota exceeded/i.test(err.message)) err.isQuota = true;
        throw err;
    }
};

/**
 * Start a native video-extension interaction on Gemini Omni 1.2 Flash
 * (`task: 'extend'`, 3–10 s extension concatenated onto the input video).
 *
 * NOTE: Verified against the live Interactions API — `aspect_ratio` MUST NOT
 * be set in `response_format` for `extend` tasks (inherited from input video).
 */
const startOmniExtendInteraction = async ({ modelId, prompt, prevVideoUri, secs }) => {
    const extSecs = Math.min(10, Math.max(3, Math.round(Number(secs) || 8)));
    const body = {
        model: modelId,
        background: true,
        input: [
            { type: 'text', text: prompt },
            { type: 'video', uri: prevVideoUri, mime_type: 'video/mp4' },
        ],
        response_format: [{
            type: 'video',
            delivery: 'uri',
            gcs_uri: `gs://${GCS_BUCKET_NAME}/videos/`,
            duration: `${extSecs}s`,
        }],
        generation_config: { video_config: { task: 'extend' } },
    };

    console.log(`[Omni] extend request — model=${modelId} duration=${extSecs}s from=${prevVideoUri}`);
    try {
        const interaction = await callInteractions('', body);
        if (!interaction?.id) {
            throw new Error('Interactions API (extend) did not return an interaction id: ' + JSON.stringify(interaction).slice(0, 300));
        }
        return interaction.id;
    } catch (err) {
        if (/too_many_requests|Quota exceeded/i.test(err.message)) err.isQuota = true;
        throw err;
    }
};

/** Start a Veo long-running video generation. Returns the operation name. */
const startVeoOperation = async ({ modelId, prompt, imageBase64, imageMimeType = 'image/png', ratio, durationSeconds }) => {
    const ai = getVeoClient();  // Veo is only available in us-central1
    const operation = await ai.models.generateVideos({
        model: modelId,
        prompt,
        image: { imageBytes: imageBase64, mimeType: imageMimeType },
        config: {
            numberOfVideos: 1,
            resolution: '720p',
            aspectRatio: ratio,
            durationSeconds: durationSeconds || 6,
            personGeneration: 'allow_adult',
        },
    });
    if (!operation?.name) throw new Error('Veo did not return an operation name');
    return operation.name;
};

// ── Content-blocked retry / Veo fallback plumbing ──────────────────────────
//
// The Interactions API only reveals a content_blocked failure at POLL time, by
// which point the poll request no longer has the prompt or the start frame. So
// the generation context is persisted (Datastore, keyed by the handle) when the
// job starts, and the poll endpoint looks it up to resubmit. Cloud Run runs
// multiple instances, so an in-memory map would not survive a poll landing on a
// different instance — Datastore is the safe store.
const VIDEO_JOB_KIND = 'VideoJob';
// The RAI filter is non-deterministic, so a retry on Omni often passes.
// Default 2 retries (3 total attempts) before Veo fallback (for <= 8s clips).
const VIDEO_BLOCK_RETRIES = Number(process.env.VIDEO_BLOCK_RETRIES ?? 2);

const saveVideoJob = async (handle, ctx) => {
    const db = getDb();
    if (!db) return; // best-effort; without it, retry/QC state just won't persist
    try {
        await db.save({
            key: db.key([VIDEO_JOB_KIND, handle]),
            data: serializeVideoJobContext(ctx),
            excludeFromIndexes: VIDEO_JOB_UNINDEXED_FIELDS,
        });
    } catch (err) {
        console.warn('[VideoJob] save failed (retry/QC disabled for this job):', err.message);
    }
};

const loadVideoJob = async (handle) => {
    const db = getDb();
    if (!db) return null;
    try {
        const [entity] = await db.get(db.key([VIDEO_JOB_KIND, handle]));
        return hydrateVideoJobContext(entity);
    } catch (err) {
        console.warn('[VideoJob] load failed:', err.message);
        return null;
    }
};

/**
 * Construct the video prompt for a Studio VideoJob context. When a structured
 * `segment` is present, builds the exact same unified prompt Autopilot uses;
 * legacy callers without `segment` keep their raw `ctx.prompt`.
 */
const buildStudioPromptForContext = (ctx, { softened = false, isExtension = ctx.isExtension } = {}) => {
    if (ctx.segment) {
        return buildClipVideoPrompt({
            segment: ctx.segment,
            gamingDevice: ctx.gamingDevice || '',
            avatarPrompt: ctx.avatarPrompt || '',
            toneMode: ctx.toneMode || 'auto',
            removeBackground: Boolean(ctx.removeBackground),
            softened: Boolean(softened),
            isExtension: Boolean(isExtension),
            qcFeedback: Array.isArray(ctx.qcFeedback) ? ctx.qcFeedback : [],
        });
    }
    if (ctx.removeBackground && ctx.prompt && !/#00FF00|chroma-key/i.test(ctx.prompt)) {
        return `${ctx.prompt}\nPreserve the exact flat, uniform pure chroma-key green (#00FF00) background from the start frame with zero background scenery, gradients, or shadows.`;
    }
    return ctx.prompt;
};

/** Download a gs:// object as a raw Buffer. */
const gcsObjectToBuffer = async (gcsUri) => {
    const withoutScheme = gcsUri.slice(5);
    const slashIdx = withoutScheme.indexOf('/');
    const bucketName = withoutScheme.slice(0, slashIdx);
    const objectName = withoutScheme.slice(slashIdx + 1);
    const [buf] = await getStorage().bucket(bucketName).file(objectName).download();
    return buf;
};

/** Download a gs:// object and return its base64 (for Veo's inline image input). */
const gcsObjectToBase64 = async (gcsUri) => (await gcsObjectToBuffer(gcsUri)).toString('base64');

/**
 * Start a video generation and persist its context for retry. Walks the Omni
 * chain (primary → fallback), then Veo on quota exhaustion. Returns
 * { operationName, api, model, fallback }.
 */
const beginVideoJob = async (ctx) => {
    const { prompt, frameUri, ratio, secs, wantedResolution } = ctx;

    const chain = [ctx.primaryModel || VIDEO_MODEL_DEFAULT];
    if (VIDEO_MODEL_FALLBACK && VIDEO_MODEL_FALLBACK !== chain[0] && isInteractionsModel(VIDEO_MODEL_FALLBACK)) {
        chain.push(VIDEO_MODEL_FALLBACK);
    }

    let interactionId = null;
    let usedModel = null;
    let lastQuotaErr = null;
    for (const candidate of chain) {
        try {
            const candidateSecs = Math.min(maxDurationForVideoModel(candidate), Math.max(3, secs));
            interactionId = await startOmniInteraction({
                modelId: candidate,
                prompt,
                frameUri,
                ratio,
                secs: candidateSecs,
                resolution: wantedResolution,
            });
            usedModel = candidate;
            break;
        } catch (err) {
            if (err.isQuota) { lastQuotaErr = err; continue; }
            throw err;
        }
    }

    if (interactionId) {
        await saveVideoJob(interactionId, { ...ctx, isExtension: false });
        return { operationName: interactionId, api: 'interactions', model: usedModel, fallback: usedModel !== chain[0] };
    }

    // Every Omni candidate is out of quota → Veo safety net (only for <= 8s clips,
    // since Veo 3.1 only accepts 4/6/8s). Autopilot opts out (noLastResort) because
    // it has to reserve Veo against the batch budget first.
    const effectiveSecs = Number(ctx.durationSeconds || secs) || 8;
    if (VIDEO_MODEL_LAST_RESORT && !ctx.noLastResort && effectiveSecs <= 8) {
        const imageBase64 = ctx.rawImageBase64 || (frameUri ? await gcsObjectToBase64(frameUri) : null);
        if (!imageBase64) throw new Error('No image available for Veo fallback');
        const veoOp = await startVeoOperation({
            modelId: VIDEO_MODEL_LAST_RESORT,
            prompt,
            imageBase64,
            imageMimeType: ctx.imageMimeType || (frameUri ? imageMimeFromUri(frameUri) : 'image/png'),
            ratio,
            durationSeconds: snapVeoDuration(effectiveSecs),
        });
        await saveVideoJob(veoOp, { ...ctx, isExtension: false });
        console.log(`[Veo] quota fallback operation ${veoOp}`);
        return { operationName: veoOp, api: 'veo', model: VIDEO_MODEL_LAST_RESORT, fallback: true };
    }

    const quotaErr = new Error(lastQuotaErr ? lastQuotaErr.message : 'no Omni quota');
    quotaErr.allQuota = true;
    throw quotaErr;
};

/**
 * Start one Interactive Studio clip attempt: tries Omni 1.2 native `extend`
 * when eligible and enabled, transparently falling back to `image_to_video`
 * from `frameUri` if the extend submission fails immediately.
 */
const startStudioClipAttempt = async (ctx) => {
    const primaryModel = ctx.primaryModel || VIDEO_MODEL_DEFAULT;
    const extendCheck = canUseStudioExtend({
        enableExtend: ctx.isExtension,
        prevClipGcsUri: ctx.prevClipGcsUri,
        ownBucket: GCS_BUCKET_NAME,
        modelId: primaryModel,
        secs: ctx.secs,
    });

    if (extendCheck.ok) {
        const extendPrompt = buildStudioPromptForContext(ctx, {
            softened: Boolean(ctx.softened),
            isExtension: true,
        });
        try {
            const interactionId = await startOmniExtendInteraction({
                modelId: primaryModel,
                prompt: extendPrompt,
                prevVideoUri: extendCheck.uri,
                secs: ctx.secs,
            });
            await saveVideoJob(interactionId, {
                ...ctx,
                prompt: extendPrompt,
                isExtension: true,
                prevClipGcsUri: extendCheck.uri,
            });
            return {
                operationName: interactionId,
                api: 'interactions',
                model: primaryModel,
                fallback: false,
                extendedAttempt: true,
            };
        } catch (err) {
            if (!ctx.frameUri) throw err;
            console.warn(`[Studio] Omni extend start failed (${err.message}); falling back to image-to-video`);
        }
    }

    const i2vPrompt = buildStudioPromptForContext(ctx, {
        softened: Boolean(ctx.softened),
        isExtension: false,
    });
    const res = await beginVideoJob({
        ...ctx,
        primaryModel,
        prompt: i2vPrompt,
        isExtension: false,
    });
    return { ...res, extendedAttempt: false };
};

/**
 * Post-process a completed Interactive Studio video handle:
 *  1. If generated via Omni 1.2 `extend`, slice out the new tail with
 *     frame-accurate `-video_track_timescale 90000` (falling back to
 *     `image_to_video` if slicing fails).
 *  2. If Studio QC is enabled, run FFmpeg audio + Gemini 4 multimodal QC,
 *     automatically retrying once (with ~15% cutoff dialogue trim if needed)
 *     and returning the highest-scoring candidate.
 */
const finalizeStudioVideoAttempt = async ({ handle, finalUri, extendedUsed = false }) => {
    const job = await loadVideoJob(handle);
    if (!job) return { done: true, videoUri: finalUri };

    let clipUri = finalUri;
    let wasExtended = false;

    if (extendedUsed && job.isExtension && job.prevClipGcsUri) {
        try {
            clipUri = await sliceExtendedClipToBucket({
                extendedGcsUri: finalUri,
                prevClipGcsUri: job.prevClipGcsUri,
            });
            wasExtended = true;
        } catch (sliceErr) {
            console.warn(`[Studio] Omni extend slice failed (${sliceErr.message}); falling back to image-to-video`);
            if (job.frameUri) {
                try {
                    const fallback = await startStudioClipAttempt({
                        ...job,
                        primaryModel: VIDEO_MODEL_DEFAULT,
                        isExtension: false,
                        blockRetries: 0,
                        softened: false,
                    });
                    return {
                        done: false,
                        operationName: fallback.operationName,
                        statusText: 'Extend slice failed, regenerating from last frame...',
                    };
                } catch (fbErr) {
                    console.error('[Studio] extend slice fallback failed:', fbErr.message);
                }
            }
            const prior = finalizeFromPriorCandidates(job);
            if (prior) return prior;
            return { done: true, error: `Seamless extend failed: ${sliceErr.message}` };
        }
    }

    if (!job.enableQc || !AUTOPILOT_QC_ENABLED || !job.segment) {
        return { done: true, videoUri: clipUri, extended: wasExtended };
    }

    const qc = await runClipQc({
        gcsUri: clipUri,
        segment: job.segment,
        job: {
            spec: {
                gamingDevice: job.gamingDevice,
                avatarPrompt: job.avatarPrompt,
                toneMode: job.toneMode,
                dialoguePacing: job.dialoguePacing,
                removeBackground: Boolean(job.removeBackground),
            },
        },
    });

    console.log(
        `[Studio] clip QC (take ${job.qcAttempt + 1}/${1 + job.maxQcRetries}${wasExtended ? ', extend' : ''}): `
        + `pass=${qc.pass} score=${qc.score} issues=[${qc.issues.join(',')}] ${qc.summary}`
    );

    const outcome = decideStudioQcOutcome({
        job,
        gcsUri: clipUri,
        extended: wasExtended,
        qc,
    });
    if (outcome.action === 'finalize') {
        return outcome.payload;
    }

    const serious = isSeriousMood(job.segment.sceneMood, job.toneMode);
    const qcFeedback = buildQcRetryGuidance({
        issues: qc.issues,
        fixHint: qc.fixHint,
        serious,
    });

    let nextSegment = job.segment;
    if (outcome.needsDialogueTrim) {
        const trimmed = await shortenDialogueForQcRetry({
            segment: nextSegment,
            job: { spec: { dialoguePacing: job.dialoguePacing || 'Normal' } },
            isFinalShot: job.isFinalShot,
        });
        if (trimmed) {
            console.log(`[Studio] QC cutoff trim: "${nextSegment.dialogue}" → "${trimmed}"`);
            nextSegment = { ...nextSegment, dialogue: trimmed };
        }
    }

    try {
        const retry = await startStudioClipAttempt({
            ...job,
            primaryModel: VIDEO_MODEL_DEFAULT,
            segment: nextSegment,
            qcFeedback,
            initialFailedIssues: outcome.initialFailedIssues,
            candidates: outcome.candidates,
            qcAttempt: outcome.nextAttempt,
            blockRetries: 0,
            extendBlockRetries: 0,
            softened: false,
            isExtension: Boolean(job.isExtension && job.prevClipGcsUri && job.secs <= 10),
        });
        return {
            done: false,
            operationName: retry.operationName,
            statusText: `QC retrying (${qc.issues.join(', ')})...`,
        };
    } catch (retryErr) {
        console.warn('[Studio] QC retry launch failed; keeping prior candidate:', retryErr.message);
        const prior = finalizeFromPriorCandidates({
            ...job,
            candidates: outcome.candidates,
            initialFailedIssues: outcome.initialFailedIssues,
        });
        if (prior) return prior;
        return { done: true, videoUri: clipUri, extended: wasExtended };
    }
};

// POST /api/gemini/generate-video
// Body: { prompt?, imageBase64, aspectRatio, durationSeconds, model, resolution, segment?, gamingDevice?, avatarPrompt?, toneMode?, dialoguePacing?, isFinalShot?, prevClipGcsUri?, enableExtend?, enableQc? }
// Returns: { operationName: string, api: 'interactions' | 'veo', model?: string, extendedAttempt?: boolean }
//
// `operationName` is an opaque handle the client hands back to
// /api/gemini/video-operation. For Gemini Omni it is an interaction id; for Veo
// it is a long-running-operation name.
apiRouter.post('/gemini/generate-video', async (req, res) => {
    const {
        prompt, imageBase64, aspectRatio, durationSeconds, model, resolution,
        segment, gamingDevice, avatarPrompt, toneMode, dialoguePacing,
        isFinalShot, prevClipGcsUri, enableExtend, enableQc, removeBackground,
    } = req.body;
    if ((!prompt && !segment) || !imageBase64) {
        return res.status(400).json({ error: 'imageBase64 and either prompt or segment are required' });
    }

    const modelId = model || VIDEO_MODEL_DEFAULT;
    const ratio = aspectRatio === '9:16' ? '9:16' : '16:9';
    // Callers may send either raw base64 or a full data: URL (JPEG or PNG).
    // Preserve the actual MIME type (Nano Banana 3 defaults to image/jpeg, or
    // image/png for native transparent cutouts) and strip the prefix once here.
    const parsedImage = parseDataUrlImage(imageBase64);
    let rawImageBase64 = parsedImage.base64;
    let imageMimeType = parsedImage.mimeType;
    let flattenedCutout = false;
    try {
        const prep = await prepareCutoutStartFrame(Buffer.from(rawImageBase64, 'base64'));
        if (prep.flattened) {
            rawImageBase64 = prep.buffer.toString('base64');
            imageMimeType = 'image/png';
            flattenedCutout = true;
            console.log(
                `[Studio] flattened transparent cutout start frame `
                + `(${(prep.transparentFraction * 100).toFixed(1)}% alpha) onto #00FF00`
            );
        }
    } catch (flatErr) {
        console.warn('[Studio] cutout start-frame flatten skipped:', flatErr.message);
    }
    const effectiveRemoveBg = Boolean(removeBackground || flattenedCutout);

    const normalizedSegment = (segment && typeof segment === 'object') ? {
        id: Number(segment.id) || 1,
        duration: Number(durationSeconds ?? segment.duration) || 8,
        sceneMood: SCENE_MOODS.includes(segment.sceneMood) ? segment.sceneMood : '',
        vocalTone: String(segment.vocalTone || '').trim().slice(0, 200),
        facialExpression: String(segment.facialExpression || '').trim().slice(0, 200),
        prompt: String(segment.prompt || '').trim().slice(0, 1000),
        dialogue: String(segment.dialogue || '').trim().slice(0, 1000),
    } : null;

    const resolvedToneMode = TONE_MODES.includes(toneMode) ? toneMode : 'auto';
    const resolvedPacing = ['Slow', 'Normal', 'Fast'].includes(dialoguePacing) ? dialoguePacing : 'Normal';
    const wantsQc = Boolean(enableQc) && AUTOPILOT_QC_ENABLED && Boolean(normalizedSegment);

    try {
        // ── Gemini Omni via the Interactions API ────────────────────────────
        if (isInteractionsModel(modelId)) {
            if (!GCS_BUCKET_NAME) {
                return res.status(503).json({
                    error: 'GCS_BUCKET_NAME is required for Gemini Omni video generation: '
                         + 'the start frame is passed to the model as a Cloud Storage URI.'
                });
            }

            // Always persist the start frame first: required for image_to_video
            // and serves as an instant fallback if Omni extend is blocked or fails.
            const frameUri = await uploadImageToBucket({
                base64: rawImageBase64,
                mimeType: imageMimeType,
                label: 'startframe',
                prefix: 'frames',
            });
            if (!frameUri) {
                return res.status(500).json({ error: 'Failed to stage the start frame in Cloud Storage.' });
            }

            // Gemini Omni 1.2 Flash accepts 3..15s; legacy Omni 1.1 accepts 3..10s.
            const maxSecs = maxDurationForVideoModel(modelId);
            const secs = Math.min(maxSecs, Math.max(3, Math.round(Number(durationSeconds ?? normalizedSegment?.duration) || 8)));
            const wantedResolution = String(resolution || VIDEO_RESOLUTION_DEFAULT);

            const extendCheck = canUseStudioExtend({
                enableExtend: Boolean(enableExtend),
                prevClipGcsUri,
                ownBucket: GCS_BUCKET_NAME,
                modelId,
                secs,
            });
            if (normalizedSegment) normalizedSegment.duration = secs;

            const jobCtx = {
                primaryModel: modelId,
                prompt: prompt || '',
                frameUri,
                ratio,
                secs,
                wantedResolution,
                durationSeconds: secs,
                rawImageBase64,
                imageMimeType,
                blockRetries: 0,
                isExtension: extendCheck.ok,
                prevClipGcsUri: extendCheck.uri,
                extendBlockRetries: 0,
                enableQc: wantsQc,
                qcAttempt: 0,
                maxQcRetries: wantsQc ? AUTOPILOT_QC_MAX_RETRIES : 0,
                isFinalShot: Boolean(isFinalShot),
                gamingDevice: String(gamingDevice || ''),
                avatarPrompt: String(avatarPrompt || ''),
                toneMode: resolvedToneMode,
                dialoguePacing: resolvedPacing,
                removeBackground: effectiveRemoveBg,
                originalDialogue: normalizedSegment?.dialogue || '',
                segment: normalizedSegment,
                qcFeedback: [],
                initialFailedIssues: [],
                candidates: [],
            };

            try {
                const result = await startStudioClipAttempt(jobCtx);
                if (result.fallback) console.log(`[Omni] started via fallback → ${result.model}`);
                console.log(
                    `[Omni] ${result.api} handle ${result.operationName} `
                    + `(model=${result.model}, extend=${Boolean(result.extendedAttempt)}, qc=${wantsQc})`
                );
                return res.json(result);
            } catch (err) {
                if (err.allQuota) {
                    return res.status(429).json({
                        error: `Gemini Omni quota exceeded in this project. Retry shortly or check Vertex AI `
                             + `quota for ${modelId}. Original error: ${err.message}`
                    });
                }
                throw err;
            }
        }

        // ── Veo via predictLongRunning (reachable via VIDEO_MODEL) ──────────
        const veoSecs = snapVeoDuration(durationSeconds ?? normalizedSegment?.duration);
        if (normalizedSegment) normalizedSegment.duration = veoSecs;
        const veoPrompt = normalizedSegment
            ? buildClipVideoPrompt({
                segment: normalizedSegment,
                gamingDevice: String(gamingDevice || ''),
                avatarPrompt: String(avatarPrompt || ''),
                toneMode: resolvedToneMode,
                removeBackground: effectiveRemoveBg,
                isExtension: false,
            })
            : (effectiveRemoveBg && prompt && !/#00FF00|chroma-key/i.test(prompt)
                ? `${prompt}\nPreserve the exact flat, uniform pure chroma-key green (#00FF00) background from the start frame with zero background scenery, gradients, or shadows.`
                : prompt);

        const veoOperation = await startVeoOperation({
            modelId,
            prompt: veoPrompt,
            imageBase64: rawImageBase64,
            imageMimeType,
            ratio,
            durationSeconds: veoSecs,
        });
        if (wantsQc && GCS_BUCKET_NAME) {
            const frameUri = await uploadImageToBucket({
                base64: rawImageBase64,
                mimeType: imageMimeType,
                label: 'startframe',
                prefix: 'frames',
            });
            await saveVideoJob(veoOperation, {
                primaryModel: modelId,
                prompt: veoPrompt,
                frameUri,
                ratio,
                secs: veoSecs,
                wantedResolution: '720p',
                durationSeconds: veoSecs,
                blockRetries: 0,
                isExtension: false,
                prevClipGcsUri: null,
                enableQc: true,
                qcAttempt: 0,
                maxQcRetries: AUTOPILOT_QC_MAX_RETRIES,
                isFinalShot: Boolean(isFinalShot),
                gamingDevice: String(gamingDevice || ''),
                avatarPrompt: String(avatarPrompt || ''),
                toneMode: resolvedToneMode,
                dialoguePacing: resolvedPacing,
                removeBackground: effectiveRemoveBg,
                originalDialogue: normalizedSegment?.dialogue || '',
                segment: normalizedSegment,
                qcFeedback: [],
                initialFailedIssues: [],
                candidates: [],
            });
        }
        res.json({ operationName: veoOperation, api: 'veo', model: modelId });
    } catch (err) {
        console.error('[Gemini] generate-video error:', err);
        res.status(500).json({ error: err.message });
    }
});

// GET /api/gemini/video-operation?name=xxx
// Returns: { done: bool, videoUri?: string, videoBase64?: string, operationName?: string, statusText?: string, qc?: object, extended?: bool, updatedDialogue?: string, error?: string }
//
// `name` is either a Gemini Omni interaction id or a Veo long-running-operation
// name; they are told apart by whether the value looks like an LRO path.
apiRouter.get('/gemini/video-operation', async (req, res) => {
    const { name } = req.query;
    if (!name) return res.status(400).json({ error: 'name is required' });

    const isVeoOperation = typeof name === 'string' && name.includes('/operations/');

    try {
        // ── Gemini Omni: read the interaction by id ─────────────────────────
        if (!isVeoOperation) {
            // Read with GET. The docs show POST for the retrieval call, but that
            // returns 404 against the live API; GET returns the interaction.
            const interaction = await callInteractions(`/${encodeURIComponent(name)}`, null, 'GET');
            const status = interaction?.status;
            console.log(`[Omni] interaction ${name} status=${status}`);

            if (status === 'in_progress' || status === 'queued' || status === 'pending') {
                return res.json({ done: false });
            }
            if (status && status !== 'completed') {
                // The failure detail lives in a top-level `errors` ARRAY (and is
                // mirrored on the model_output step) — not a singular `error`.
                const failure = extractInteractionError(interaction);
                console.warn(`[Omni] interaction ${name} ${status}: ${failure.code || 'unknown'} — ${failure.message}`);

                const isBlocked = isRaiBlockError(failure.code, failure.message);
                const job = await loadVideoJob(name);

                // 1) Omni Extend recovery: retry extend once with softened prompt on RAI
                //    block, then transparently fall back to image-to-video from frameUri.
                if (job?.isExtension) {
                    try {
                        if (isBlocked && job.extendBlockRetries < 1 && job.prevClipGcsUri) {
                            console.warn(`[Omni] ${name} extend blocked; retrying extend once with softened framing`);
                            const r = await startStudioClipAttempt({
                                ...job,
                                primaryModel: VIDEO_MODEL_DEFAULT,
                                isExtension: true,
                                softened: true,
                                extendBlockRetries: job.extendBlockRetries + 1,
                            });
                            return res.json({ done: false, operationName: r.operationName, statusText: 'Retrying seamless extend...' });
                        }
                        if (job.frameUri) {
                            console.warn(`[Omni] ${name} extend failed (${failure.code || status}); falling back to image-to-video`);
                            const r = await startStudioClipAttempt({
                                ...job,
                                primaryModel: VIDEO_MODEL_DEFAULT,
                                isExtension: false,
                                softened: false,
                                blockRetries: 0,
                            });
                            return res.json({ done: false, operationName: r.operationName, statusText: 'Falling back to frame continuity...' });
                        }
                    } catch (extErr) {
                        console.error('[Omni] extend recovery failed:', extErr.message);
                    }
                }

                // 2) Standard image-to-video RAI recovery: retry Omni up to
                //    VIDEO_BLOCK_RETRIES times (softening framing on retries), then
                //    fall back to Veo 3.1 Fast for <= 8s clips.
                if (isBlocked && job) {
                    try {
                        const retries = job.blockRetries || 0;
                        if (retries < VIDEO_BLOCK_RETRIES) {
                            console.warn(`[Omni] ${name} content_blocked; retry ${retries + 1}/${VIDEO_BLOCK_RETRIES} on Omni`);
                            const r = await startStudioClipAttempt({
                                ...job,
                                primaryModel: VIDEO_MODEL_DEFAULT,
                                isExtension: false,
                                softened: true,
                                blockRetries: retries + 1,
                            });
                            return res.json({ done: false, operationName: r.operationName, statusText: `Retrying safety filter (${retries + 1}/${VIDEO_BLOCK_RETRIES})...` });
                        }
                        const jobSecs = Number(job.durationSeconds || job.secs) || 8;
                        if (VIDEO_MODEL_LAST_RESORT && job.frameUri && jobSecs <= 8) {
                            console.warn(`[Omni] ${name} content_blocked after ${retries} retries; falling back to ${VIDEO_MODEL_LAST_RESORT}`);
                            const imageBase64 = await gcsObjectToBase64(job.frameUri);
                            const rescuePrompt = buildStudioPromptForContext(job, { softened: true, isExtension: false });
                            const veoOp = await startVeoOperation({
                                modelId: VIDEO_MODEL_LAST_RESORT,
                                prompt: rescuePrompt,
                                imageBase64,
                                imageMimeType: imageMimeFromUri(job.frameUri),
                                ratio: job.ratio,
                                durationSeconds: snapVeoDuration(jobSecs),
                            });
                            await saveVideoJob(veoOp, { ...job, prompt: rescuePrompt, isExtension: false, blockRetries: retries });
                            return res.json({ done: false, operationName: veoOp, statusText: 'Switching to safety-net video engine...' });
                        }
                    } catch (retryErr) {
                        console.error('[Omni] content_blocked retry failed:', retryErr.message);
                    }
                }

                // 3) If this was a QC retry and we already have a completed earlier take,
                //    fail-open by returning the best earlier candidate instead of failing.
                const prior = finalizeFromPriorCandidates(job);
                if (prior) {
                    console.warn(`[Studio] ${name} QC retry failed (${failure.code || status}); keeping best prior candidate`);
                    return res.json(prior);
                }

                if (isBlocked) {
                    return res.json({
                        done: true,
                        error: 'Blocked by the Vertex AI safety filter: the generated video was judged to contain '
                             + 'reputational harm to a photorealistic person, and automatic retries did not clear it. '
                             + 'Try regenerating, or soften the shot description (less close-up, less identifiable). '
                             + `Original message: ${failure.message}`,
                    });
                }
                return res.json({ done: true, error: `Video generation ${status}: ${failure.message}` });
            }

            const video = extractInteractionVideo(interaction);
            if (!video) {
                const job = await loadVideoJob(name);
                const prior = finalizeFromPriorCandidates(job);
                if (prior) return res.json(prior);
                const thoughts = extractInteractionThoughts(interaction);
                return res.json({
                    done: true,
                    error: 'The model returned no video. This is usually a safety filter or an unsupported prompt.'
                         + (thoughts ? ` Model notes: ${thoughts}` : ''),
                });
            }

            // response_format.gcs_uri points at our own bucket, so a returned URI
            // normally needs no copy. Copy only if it landed somewhere else.
            if (video.uri) {
                let finalUri = video.uri;
                if (GCS_BUCKET_NAME && !finalUri.startsWith(`gs://${GCS_BUCKET_NAME}/`)) {
                    try {
                        finalUri = await copyVideoToBucket(finalUri);
                    } catch (copyErr) {
                        console.error('[GCS] Copy to customer bucket failed, using original URI:', copyErr.message);
                    }
                }
                const payload = await finalizeStudioVideoAttempt({ handle: name, finalUri, extendedUsed: true });
                return res.json(payload);
            }

            // Inline bytes (no gcs_uri honoured): persist, else hand back base64.
            if (GCS_BUCKET_NAME) {
                try {
                    const objectName = `videos/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp4`;
                    await getStorage().bucket(GCS_BUCKET_NAME).file(objectName)
                        .save(Buffer.from(video.data, 'base64'), { contentType: 'video/mp4', resumable: false });
                    const uri = `gs://${GCS_BUCKET_NAME}/${objectName}`;
                    console.log(`[Omni] inline video uploaded to ${uri}`);
                    const payload = await finalizeStudioVideoAttempt({ handle: name, finalUri: uri, extendedUsed: true });
                    return res.json(payload);
                } catch (uploadErr) {
                    console.error('[GCS] Failed to upload inline video bytes:', uploadErr.message);
                }
            }
            return res.json({ done: true, videoBase64: `data:${video.mimeType};base64,${video.data}` });
        }

        // ── Veo: poll via fetchPredictOperation ─────────────────────────────
        const token = await getAccessToken();

        // Veo operations must be polled via fetchPredictOperation (not standard GET /operations/{id})
        // name = "projects/.../locations/global/publishers/google/models/veo-xxx/operations/yyy"
        // Extract model path: "projects/.../locations/global/publishers/google/models/veo-xxx"
        const modelPathMatch = name.match(/^(.*\/models\/[^/]+)\/operations\//);
        if (!modelPathMatch) {
            throw new Error(`Cannot parse operation name: ${name}`);
        }
        const modelPath = modelPathMatch[1];
        const fetchOpUrl = `https://us-central1-aiplatform.googleapis.com/v1/${modelPath}:fetchPredictOperation`;
        console.log(`[Gemini] fetchPredictOperation: ${fetchOpUrl}`);

        const opResp = await fetch(fetchOpUrl, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ operationName: name })
        });

        if (!opResp.ok) {
            const errText = await opResp.text().catch(() => opResp.statusText);
            throw new Error(`fetchPredictOperation failed (${opResp.status}): ${errText}`);
        }

        const operation = await opResp.json();
        console.log(`[Gemini] Operation status: done=${operation.done}`);

        if (!operation.done) {
            return res.json({ done: false });
        }
        if (operation.error) {
            const prior = finalizeFromPriorCandidates(await loadVideoJob(name));
            if (prior) return res.json(prior);
            return res.json({ done: true, error: operation.error.message || 'Video generation failed' });
        }

        // Log full response to understand URI structure
        console.log('[Gemini] Operation response:', JSON.stringify(operation.response));

        // Check for RAI (Responsible AI) content filter — video blocked by safety policy
        const raiFilteredCount = operation.response?.raiMediaFilteredCount;
        if (raiFilteredCount && raiFilteredCount > 0) {
            const prior = finalizeFromPriorCandidates(await loadVideoJob(name));
            if (prior) return res.json(prior);
            const reasons = operation.response?.raiMediaFilteredReasons || [];
            const reason = reasons[0] || 'Content policy violation';
            console.warn(`[Gemini] Video blocked by RAI filter: ${reason}`);
            return res.json({ done: true, error: `Video blocked by Vertex AI safety filter. Try rephrasing the prompt. (${reason})` });
        }

        // Extract either GCS URI or inline base64 bytes (covers videos[],
        // generatedVideos[], generatedSamples[], bytesBase64Encoded, videoBytes).
        const { uri: videoUri, base64: videoBase64 } = extractVeoVideoPayload(operation);

        if (!videoUri && !videoBase64) {
            const prior = finalizeFromPriorCandidates(await loadVideoJob(name));
            if (prior) return res.json(prior);
            return res.json({ done: true, error: 'No video URI returned. Response: ' + JSON.stringify(operation.response) });
        }

        let finalVideoUri = videoUri || null;

        if (videoBase64) {
            // Video returned as raw bytes — upload to customer bucket if configured,
            // otherwise stream directly to the frontend as a base64 data URL.
            if (GCS_BUCKET_NAME) {
                try {
                    console.log(`[GCS] Uploading inline video bytes to customer bucket: ${GCS_BUCKET_NAME}`);
                    const objectName = `videos/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp4`;
                    const storage = getStorage();
                    const file = storage.bucket(GCS_BUCKET_NAME).file(objectName);
                    await file.save(Buffer.from(videoBase64, 'base64'), { contentType: 'video/mp4', resumable: false });
                    finalVideoUri = `gs://${GCS_BUCKET_NAME}/${objectName}`;
                    console.log(`[GCS] Inline video uploaded to ${finalVideoUri}`);
                } catch (uploadErr) {
                    console.error('[GCS] Failed to upload inline video bytes:', uploadErr.message);
                    // Fall back: send base64 directly so frontend can still play it
                    return res.json({ done: true, videoBase64: `data:video/mp4;base64,${videoBase64}` });
                }
            } else {
                // No bucket configured — send base64 directly to frontend
                console.log('[Gemini] No bucket configured, returning inline video as base64');
                return res.json({ done: true, videoBase64: `data:video/mp4;base64,${videoBase64}` });
            }
        }

        // If a customer bucket is configured and we have a GCS URI, copy the video there.
        if (GCS_BUCKET_NAME && finalVideoUri && !finalVideoUri.startsWith(`gs://${GCS_BUCKET_NAME}/`)) {
            try {
                console.log(`[GCS] Copying video to customer bucket: ${GCS_BUCKET_NAME}`);
                finalVideoUri = await copyVideoToBucket(finalVideoUri);
            } catch (copyErr) {
                console.error('[GCS] Failed to copy video to customer bucket, falling back to Veo URI:', copyErr.message);
            }
        }

        const payload = await finalizeStudioVideoAttempt({ handle: name, finalUri: finalVideoUri, extendedUsed: false });
        res.json(payload);
    } catch (err) {
        console.error('[Gemini] video-operation error:', err);
        res.status(500).json({ error: err.message });
    }
});

// GET /api/gemini/download-video?uri=xxx
// Streams video to client with strict SSRF & bucket allowlist validation.
// - gs://<ownBucket>/...  → read via Storage SDK
// - https://<allowlisted Google Vertex AI host>/... → fetch with ADC token (no redirects)
apiRouter.get('/gemini/download-video', async (req, res) => {
    const check = validateDownloadVideoUri(req.query?.uri, {
        ownBucket: GCS_BUCKET_NAME,
        allowManagedTempBuckets: true,
    });
    if (!check.ok) {
        return res.status(check.status).json({ error: check.error });
    }

    try {
        res.setHeader('Content-Type', 'video/mp4');
        res.setHeader('Cache-Control', 'no-store');

        if (check.kind === 'gcs') {
            console.log(`[GCS] Streaming gs://${check.bucket}/${check.object}`);
            const storage = getStorage();
            const readStream = storage.bucket(check.bucket).file(check.object).createReadStream();
            readStream.on('error', (err) => {
                console.error('[GCS] Read stream error:', err);
                if (!res.headersSent) res.status(500).json({ error: err.message });
            });
            readStream.pipe(res);
        } else {
            // Allowlisted Google Vertex AI HTTPS URI — fetch with Bearer token and
            // disallow redirects so tokens can never be forwarded to foreign hosts.
            const token = await getAccessToken();
            const videoResp = await fetch(check.uri, {
                headers: { 'Authorization': `Bearer ${token}` },
                redirect: 'error',
            });

            if (!videoResp.ok) {
                const errText = await videoResp.text().catch(() => videoResp.statusText);
                console.error(`[Gemini] Video download failed (${videoResp.status}):`, errText);
                return res.status(videoResp.status).json({ error: `Download failed: ${errText}` });
            }

            const reader = videoResp.body.getReader();
            const pump = async () => {
                const { done, value } = await reader.read();
                if (done) { res.end(); return; }
                res.write(Buffer.from(value));
                await pump();
            };
            await pump();
        }
    } catch (err) {
        console.error('[Gemini] download-video error:', err);
        if (!res.headersSent) res.status(500).json({ error: err.message });
    }
});

// POST /api/gemini/stitch-clips
// Body: multipart/form-data
//   - clips: video files (one or more)
//   - subtitleSrt: SRT text (optional) — if present, burned into the stitched video
// Returns: video/mp4 stream.
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 200 * 1024 * 1024 } // 200MB per file
});

const escapeSubtitleFilterPath = (p) => p.replace(/\\/g, '/').replace(/'/g, "\\'").replace(/:/g, '\\:');

/**
 * The streamer's box in a `width` x `height` frame, for subtitles to keep clear of.
 * `layout` is { layoutType, targetRatio, pipPlacement, stackedPlacement } as the
 * client and Autopilot specs carry it; the box is computed by the compositor's own
 * geometry and scaled to the frame, since the wizard's canvas follows the gameplay
 * resolution. Returns null for streamer-only or when the layout is unknown.
 */
const streamerBoxFor = (layout, width, height) => {
    if (!layout || !layout.layoutType || layout.layoutType === 'streamer-only') return null;
    try {
        const targetRatio = layout.targetRatio || (width >= height ? '16:9' : '9:16');
        // The PiP box keeps the streamer clip's own aspect ratio, and the clip's
        // orientation follows the layout exactly as avatarRatioFor decides it:
        // picture-in-picture matches the output, stacked is the opposite. Assuming a
        // landscape clip put a 9:16 frame's PiP box in the wrong place, and captions
        // landed on the streamer.
        const streamerPortrait = layout.layoutType === 'stacked' ? targetRatio === '16:9' : targetRatio === '9:16';
        const geo = computeLayout({
            layout: layout.layoutType, targetRatio,
            pipPlacement: layout.pipPlacement, stackedPlacement: layout.stackedPlacement,
            gameplayWidth: width, gameplayHeight: height,
            streamerWidth: streamerPortrait ? 720 : 1280, streamerHeight: streamerPortrait ? 1280 : 720,
        });
        if (!geo.streamer) return null;
        const k = width / geo.width;
        const b = geo.streamer;
        return { x: b.x * k, y: b.y * k, w: b.w * k, h: b.h * k };
    } catch {
        return null;
    }
};

/**
 * ASS for an SRT on a frame of `dimensions`, keeping clear of the streamer when a
 * layout is given. All sizing, line breaking and placement lives in
 * lib/subtitles.js so every subtitle pass looks the same.
 */
const buildAssFromSrt = (srt, dimensions, { layout = null, avoid = undefined } = {}) => {
    const width = dimensions?.width || 1920;
    const height = dimensions?.height || 1080;
    const box = avoid !== undefined ? avoid : streamerBoxFor(layout, width, height);
    return buildSubtitleAss(srt, { width, height, avoid: box });
};

/**
 * Probe a video's width/height via ffprobe.
 * Returns { width, height } or null if the probe fails.
 */
const probeVideoDimensions = async (videoPath) => {
    try {
        const { stdout } = await execFileAsync('ffprobe', [
            '-v', 'error',
            '-select_streams', 'v:0',
            '-show_entries', 'stream=width,height',
            '-of', 'csv=p=0:s=x',
            videoPath,
        ]);
        const [w, h] = stdout.trim().split('x').map(n => parseInt(n, 10));
        if (!w || !h) return null;
        return { width: w, height: h };
    } catch (err) {
        console.warn('[FFprobe] Failed to probe dimensions:', err.message);
        return null;
    }
};

/**
 * Burn an SRT into a video, re-encoding once. Style adapts to the video's height.
 * Returns the output file path.
 *
 * We generate an ASS file directly (rather than SRT + force_style) so we can
 * pin PlayResX/Y to the real video dimensions. Otherwise libass converts SRT
 * with PlayResY=288, and our pixel-scaled FontSize gets multiplied by
 * (video_height / 288) → 3.75x at 1080p, 6.67x at 1920p, wrapping text and
 * blowing letters off-screen.
 */
const burnSrtIntoVideo = async (inputPath, srt, tmpDir, outputName = 'final.mp4', { layout = null } = {}) => {
    const dimensions = await probeVideoDimensions(inputPath);
    const assContent = buildAssFromSrt(srt, dimensions, { layout });
    const assPath = path.join(tmpDir, `subs-${randomUUID()}.ass`);
    await writeFile(assPath, assContent, 'utf8');

    console.log(`[Subtitles] Burning subtitles — dimensions=${dimensions ? `${dimensions.width}x${dimensions.height}` : 'unknown'}`);

    const outputPath = path.join(tmpDir, outputName);
    const filterArg = `ass='${escapeSubtitleFilterPath(assPath)}'`;
    await execFileAsync('ffmpeg', [
        '-i', inputPath,
        '-vf', filterArg,
        '-c:v', 'libx264',
        // A second-generation encode on top of whatever the browser's MediaRecorder
        // produced, so it has to be gentler than the defaults or it visibly softens the
        // picture a second time.
        '-preset', 'medium',
        '-crf', '18',
        '-c:a', 'copy',
        '-movflags', '+faststart',
        '-y',
        outputPath,
    ]);
    return outputPath;
};

/**
 * Stream a finished file to the client and resolve only once the response is
 * fully flushed. The caller can then safely delete the temp directory — piping
 * alone returns immediately and the old code raced the cleanup.
 */
const streamFileToResponse = (filePath, res) => new Promise((resolve) => {
    const stream = createReadStream(filePath);
    stream.on('error', (err) => {
        console.error('[Stream] Read error:', err.message);
        if (!res.headersSent) res.status(500).end();
        else res.end();
        resolve();
    });
    res.on('close', resolve);
    res.on('finish', resolve);
    stream.pipe(res);
});

apiRouter.post('/gemini/stitch-clips', upload.any(), async (req, res) => {
    const files = (req.files || []).filter(f => f.fieldname === 'clips');
    if (files.length === 0) {
        return res.status(400).json({ error: 'No clip files provided' });
    }

    const subtitleSrt = (req.body && typeof req.body.subtitleSrt === 'string')
        ? req.body.subtitleSrt.trim()
        : '';
    const saveToGcs = String(req.body?.saveToGcs || '') === 'true';

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'stitch-'));
    try {
        // 写入各片段到临时目录
        const clipPaths = [];
        for (let i = 0; i < files.length; i++) {
            const p = path.join(tmpDir, `clip_${i}.mp4`);
            await writeFile(p, files[i].buffer);
            clipPaths.push(p);
        }

        // 安全拼接：同构流走无损 -c copy，异构流（如 Omni 1.2 与 Veo 3.1 混拼）自动归一化重编码
        const concatPath = path.join(tmpDir, 'concat.mp4');
        const concatInfo = await concatClipsSafely(clipPaths, concatPath, tmpDir);

        console.log(`[FFmpeg] Stitched ${files.length} clips (${concatInfo.mode}) → ${concatPath}`);

        // 有字幕：按视频尺寸自适应样式，烧入字幕
        let outPath = concatPath;
        let downloadName = 'stitched.mp4';
        if (subtitleSrt) {
            outPath = await burnSrtIntoVideo(concatPath, subtitleSrt, tmpDir, 'final.mp4');
            downloadName = 'stitched_subtitled.mp4';
            console.log(`[Subtitles] Burned subtitles → ${outPath}`);
        }

        // 成品落 GCS（best-effort，失败不影响下载）。必须在写响应头之前完成。
        if (saveToGcs) {
            const gcsUri = await uploadExportToBucket({
                localPath: outPath,
                ext: 'mp4',
                contentType: 'video/mp4',
                label: subtitleSrt ? 'streamer-subtitled' : 'streamer',
            });
            if (gcsUri) {
                res.setHeader('X-Gcs-Uri', gcsUri);
                res.setHeader('Access-Control-Expose-Headers', 'X-Gcs-Uri');
            }
        }

        res.setHeader('Content-Type', 'video/mp4');
        res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
        await streamFileToResponse(outPath, res);
    } catch (err) {
        console.error('[FFmpeg] stitch-clips error:', err);
        if (!res.headersSent) {
            res.status(500).json({ error: 'Stitch failed: ' + err.message });
        }
    } finally {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
});

// POST /api/gemini/burn-subtitles
// Body: multipart/form-data
//   - video: single video file (the final composite)
//   - srt: SRT text (form field)
// Returns: video/mp4 stream with subtitles burned in.
//
// Used after the browser finishes the PiP composite: the client sends the
// composite blob and a client-built SRT, so subtitles land on the final
// full-frame video, not on the tiny streamer PiP.
apiRouter.post('/gemini/burn-subtitles', upload.any(), async (req, res) => {
    const videoFile = (req.files || []).find(f => f.fieldname === 'video');
    if (!videoFile) {
        return res.status(400).json({ error: 'No video file provided' });
    }
    const srt = (req.body && typeof req.body.srt === 'string') ? req.body.srt : '';
    if (!srt.trim()) {
        return res.status(400).json({ error: 'srt field is required and non-empty' });
    }
    const saveToGcs = String(req.body?.saveToGcs || '') === 'true';
    // Optional layout of the composite, so subtitles can keep clear of the streamer.
    let layout = null;
    try { layout = req.body?.layout ? JSON.parse(req.body.layout) : null; } catch { layout = null; }

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'burn-'));

    try {
        const ext = videoFile.mimetype && videoFile.mimetype.includes('webm') ? 'webm' : 'mp4';
        const inputPath = path.join(tmpDir, `input.${ext}`);
        await writeFile(inputPath, videoFile.buffer);

        const finalPath = await burnSrtIntoVideo(inputPath, srt, tmpDir, 'final.mp4', { layout });

        if (saveToGcs) {
            const gcsUri = await uploadExportToBucket({
                localPath: finalPath,
                ext: 'mp4',
                contentType: 'video/mp4',
                label: 'mix-subtitled',
            });
            if (gcsUri) {
                res.setHeader('X-Gcs-Uri', gcsUri);
                res.setHeader('Access-Control-Expose-Headers', 'X-Gcs-Uri');
            }
        }

        res.setHeader('Content-Type', 'video/mp4');
        res.setHeader('Content-Disposition', 'attachment; filename="subtitled.mp4"');
        await streamFileToResponse(finalPath, res);
    } catch (err) {
        console.error('[FFmpeg] burn-subtitles error:', err);
        if (!res.headersSent) {
            res.status(500).json({ error: 'Burn failed: ' + err.message });
        }
    } finally {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
});

// POST /api/gemini/save-export
// Body: multipart/form-data
//   - video: the finished export produced in the browser (Canvas + MediaRecorder
//     composite). The server never sees this render otherwise, so it has to be
//     uploaded explicitly to be persisted.
//   - label: optional short name used in the object path
// Returns: { gcsUri }
apiRouter.post('/gemini/save-export', upload.any(), async (req, res) => {
    const videoFile = (req.files || []).find(f => f.fieldname === 'video');
    if (!videoFile) {
        return res.status(400).json({ error: 'No video file provided' });
    }
    if (!GCS_BUCKET_NAME) {
        return res.status(503).json({ error: 'No GCS bucket configured on this deployment.' });
    }

    const rawLabel = typeof req.body?.label === 'string' ? req.body.label : 'export';
    const label = rawLabel.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || 'export';
    const isWebm = Boolean(videoFile.mimetype && videoFile.mimetype.includes('webm'));

    try {
        const gcsUri = await uploadExportToBucket({
            buffer: videoFile.buffer,
            ext: isWebm ? 'webm' : 'mp4',
            contentType: isWebm ? 'video/webm' : 'video/mp4',
            label,
        });
        if (!gcsUri) return res.status(500).json({ error: 'Upload to GCS failed.' });
        res.json({ gcsUri });
    } catch (err) {
        console.error('[GCS] save-export error:', err);
        res.status(500).json({ error: 'Failed to save export: ' + err.message });
    }
});

// POST /api/media/gameplay-upload-url
// Body: { contentType: string, sizeBytes: number }
// Returns: { uploadUrl, gcsUri, uploadId, expiresAt, requiredHeaders }
//
// Lets Interactive Studio upload gameplay footage (up to 250 MB) straight to
// Cloud Storage for server-side FFmpeg mixing, bypassing Cloud Run's 32 MiB
// HTTP/1 request body limit and avoiding browser-side MediaRecorder hangs.
apiRouter.post('/media/gameplay-upload-url', async (req, res) => {
    if (!GCS_BUCKET_NAME) {
        return res.status(503).json({ error: 'No GCS bucket configured on this deployment.' });
    }
    const check = validateUploadRequest(req.body || {}, { maxBytes: AUTOPILOT_UPLOAD_MAX_BYTES });
    if (!check.ok) return res.status(check.status).json({ error: check.error });
    const { contentType, size } = check;

    try {
        const uploadId = randomUUID();
        const objectName = `studio/uploads/${uploadId}/gameplay.${check.ext}`;
        const expiresAt = Date.now() + AUTOPILOT_UPLOAD_TTL_MS;

        const [uploadUrl] = await getStorage()
            .bucket(GCS_BUCKET_NAME)
            .file(objectName)
            .getSignedUrl({
                version: 'v4',
                action: 'write',
                expires: expiresAt,
                contentType,
            });

        console.log(`[Studio] gameplay upload URL for ${objectName} (${(size / 1048576).toFixed(1)} MB)`);
        res.json({
            uploadUrl,
            gcsUri: `gs://${GCS_BUCKET_NAME}/${objectName}`,
            uploadId,
            expiresAt,
            requiredHeaders: { 'Content-Type': contentType },
        });
    } catch (err) {
        console.error('[Studio] gameplay-upload-url error:', err);
        res.status(500).json({ error: 'Failed to create upload URL: ' + err.message });
    }
});

// POST /api/gemini/compose-mix
// Body: { clipGcsUris: string[], gameplayGcsUri?: string, layoutType, targetRatio, pipPlacement?, stackedPlacement?, volumes?, removeBackground?, subtitleSrt? }
// Returns: { gcsUri: string, concatMode: string }
//
// Server-side FFmpeg composition for Interactive Studio — uses the exact same
// `concatClipsSafely` + `composeVideo` + `buildAssFromSrt` pipeline as Autopilot.
// Eliminates browser AudioContext.resume() deadlocks, tab-throttling hangs, and
// Cloud Run 32 MiB upload failures on MediaRecorder exports.
apiRouter.post('/gemini/compose-mix', async (req, res) => {
    const check = validateStudioComposeRequest(req.body || {}, { ownBucket: GCS_BUCKET_NAME });
    if (!check.ok) return res.status(check.status).json({ error: check.error });
    const spec = check.spec;

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'gh-studio-mix-'));
    const startedAt = Date.now();
    try {
        // 1. Download all clips (and gameplay if needed) straight from GCS in parallel
        const clipPaths = spec.clipGcsUris.map((_, i) => path.join(tmpDir, `clip_${String(i).padStart(3, '0')}.mp4`));
        const downloads = spec.clipGcsUris.map((uri, i) => downloadGcsToFile(uri, clipPaths[i]));
        let gameplayLocal = null;
        if (spec.layoutType !== 'streamer-only' && spec.gameplayGcsUri) {
            gameplayLocal = path.join(tmpDir, 'gameplay.src');
            downloads.push(downloadGcsToFile(spec.gameplayGcsUri, gameplayLocal));
        }
        await Promise.all(downloads);

        // 2. Concatenate clips safely (zero-loss copy if homogeneous, normalized re-encode if mixed)
        let streamerTrack = path.join(tmpDir, 'streamer.mp4');
        const concatInfo = await concatClipsSafely(clipPaths, streamerTrack, tmpDir);
        console.log(`[Studio] compose-mix stitched ${clipPaths.length} clips (${concatInfo.mode})`);

        // 3. Composite + single-pass subtitle burn-in (exact parity with Autopilot)
        let deliverable = streamerTrack;
        const isComposite = spec.layoutType !== 'streamer-only';
        if (isComposite) {
            const subtitlesAss = spec.subtitleSrt
                ? ({ width, height, avoid }) => buildAssFromSrt(spec.subtitleSrt, { width, height }, { avoid })
                : null;
            deliverable = path.join(tmpDir, 'final.mp4');
            await composeVideo({
                gameplayPath: gameplayLocal,
                streamerPath: streamerTrack,
                outputPath: deliverable,
                layout: spec.layoutType,
                targetRatio: spec.targetRatio,
                pipPlacement: spec.pipPlacement,
                stackedPlacement: spec.stackedPlacement,
                volumes: spec.volumes,
                removeBackground: spec.removeBackground,
                subtitlesAss,
            });
        } else if (spec.subtitleSrt) {
            deliverable = await burnSrtIntoVideo(streamerTrack, spec.subtitleSrt, tmpDir, 'streamer-sub.mp4');
        } else {
            const meta = await probeMedia(deliverable);
            if (!(meta.duration > 0)) throw new Error('Concatenated video has no duration');
        }

        // 4. Persist finished MP4 directly to GCS (client pulls via /api/media/object)
        const label = isComposite
            ? (spec.subtitleSrt ? 'mix-subtitled' : 'mix')
            : (spec.subtitleSrt ? 'streamer-subtitled' : 'streamer');
        const gcsUri = await uploadExportToBucket({
            localPath: deliverable,
            ext: 'mp4',
            contentType: 'video/mp4',
            label,
        });
        if (!gcsUri) {
            return res.status(500).json({ error: 'Failed to store the finished video in cloud storage.' });
        }

        const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
        console.log(`[Studio] compose-mix finished in ${elapsedSec}s → ${gcsUri}`);
        res.json({ gcsUri, concatMode: concatInfo.mode });
    } catch (err) {
        console.error('[Studio] compose-mix error:', err);
        res.status(500).json({ error: err.message || 'Server composition failed.' });
    } finally {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
});

// GET /api/media/export-url?uri=gs://appbucket/...
// Short-lived signed URL for any authenticated user, but ONLY for objects in
// this deployment's own bucket. Used by <video> preview, which cannot attach an
// Authorization header to its src.
apiRouter.get('/media/export-url', async (req, res) => {
    const { uri } = req.query;
    if (!uri || typeof uri !== 'string' || !uri.startsWith('gs://')) {
        return res.status(400).json({ error: 'Invalid or missing gs:// uri' });
    }
    const withoutScheme = uri.slice(5);
    const slashIdx = withoutScheme.indexOf('/');
    if (slashIdx === -1) return res.status(400).json({ error: 'Invalid GCS URI' });
    const bucketName = withoutScheme.slice(0, slashIdx);
    const objectName = withoutScheme.slice(slashIdx + 1);

    if (!GCS_BUCKET_NAME || bucketName !== GCS_BUCKET_NAME) {
        return res.status(403).json({ error: 'URI is outside the configured application bucket.' });
    }

    try {
        const wantsDownload = /^(1|true|yes)$/i.test(String(req.query.download || ''));
        const [url] = await getStorage().bucket(bucketName).file(objectName).getSignedUrl({
            version: 'v4',
            action: 'read',
            expires: Date.now() + 60 * 60 * 1000, // 1 hour — long enough to watch
            ...(wantsDownload
                ? { responseDisposition: attachmentDisposition(objectName.split('/').pop()) }
                : {}),
        });
        res.json({ url });
    } catch (err) {
        console.error('[Media] export-url error:', err);
        res.status(500).json({ error: 'Failed to generate URL: ' + err.message });
    }
});

// POST /api/media/save-image
// Body: { dataUrl: "data:image/png;base64,...", label?: string }
// Returns: { gcsUri }
// For images the server did not produce itself — currently the avatar reference
// image the user picks from disk.
apiRouter.post('/media/save-image', async (req, res) => {
    const { dataUrl, label } = req.body || {};
    if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) {
        return res.status(400).json({ error: 'dataUrl (data: URL) is required' });
    }
    if (!GCS_BUCKET_NAME) {
        return res.status(503).json({ error: 'No GCS bucket configured on this deployment.' });
    }
    const gcsUri = await uploadImageToBucket({ dataUrl, label: label || 'reference' });
    if (!gcsUri) return res.status(500).json({ error: 'Upload to GCS failed.' });
    res.json({ gcsUri });
});

// GET /api/media/object?uri=gs://appbucket/...
// Streams an object from this deployment's own bucket, same-origin and
// authenticated.
//
// Why this exists rather than reusing a signed URL: the bucket has no CORS
// configuration, so a cross-origin `fetch()` of a signed URL is blocked and a
// <video crossOrigin="anonymous"> will not load at all. Restored clips have to
// behave exactly like freshly generated ones — playable, fetchable for
// stitching, and safe to draw on a canvas for last-frame extraction — so the
// client pulls them through here and wraps them in blob: URLs.
apiRouter.get('/media/object', async (req, res) => {
    const { uri } = req.query;
    if (!uri || typeof uri !== 'string' || !uri.startsWith('gs://')) {
        return res.status(400).json({ error: 'Invalid or missing gs:// uri' });
    }
    const withoutScheme = uri.slice(5);
    const slashIdx = withoutScheme.indexOf('/');
    if (slashIdx === -1) return res.status(400).json({ error: 'Invalid GCS URI' });
    const bucketName = withoutScheme.slice(0, slashIdx);
    const objectName = withoutScheme.slice(slashIdx + 1);

    if (!GCS_BUCKET_NAME || bucketName !== GCS_BUCKET_NAME) {
        return res.status(403).json({ error: 'URI is outside the configured application bucket.' });
    }

    try {
        const file = getStorage().bucket(bucketName).file(objectName);
        const [exists] = await file.exists();
        if (!exists) return res.status(404).json({ error: 'Object not found' });

        const [metadata] = await file.getMetadata();
        res.setHeader('Content-Type', metadata.contentType || 'application/octet-stream');
        if (metadata.size) res.setHeader('Content-Length', metadata.size);
        res.setHeader('Cache-Control', 'private, max-age=300');

        const stream = file.createReadStream();
        stream.on('error', (err) => {
            console.error('[Media] object stream error:', err.message);
            if (!res.headersSent) res.status(500).json({ error: err.message });
            else res.end();
        });
        stream.pipe(res);
    } catch (err) {
        console.error('[Media] object error:', err);
        if (!res.headersSent) res.status(500).json({ error: 'Failed to read object: ' + err.message });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// AUTOPILOT
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Every Autopilot route is invisible unless the feature is switched on, so an
 * existing deployment that has not opted in behaves exactly as before.
 */
const autopilotOnly = (req, res, next) => {
    if (!AUTOPILOT_ENABLED) {
        return res.status(404).json({ error: 'API endpoint not found', path: req.originalUrl });
    }
    if (!GCS_BUCKET_NAME) {
        return res.status(503).json({
            error: 'Autopilot requires GCS_BUCKET_NAME: gameplay footage and finished '
                 + 'videos are held in Cloud Storage.',
        });
    }
    next();
};

// ── shared media plumbing ────────────────────────────────────────────────────
// Autopilot needs the same primitives the interactive endpoints use inline;
// factoring them out keeps one implementation rather than a divergent copy.

const VIDEO_BLOCK_RETRIES_DEFAULT = VIDEO_BLOCK_RETRIES;

/** Poll a Veo long-running operation. Veo requires fetchPredictOperation. */
const fetchVeoOperation = async (name) => {
    const token = await getAccessToken();
    const modelPathMatch = String(name).match(/^(.*\/models\/[^/]+)\/operations\//);
    if (!modelPathMatch) throw new Error(`Cannot parse operation name: ${name}`);
    const url = `https://us-central1-aiplatform.googleapis.com/v1/${modelPathMatch[1]}:fetchPredictOperation`;

    const resp = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ operationName: name }),
    });
    if (!resp.ok) {
        const text = await resp.text().catch(() => resp.statusText);
        throw new Error(`fetchPredictOperation failed (${resp.status}): ${text}`);
    }
    return resp.json();
};

/** Human-readable reason a Veo operation produced nothing. */
const extractVeoError = (operation) => {
    if (operation?.error?.message) return operation.error.message;
    const filtered = operation?.response?.raiMediaFilteredReasons;
    if (Array.isArray(filtered) && filtered.length) return filtered.join('; ');
    return null;
};

/** Stream a gs:// object to a local path. */
const downloadGcsToFile = async (gcsUri, destPath) => {
    const withoutScheme = String(gcsUri).slice(5);
    const slashIdx = withoutScheme.indexOf('/');
    if (!String(gcsUri).startsWith('gs://') || slashIdx === -1) {
        throw new Error(`Not a gs:// URI: ${gcsUri}`);
    }
    await getStorage()
        .bucket(withoutScheme.slice(0, slashIdx))
        .file(withoutScheme.slice(slashIdx + 1))
        .download({ destination: destPath });
    return destPath;
};

/**
 * Concatenate clips safely: uses zero-loss `-c copy` when all clips share
 * codec/resolution/fps/audio, and automatically normalizes & re-encodes when
 * heterogeneous clips are mixed (e.g., Omni 1.2 + Veo 3.1 fallback).
 */
const concatClipFiles = async (clipPaths, outPath, tmpDir) => {
    const info = await concatClipsSafely(clipPaths, outPath, tmpDir);
    if (info.mode === 'reencode') {
        console.log(`[Autopilot] concat normalized heterogeneous clips (${info.reason})`);
    }
    return outPath;
};

const srtPad = (n, w = 2) => String(n).padStart(w, '0');

const secondsToSrtTime = (total) => {
    const t = Number.isFinite(total) && total > 0 ? total : 0;
    const ms = Math.floor((t - Math.floor(t)) * 1000);
    return `${srtPad(Math.floor(t / 3600))}:${srtPad(Math.floor(t / 60) % 60)}`
         + `:${srtPad(Math.floor(t) % 60)},${srtPad(ms, 3)}`;
};

/**
 * Build an SRT from a shot list. Server-side port of utils/subtitles.ts, needed
 * because Autopilot has no browser to build it.
 *
 * Bracketed vocal cues such as "[shouting]" are prompt directives for the video
 * model, not spoken words, so they must never be burned in.
 */
const segmentsToSrt = (segments) => {
    const lines = [];
    let cursor = 0;
    let idx = 1;
    for (const seg of segments || []) {
        const text = String(seg.dialogue || '')
            .replace(/\[[^\]]*\]/g, '')
            .replace(/\([^)]*\)/g, '')
            .replace(/\s+/g, ' ')
            .trim();
        const dur = Number(seg.duration) || 0;
        const start = cursor;
        cursor += dur;
        if (!text || dur <= 0) continue;
        lines.push(String(idx++));
        lines.push(`${secondsToSrtTime(start)} --> ${secondsToSrtTime(cursor)}`);
        lines.push(text);
        lines.push('');
    }
    return lines.join('\n');
};

// ── generation helpers ───────────────────────────────────────────────────────
// Autopilot drives the same models the wizard does, so these wrap the exact
// calls the interactive endpoints make rather than introducing a second recipe.

const generateAvatarImage = async ({
    prompt,
    aspectRatio,
    referenceGcsUri,
    removeBackground = false,
    gamingDevice = 'PC',
}) => {
    let referenceBase64 = null;
    if (referenceGcsUri) {
        // A reference image is how the user pins the character's look; without it
        // every regeneration returns a different person.
        referenceBase64 = await gcsObjectToBase64(referenceGcsUri);
    }

    const ai = getVertexAIGlobalClient();
    const useNativeTransparent = Boolean(removeBackground) && isNanoBanana3(AVATAR_IMAGE_MODEL);
    // Same cutout verification gate the interactive path applies: on Nano Banana 3
    // we request native transparent RGBA PNGs; on legacy models we verify a clean
    // green screen before multiplying the avatar across a whole batch.
    const attempts = removeBackground ? 1 + GREENSCREEN_RETRIES : 1;
    let bestFallback = null;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
        const effectiveDevice = resolveEffectiveDevice(gamingDevice, prompt);
        const fullPrompt = buildAvatarPrompt({
            userPrompt: prompt,
            gamingDevice,
            removeBackground,
            transparentNative: useNativeTransparent,
            hasReference: Boolean(referenceBase64),
            retryAttempt: attempt - 1,
        });
        if (attempt === 1) {
            console.log(
                `[Autopilot] avatar gen model=${AVATAR_IMAGE_MODEL} ratio=${aspectRatio || '16:9'} `
                + `device=${gamingDevice}→${effectiveDevice} cutout=${removeBackground} `
                + `transparentNative=${useNativeTransparent} ref=${Boolean(referenceBase64)} `
                + `prompt=${JSON.stringify(String(prompt || '').slice(0, 120))}`
            );
        }
        const parts = [{ text: fullPrompt }];
        if (referenceBase64) {
            parts.push({ inlineData: { mimeType: imageMimeFromUri(referenceGcsUri), data: referenceBase64 } });
        }

        const response = await generateCutoutAwareImage({
            ai,
            modelId: AVATAR_IMAGE_MODEL,
            parts,
            aspectRatio,
            attempt,
            transparent: useNativeTransparent,
        });

        const part = extractGeneratedImagePart(response);
        if (!part) continue;
        const out = {
            imageData: part.inlineData.data,
            mimeType: part.inlineData.mimeType || (useNativeTransparent ? 'image/png' : 'image/jpeg'),
        };
        if (!removeBackground) return out;

        let check = null;
        try {
            check = await validateCutoutImage(
                Buffer.from(part.inlineData.data, 'base64'),
                { expectTransparent: useNativeTransparent }
            );
        } catch (err) {
            console.warn('[Autopilot] cutout check failed:', err.message);
        }
        if (!check || check.ok) {
            if (check) {
                console.log(
                    `[Autopilot] avatar cutout verified (${check.mode}, `
                    + `${(check.fraction * 100).toFixed(1)}% background) on attempt ${attempt}/${attempts}`
                );
            }
            return { ...out, greenScreen: check };
        }
        console.warn(
            `[Autopilot] avatar attempt ${attempt}/${attempts}: only `
            + `${(check.fraction * 100).toFixed(1)}% ${check.mode === 'transparent' ? 'transparent' : 'green'}, re-rolling`
        );
        if (!bestFallback || check.fraction > (bestFallback.greenScreen?.fraction ?? -1)) {
            bestFallback = { ...out, greenScreen: check };
        }
    }
    // Better an imperfect key than no streamer at all; the gate shows the image so
    // the user can regenerate before anything expensive runs.
    if (bestFallback) return bestFallback;
    throw new Error('The image model returned no image');
};

/**
 * Gameplay length in seconds, read straight from the bucket through a short-lived
 * signed URL. ffprobe only fetches the container index, not the file, so this costs
 * a few hundred KB whatever the upload size. Cached per object: every variant of a
 * batch shares one gameplay file.
 */
const gameplayDurationCache = new Map();
const gameplayDurationOf = async (gcsUri) => {
    if (gameplayDurationCache.has(gcsUri)) return gameplayDurationCache.get(gcsUri);
    const parsed = parseOwnBucketUri(gcsUri, GCS_BUCKET_NAME);
    if (!parsed.ok) throw new Error(parsed.error);
    const [url] = await getStorage().bucket(parsed.bucket).file(parsed.object).getSignedUrl({
        version: 'v4', action: 'read', expires: Date.now() + 5 * 60 * 1000,
    });
    const { duration } = await probeMedia(url);
    if (duration > 0) gameplayDurationCache.set(gcsUri, duration);
    return duration;
};

/** MIME type of an uploaded recording, from the extension the upload gave it. */
const gameplayMimeOf = (gcsUri) => {
    const ext = String(gcsUri).split('.').pop().toLowerCase();
    return { mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', avi: 'video/x-msvideo' }[ext] || 'video/mp4';
};

/**
 * Write one variant's shot list using deterministic shot planning, emotional
 * matching (`sceneMood` / `vocalTone` / `facialExpression`), action sanitization,
 * and an automatic syllable/word budget gate that tightens any over-long shot
 * before video generation begins.
 */
const generateAutopilotScript = async (job, variantIdx) => {
    const s = job.spec;
    // Game, store page, call to action and footage all come from the recording
    // this variant is composited over, so a batch can mix recordings — and games.
    const brief = briefForVariant(job, variantIdx);
    const gameplayUri = s.layoutType !== 'streamer-only' ? brief.gameplayGcsUri : null;

    const isVeoPrimary = !isInteractionsModel(VIDEO_MODEL_DEFAULT);
    const maxShot = AUTOPILOT_MAX_CLIP_SECONDS;
    const minShot = isVeoPrimary ? 4 : 3;
    const step = isVeoPrimary ? 2 : 1;

    // Probe the actual recording duration so short (<=15s) recordings get a single
    // continuous shot and longer (30s/45s/60s+) recordings split into balanced
    // <=15s windows aligned to the exact video timeline.
    let gameplaySecs = null;
    if (gameplayUri) {
        try {
            gameplaySecs = await gameplayDurationOf(gameplayUri);
        } catch (err) {
            console.warn(`[Autopilot] ${job.id} could not read the gameplay length:`, err.message);
        }
    }

    const plannedDurations = (gameplaySecs && gameplaySecs > 0)
        ? planShotDurations(gameplaySecs, { maxShot, minShot, step })
        : (isVeoPrimary ? [8, 6] : [Math.min(10, maxShot)]);
    const pacing = ['Slow', 'Normal', 'Fast'].includes(s.dialoguePacing) ? s.dialoguePacing : 'Normal';
    const shotPlan = buildShotPlan(plannedDurations, pacing);
    const target = plannedDurations.reduce((a, b) => a + b, 0);
    const angleIdx = brief.angleIdx;

    const promptText = buildAutopilotScriptPrompt({ brief, spec: s, shotPlan, angleIdx });

    const ai = getVertexAIGlobalClient();
    const scriptConfig = {
        ...scriptThinkingConfig(GEMINI_SCRIPT_MODEL, 'MEDIUM'),
        // Legacy Gemini 3 models use temperature for variant spread; Gemini 4
        // ignores temperature and relies on the distinct creative angle in promptText.
        ...(!isGemini4Model(GEMINI_SCRIPT_MODEL)
            ? { temperature: Math.min(1.3, 0.7 + angleIdx * 0.12) }
            : {}),
        systemInstruction: 'You are an expert gaming ad scriptwriter and emotional director. '
            + 'Strictly follow the exact shot schedule, word and syllable limits, emotional matching, '
            + 'and anti-hallucination visual rules.',
        // Grounding lets the script cite real details about the game instead of
        // plausible-sounding invention — worth more in a batch, where ten
        // variants would otherwise repeat the same guesses.
        tools: brief.searchGrounding ? [{ googleSearch: {} }] : undefined,
        responseMimeType: 'application/json',
        responseSchema: {
            type: Type.ARRAY,
            items: {
                type: Type.OBJECT,
                properties: {
                    id: { type: Type.INTEGER },
                    startTime: { type: Type.STRING },
                    endTime: { type: Type.STRING },
                    duration: { type: Type.INTEGER },
                    sceneMood: { type: Type.STRING, enum: SCENE_MOODS },
                    vocalTone: { type: Type.STRING },
                    facialExpression: { type: Type.STRING },
                    prompt: { type: Type.STRING },
                    dialogue: { type: Type.STRING },
                },
                required: [
                    'id',
                    'startTime',
                    'endTime',
                    'duration',
                    'sceneMood',
                    'vocalTone',
                    'facialExpression',
                    'prompt',
                    'dialogue',
                ],
            },
        },
    };

    const response = await ai.models.generateContent({
        model: GEMINI_SCRIPT_MODEL,
        // The model reads the recording straight from the bucket, so nothing is
        // downloaded or re-encoded here; the runtime account's aiplatform.user role
        // covers it.
        contents: [{
            role: 'user',
            parts: [
                ...(gameplayUri ? [{ fileData: { fileUri: gameplayUri, mimeType: gameplayMimeOf(gameplayUri) } }] : []),
                { text: promptText },
            ],
        }],
        config: scriptConfig,
    });

    const raw = JSON.parse(response.text || '[]');
    if (!Array.isArray(raw) || !raw.length) throw new Error('Script model returned no shots');

    // Validation & sanitization gate: keep shots with dialogue, sanitize any
    // hallucination-prone actions (phone flips, pointing down at download links,
    // literal URLs), and bind durations to the exact planned windows.
    const nonEmpty = raw.filter((seg) => seg && String(seg.dialogue || '').trim());
    if (!nonEmpty.length) throw new Error('Every shot came back without dialogue');

    const effectiveDevice = resolveEffectiveDevice(s.gamingDevice, s.avatarPrompt);
    let segments;
    if (nonEmpty.length === shotPlan.length) {
        segments = nonEmpty.map((seg, i) => ({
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
    } else {
        const mapped = nonEmpty.map((seg, i) => {
            let d = Math.round(Number(seg.duration) || maxShot);
            if (step === 2) d = snapVeoDuration(d);
            else d = Math.min(maxShot, Math.max(minShot, d));
            return {
                id: i + 1,
                startTime: String(seg.startTime || '0:00'),
                endTime: String(seg.endTime || '0:08'),
                duration: d,
                sceneMood: SCENE_MOODS.includes(seg.sceneMood) ? seg.sceneMood : '',
                vocalTone: String(seg.vocalTone || '').trim().slice(0, 200),
                facialExpression: String(seg.facialExpression || '').trim().slice(0, 200),
                prompt: sanitizeActionPrompt(seg.prompt, effectiveDevice).slice(0, 1000),
                dialogue: String(seg.dialogue || '').trim().slice(0, 1000),
            };
        });
        segments = fitSegmentsToTotal(mapped, target, { minShot, maxShot, step });
        const before = mapped.reduce((n, x) => n + x.duration, 0);
        const after = segments.reduce((n, x) => n + x.duration, 0);
        console.log(`[Autopilot] ${job.id} v${variantIdx} script ${before}s/${mapped.length} shots `
            + `→ ${after}s/${segments.length} shots (planned ${plannedDurations.join('+')}s = ${target}s)`);
    }

    // Speech budget gate: check word + syllable + CJK density per shot and
    // automatically tighten ONLY violating lines before paying for video render.
    return runDialogueFitGate(ai, segments, pacing, `[Autopilot] ${job.id} v${variantIdx}`);
};

/** Poll a video handle until it resolves, reusing the interactive read paths. */
const awaitVideoHandle = async ({ operationName, api }, { timeoutMs = 10 * 60 * 1000 } = {}) => {
    const started = Date.now();
    let delay = 8000;
    for (;;) {
        if (Date.now() - started > timeoutMs) throw new Error('Video generation timed out');
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(15000, delay + 1000);

        if (api === 'veo') {
            const op = await fetchVeoOperation(operationName);
            if (!op.done) continue;
            const { uri, base64: b64 } = extractVeoVideoPayload(op);
            if (uri) {
                let finalUri = uri;
                if (GCS_BUCKET_NAME && !finalUri.startsWith(`gs://${GCS_BUCKET_NAME}/`)) {
                    try {
                        finalUri = await copyVideoToBucket(finalUri);
                    } catch (copyErr) {
                        console.warn('[Autopilot] Veo copy to app bucket failed, using original URI:', copyErr.message);
                    }
                }
                return { gcsUri: finalUri };
            }
            if (b64 && GCS_BUCKET_NAME) {
                const objectName = `videos/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp4`;
                await getStorage().bucket(GCS_BUCKET_NAME).file(objectName)
                    .save(Buffer.from(b64, 'base64'), { contentType: 'video/mp4', resumable: false });
                return { gcsUri: `gs://${GCS_BUCKET_NAME}/${objectName}` };
            }
            throw new Error(extractVeoError(op) || 'Veo returned no video');
        }

        const interaction = await callInteractions(`/${operationName}`, undefined, 'GET');
        const status = interaction?.status;
        if (status === 'completed') {
            const video = extractInteractionVideo(interaction);
            if (video?.uri) {
                let finalUri = video.uri;
                if (GCS_BUCKET_NAME && !finalUri.startsWith(`gs://${GCS_BUCKET_NAME}/`)) {
                    try {
                        finalUri = await copyVideoToBucket(finalUri);
                    } catch (copyErr) {
                        console.warn('[Autopilot] Omni copy to app bucket failed, using original URI:', copyErr.message);
                    }
                }
                return { gcsUri: finalUri };
            }
            if (video?.data && GCS_BUCKET_NAME) {
                const objectName = `videos/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp4`;
                await getStorage().bucket(GCS_BUCKET_NAME).file(objectName)
                    .save(Buffer.from(video.data, 'base64'), { contentType: 'video/mp4', resumable: false });
                return { gcsUri: `gs://${GCS_BUCKET_NAME}/${objectName}` };
            }
            throw new Error('Interaction completed without a video');
        }
        if (status === 'failed' || status === 'cancelled') {
            const err = extractInteractionError(interaction);
            const e = new Error(err?.message || `Interaction ${status}`);
            e.code = err?.code;
            throw e;
        }
    }
};

/**
 * Deterministic FFmpeg local QC on one rendered clip (<150ms, $0):
 *  - Audio-only decode (`-vn`) for silence/cutoff/stall inspection.
 *  - When `checkGreenScreen` is enabled (cutout mode), samples 3 frames
 *    (start, midpoint, near-end) on the SAME downloaded clip so a single
 *    drifting shot triggers an automatic per-clip retry instead of breaking
 *    final compositing.
 */
const inspectClipLocal = async (gcsUri, { hasDialogue = true, checkGreenScreen = false } = {}) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'gh-qc-'));
    try {
        const clipPath = path.join(tmpDir, 'clip.mp4');
        await downloadGcsToFile(gcsUri, clipPath);
        const { stderr: fullStderr } = await execFileAsync('ffmpeg', [
            '-hide_banner', '-i', clipPath, '-vn',
            '-af', 'volumedetect,silencedetect=noise=-35dB:d=0.2',
            '-f', 'null', '-',
        ], { maxBuffer: 4 * 1024 * 1024 });

        const durationSecs = parseFfmpegDuration(fullStderr);
        const [tailStderr, greenScreenQc] = await Promise.all([
            (async () => {
                if (!(durationSecs > 0.5)) return '';
                const tailWindow = Math.min(0.25, durationSecs * 0.15);
                const tailStart = Math.max(0, durationSecs - tailWindow).toFixed(3);
                const tailRes = await execFileAsync('ffmpeg', [
                    '-hide_banner', '-ss', tailStart, '-i', clipPath, '-vn',
                    '-af', 'volumedetect',
                    '-f', 'null', '-',
                ], { maxBuffer: 2 * 1024 * 1024 });
                return tailRes.stderr || '';
            })(),
            checkGreenScreen
                ? measureClipGreenScreen(clipPath, { duration: durationSecs }).catch((err) => {
                    console.warn('[QC] green-screen clip probe skipped:', err.message);
                    return null;
                })
                : Promise.resolve(null),
        ]);

        const parsed = parseFfmpegAudioOutput(fullStderr, tailStderr);
        return {
            audioQc: evaluateAudioQc(parsed, { hasDialogue }),
            greenScreenQc,
        };
    } catch (err) {
        console.warn('[Autopilot] local FFmpeg QC probe skipped:', err.message);
        return { audioQc: null, greenScreenQc: null };
    } finally {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
};

/**
 * Lightweight Gemini 4 Hydrogen (LOW thinking) multimodal audit reading the
 * clip straight from GCS. Fail-open: returns null on transient API error.
 */
const inspectClipMultimodal = async ({ gcsUri, segment, job }) => {
    try {
        const ai = getVertexAIGlobalClient();
        const promptText = buildClipQcPrompt({
            segment,
            gamingDevice: job.spec.gamingDevice,
            avatarPrompt: job.spec.avatarPrompt,
            toneMode: job.spec.toneMode,
        });
        const response = await ai.models.generateContent({
            model: GEMINI_SCRIPT_MODEL,
            contents: [{
                role: 'user',
                parts: [
                    { fileData: { fileUri: gcsUri, mimeType: 'video/mp4' } },
                    { text: promptText },
                ],
            }],
            config: {
                ...scriptThinkingConfig(GEMINI_SCRIPT_MODEL, 'LOW'),
                systemInstruction: 'You are a precise, fair video ad QA reviewer. Mark a defect true only when clearly visible or audible in the clip. Return JSON only.',
                responseMimeType: 'application/json',
                responseSchema: {
                    type: Type.OBJECT,
                    properties: {
                        pass: { type: Type.BOOLEAN },
                        hasPhoneScreenLeak: { type: Type.BOOLEAN },
                        hasUiArtifact: { type: Type.BOOLEAN },
                        speechCutoff: { type: Type.BOOLEAN },
                        speechStallOrRepeat: { type: Type.BOOLEAN },
                        toneMismatch: { type: Type.BOOLEAN },
                        heardTranscript: { type: Type.STRING },
                        summary: { type: Type.STRING },
                        fixHint: { type: Type.STRING },
                    },
                    required: [
                        'pass',
                        'hasPhoneScreenLeak',
                        'hasUiArtifact',
                        'speechCutoff',
                        'speechStallOrRepeat',
                        'toneMismatch',
                        'heardTranscript',
                        'summary',
                        'fixHint',
                    ],
                },
            },
        });
        const parsed = JSON.parse(response.text || '{}');
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (err) {
        console.warn('[Autopilot] multimodal QC skipped:', err.message);
        return null;
    }
};

/** Run FFmpeg audio + green-screen QC + Gemini multimodal QC in parallel and combine results. */
const runClipQc = async ({ gcsUri, segment, job }) => {
    const hasDialogue = Boolean(String(segment?.dialogue || '').replace(/^\s*\[[^\]]*\]\s*/, '').trim());
    const checkGreenScreen = Boolean(job?.spec?.removeBackground);
    const [{ audioQc, greenScreenQc }, modelQc] = await Promise.all([
        inspectClipLocal(gcsUri, { hasDialogue, checkGreenScreen }),
        inspectClipMultimodal({ gcsUri, segment, job }),
    ]);
    return {
        ...combineQcResults({ audioQc, modelQc, greenScreenQc }),
        audioMetrics: audioQc?.metrics || null,
        greenScreen: greenScreenQc || null,
    };
};

/**
 * When QC catches an end-of-clip speech cutoff, trim ~15% from ONLY that shot's
 * dialogue before retrying so the retake finishes cleanly with breathing room.
 */
const shortenDialogueForQcRetry = async ({ segment, job, isFinalShot }) => {
    const clean = String(segment?.dialogue || '').replace(/^\s*\[[^\]]*\]\s*/, '').trim();
    const words = clean ? clean.split(/\s+/).filter(Boolean).length : 0;
    const cjk = (clean.match(/[\u3400-\u9FFF]/g) || []).length;
    if (words < 7 && cjk < 10) return null;

    try {
        const ai = getVertexAIGlobalClient();
        const resp = await ai.models.generateContent({
            model: GEMINI_SCRIPT_MODEL,
            contents: [{
                role: 'user',
                parts: [{
                    text: buildQcShortenDialoguePrompt({
                        segment,
                        pacing: job.spec.dialoguePacing || 'Normal',
                        isFinalShot,
                    }),
                }],
            }],
            config: {
                ...scriptThinkingConfig(GEMINI_SCRIPT_MODEL, 'LOW'),
                systemInstruction: 'Shorten the spoken line by about 15% while preserving meaning, emotion, and any call to action. Return JSON only.',
                responseMimeType: 'application/json',
                responseSchema: {
                    type: Type.OBJECT,
                    properties: { dialogue: { type: Type.STRING } },
                    required: ['dialogue'],
                },
            },
        });
        const out = JSON.parse(resp.text || '{}');
        const shortened = String(out?.dialogue || '').replace(/^\s*\[[^\]]*\]\s*/, '').trim();
        if (shortened && shortened.length < clean.length) {
            return shortened.slice(0, 1000);
        }
    } catch (err) {
        console.warn('[Autopilot] QC dialogue trim skipped:', err.message);
    }
    return null;
};

/**
 * Slice the newly generated tail from an Omni 1.2 `extend` output (which
 * concatenates the previous clip + the new 3–10 s extension) and persist it
 * to GCS as a standalone clip so per-clip QC and >40 s multi-shot chains work.
 */
const sliceExtendedClipToBucket = async ({ extendedGcsUri, prevClipGcsUri }) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'gh-ext-'));
    try {
        const prevPath = path.join(tmpDir, 'prev.mp4');
        const extPath = path.join(tmpDir, 'extended.mp4');
        const tailPath = path.join(tmpDir, 'tail.mp4');

        await Promise.all([
            downloadGcsToFile(prevClipGcsUri, prevPath),
            downloadGcsToFile(extendedGcsUri, extPath),
        ]);

        const prevProbe = await probeClipStreams(prevPath);
        const extProbe = await probeClipStreams(extPath);
        const cutPoint = prevProbe.videoDuration || prevProbe.duration;
        if (!(cutPoint > 0) || extProbe.duration <= cutPoint + 1.5) {
            throw new Error(
                `Extended output (${extProbe.duration.toFixed(2)}s) is not longer than input (${cutPoint.toFixed(2)}s)`
            );
        }

        const fps = prevProbe.fps > 0 ? Math.round(prevProbe.fps) : 24;
        const sliced = await sliceVideoTail(extPath, cutPoint, tailPath, { fps });
        if (!(sliced.duration >= 2.0)) {
            throw new Error(`Sliced extension too short (${sliced.duration.toFixed(2)}s)`);
        }

        const objectName = `videos/ext-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp4`;
        await getStorage().bucket(GCS_BUCKET_NAME).upload(tailPath, {
            destination: objectName,
            metadata: { contentType: 'video/mp4' },
        });
        const gcsUri = `gs://${GCS_BUCKET_NAME}/${objectName}`;
        console.log(
            `[Autopilot] Omni extend sliced ${extProbe.duration.toFixed(2)}s @ ${cutPoint.toFixed(2)}s `
            + `→ ${sliced.duration.toFixed(2)}s (${gcsUri})`
        );
        return gcsUri;
    } finally {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
};

/**
 * Generate a same-person concerned/serious start frame from the user-approved
 * avatar via Nano Banana 3 so tragic/crisis shots never open with a smile.
 */
const generateMoodStartFrame = async (job, moodKey) => {
    const avatarIdx = Number(String(moodKey || '').split(':')[0]);
    const baseAvatarUri = job.avatar?.candidates?.find((c) => c.idx === avatarIdx)?.gcsUri
        || avatarUriForVariant(job, 0);
    if (!baseAvatarUri) throw new Error('No base avatar available for mood start frame');

    const base64 = await gcsObjectToBase64(baseAvatarUri);
    const ratio = avatarRatioFor(job.spec);
    const removeBackground = Boolean(job.spec.removeBackground);
    const useNativeTransparent = removeBackground && isNanoBanana3(AVATAR_IMAGE_MODEL);
    const ai = getVertexAIGlobalClient();
    const attempts = removeBackground ? 1 + GREENSCREEN_RETRIES : 1;
    let bestFallback = null;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
        const promptText = buildMoodStartFramePrompt({
            userPrompt: job.spec.avatarPrompt,
            gamingDevice: job.spec.gamingDevice,
            removeBackground,
            transparentNative: useNativeTransparent,
            retryAttempt: attempt - 1,
        });
        const response = await generateCutoutAwareImage({
            ai,
            modelId: AVATAR_IMAGE_MODEL,
            parts: [
                { text: promptText },
                { inlineData: { mimeType: imageMimeFromUri(baseAvatarUri), data: base64 } },
            ],
            aspectRatio: ratio,
            attempt,
            transparent: useNativeTransparent,
        });
        const part = extractGeneratedImagePart(response);
        if (!part) continue;
        const out = {
            imageData: part.inlineData.data,
            mimeType: part.inlineData.mimeType || (useNativeTransparent ? 'image/png' : 'image/jpeg'),
        };
        if (!removeBackground) {
            const gcsUri = await uploadImageToBucket({
                base64: out.imageData,
                mimeType: out.mimeType,
                label: 'autopilot-mood-serious',
                prefix: `autopilot/${job.id}`,
            });
            return gcsUri;
        }
        let check = null;
        try {
            check = await validateCutoutImage(
                Buffer.from(out.imageData, 'base64'),
                { expectTransparent: useNativeTransparent }
            );
        } catch (err) {
            console.warn('[Autopilot] mood frame cutout check failed:', err.message);
        }
        if (!check || check.ok) {
            return uploadImageToBucket({
                base64: out.imageData,
                mimeType: out.mimeType,
                label: 'autopilot-mood-serious',
                prefix: `autopilot/${job.id}`,
            });
        }
        if (!bestFallback || check.fraction > (bestFallback.greenScreen?.fraction ?? -1)) {
            bestFallback = { ...out, greenScreen: check };
        }
    }
    if (bestFallback) {
        return uploadImageToBucket({
            base64: bestFallback.imageData,
            mimeType: bestFallback.mimeType,
            label: 'autopilot-mood-serious',
            prefix: `autopilot/${job.id}`,
        });
    }
    throw new Error('Mood start frame generation returned no image');
};

/**
 * Cache of transparent PNG start frames flattened onto pure #00FF00 for video
 * generation (keyed by source GCS URI, storing the in-flight Promise so
 * parallel Autopilot workers share one download + flatten + upload).
 */
const flattenedStartFrameCache = new Map();
const ensureVideoStartFrameUri = async (frameUri, { jobId } = {}) => {
    if (!frameUri || imageMimeFromUri(frameUri) !== 'image/png') {
        return { uri: frameUri, flattened: false };
    }
    const existing = flattenedStartFrameCache.get(frameUri);
    if (existing) return existing;

    const promise = (async () => {
        const buf = await gcsObjectToBuffer(frameUri);
        const prep = await prepareCutoutStartFrame(buf);
        if (!prep.flattened) {
            return { uri: frameUri, flattened: false };
        }
        const flatUri = await uploadImageToBucket({
            base64: prep.buffer.toString('base64'),
            mimeType: 'image/png',
            label: 'startframe-green',
            prefix: jobId ? `autopilot/${jobId}` : 'frames',
        });
        if (!flatUri) {
            throw new Error('Failed to store flattened #00FF00 start frame');
        }
        console.log(
            `[Autopilot] ${jobId || 'job'} flattened transparent start frame `
            + `(${(prep.transparentFraction * 100).toFixed(1)}% alpha) onto #00FF00 → ${flatUri}`
        );
        return { uri: flatUri, flattened: true };
    })();

    if (flattenedStartFrameCache.size > 200) {
        const oldestKey = flattenedStartFrameCache.keys().next().value;
        if (oldestKey) flattenedStartFrameCache.delete(oldestKey);
    }
    flattenedStartFrameCache.set(frameUri, promise);
    try {
        return await promise;
    } catch (err) {
        flattenedStartFrameCache.delete(frameUri);
        throw err;
    }
};

/**
 * Render a single video take:
 *  - When `prevClipUri` is supplied (v1.8 seamless continuity, <=10s Omni 1.2),
 *    extends natively from the previous clip and slices out the new tail so
 *    voice timbre, lighting, and hand/phone pose continue seamlessly.
 *  - Falls back cleanly to image-to-video from `frameUri` (and <=8s Veo rescue
 *    on RAI exhaustion) if extend fails.
 */
const renderSingleClipTake = async ({
    job,
    variantIdx,
    clipIdx,
    segment,
    frameUri,
    prevClipUri = null,
    ratio,
    secs,
    removeBackground = Boolean(job.spec.removeBackground),
    qcFeedback = [],
}) => {
    const canExtend = Boolean(prevClipUri)
        && isInteractionsModel(VIDEO_MODEL_DEFAULT)
        && /omni-1\.[12]/i.test(VIDEO_MODEL_DEFAULT)
        && secs <= 10;

    if (canExtend) {
        const maxExtendAttempts = 1 + Math.min(1, VIDEO_BLOCK_RETRIES_DEFAULT);
        for (let extAttempt = 1; extAttempt <= maxExtendAttempts; extAttempt += 1) {
            const extendPrompt = buildClipVideoPrompt({
                segment,
                gamingDevice: job.spec.gamingDevice,
                avatarPrompt: job.spec.avatarPrompt,
                toneMode: job.spec.toneMode,
                removeBackground,
                softened: extAttempt > 1,
                isExtension: true,
                qcFeedback,
            });
            try {
                const interactionId = await startOmniExtendInteraction({
                    modelId: VIDEO_MODEL_DEFAULT,
                    prompt: extendPrompt,
                    prevVideoUri: prevClipUri,
                    secs,
                });
                const { gcsUri: rawExtendedUri } = await awaitVideoHandle({
                    operationName: interactionId,
                    api: 'interactions',
                });
                const slicedUri = await sliceExtendedClipToBucket({
                    extendedGcsUri: rawExtendedUri,
                    prevClipGcsUri: prevClipUri,
                });
                return { gcsUri: slicedUri, usedVeo: false, veoReserved: false, extended: true };
            } catch (err) {
                const blocked = isRaiBlockError(err.code, err.message);
                console.warn(
                    `[Autopilot] ${job.id} v${variantIdx} clip ${clipIdx} Omni extend `
                    + `attempt ${extAttempt}/${maxExtendAttempts} failed (${err.code || err.message}); `
                    + `${blocked && extAttempt < maxExtendAttempts ? 'retrying extend' : 'falling back to image-to-video'}`
                );
                if (!blocked) break;
            }
        }
    }

    let attempt = 0;
    let lastErr = null;
    // Omni's RAI filter rejects photorealistic people non-deterministically;
    // retries soften the framing on attempt >= 2 to clear close-up triggers.
    const maxOmniAttempts = 1 + VIDEO_BLOCK_RETRIES_DEFAULT;
    while (attempt < maxOmniAttempts) {
        attempt += 1;
        const prompt = buildClipVideoPrompt({
            segment,
            gamingDevice: job.spec.gamingDevice,
            avatarPrompt: job.spec.avatarPrompt,
            toneMode: job.spec.toneMode,
            removeBackground,
            softened: attempt > 1,
            qcFeedback,
        });
        try {
            const started = await beginVideoJob({
                primaryModel: VIDEO_MODEL_DEFAULT,
                prompt,
                frameUri,
                ratio,
                secs,
                wantedResolution: VIDEO_RESOLUTION_DEFAULT,
                durationSeconds: secs,
                blockRetries: 0,
                noLastResort: true,
            });
            const { gcsUri } = await awaitVideoHandle(started);
            return { gcsUri, usedVeo: started.api === 'veo', veoReserved: false, extended: false };
        } catch (err) {
            lastErr = err;
            const blocked = isRaiBlockError(err.code, err.message);
            if (!blocked) break;
            console.warn(`[Autopilot] ${job.id} v${variantIdx} clip ${clipIdx} blocked (${err.code || 'rai'}), attempt ${attempt}/${maxOmniAttempts}`);
        }
    }

    // Veo honours personGeneration: allow_adult, which is why it is kept as the
    // rescue for <= 8s clips (Veo 3.1 only supports 4/6/8s). Clips > 8s stay on
    // Omni 1.2 so they never fail with an invalid Veo duration.
    const canRescueWithVeo = Boolean(VIDEO_MODEL_LAST_RESORT) && secs <= 8;
    let reserved = null;
    if (canRescueWithVeo) {
        let granted = false;
        reserved = await commitJobUpdate(job.id, (cur) => {
            const r = reserveVeo(cur);
            granted = r.ok;
            return r.ok ? r.job : null;
        });
        if (!granted) reserved = null;
    }
    if (reserved) {
        console.log(`[Autopilot] ${job.id} v${variantIdx} clip ${clipIdx} → Veo rescue `
            + `(${reserved.counters.veoUsed}/${reserved.veoBudget})`);
        const imageBase64 = await gcsObjectToBase64(frameUri);
        const rescuePrompt = buildClipVideoPrompt({
            segment,
            gamingDevice: job.spec.gamingDevice,
            avatarPrompt: job.spec.avatarPrompt,
            toneMode: job.spec.toneMode,
            removeBackground,
            softened: true,
            qcFeedback,
        });
        const op = await startVeoOperation({
            modelId: VIDEO_MODEL_LAST_RESORT,
            prompt: rescuePrompt,
            imageBase64,
            imageMimeType: imageMimeFromUri(frameUri),
            ratio,
            durationSeconds: snapVeoDuration(secs),
        });
        const { gcsUri } = await awaitVideoHandle({ operationName: op, api: 'veo' });
        return { gcsUri, usedVeo: true, veoReserved: true, extended: false };
    }

    if (canRescueWithVeo) {
        throw new Error(`${lastErr?.message || 'clip failed'} — the Veo budget for this batch `
            + `(${job.veoBudget} clips) is spent, so no further pay-as-you-go retries were made`);
    }
    throw lastErr || new Error('Clip generation failed');
};

/**
 * Produce one clip for a variant, gated by v1.7 automated clip QC and v1.8
 * seamless Omni 1.2 extend + emotion-matched mood start frames.
 */
const produceAutopilotClip = async (job, variantIdx, clipIdx) => {
    const variant = job.variants.find((v) => v.idx === variantIdx);
    const segment = variant.scriptSegments[clipIdx];
    const rawFrameUri = startFrameUriForClip(job, variantIdx, clipIdx);
    if (!rawFrameUri) throw new Error('No approved avatar for this variant');

    // Transparent RGBA PNG cutouts (from Nano Banana 3 or user upload) are
    // flattened onto exact #00FF00 right before video generation so Omni 1.2 /
    // Veo preserve a zero-spill chroma-key backdrop while the stored avatar stays
    // a clean transparent cutout.
    let frameUri = rawFrameUri;
    let frameFlattened = false;
    try {
        const prepared = await ensureVideoStartFrameUri(rawFrameUri, { jobId: job.id });
        frameUri = prepared.uri;
        frameFlattened = prepared.flattened;
    } catch (flatErr) {
        console.warn(`[Autopilot] ${job.id} start-frame flatten skipped:`, flatErr.message);
    }
    const effectiveRemoveBg = Boolean(job.spec.removeBackground || frameFlattened);

    const ratio = job.spec.layoutType === 'stacked'
        ? (job.spec.targetRatio === '9:16' ? '16:9' : '9:16')
        : job.spec.targetRatio;

    const prevClipUri = (job.spec.seamlessContinuity && clipIdx > 0)
        ? (variant.clipUris[clipIdx - 1] || null)
        : null;
    const maxSecs = maxDurationForVideoModel(VIDEO_MODEL_DEFAULT);
    const secs = Math.min(maxSecs, Math.max(3, Math.round(Number(segment.duration) || 8)));
    const isFinalShot = clipIdx === variant.scriptSegments.length - 1;

    const maxQcRetries = AUTOPILOT_QC_ENABLED ? AUTOPILOT_QC_MAX_RETRIES : 0;
    const candidates = [];
    let workingSegment = segment;
    let qcFeedback = [];
    let initialFailedIssues = [];
    let anyUsedVeo = false;
    let anyVeoReserved = false;

    for (let qcAttempt = 0; qcAttempt <= maxQcRetries; qcAttempt += 1) {
        let take;
        try {
            take = await renderSingleClipTake({
                job,
                variantIdx,
                clipIdx,
                segment: workingSegment,
                frameUri,
                prevClipUri,
                ratio,
                secs,
                removeBackground: effectiveRemoveBg,
                qcFeedback,
            });
        } catch (err) {
            if (candidates.length > 0) {
                console.warn(
                    `[Autopilot] ${job.id} v${variantIdx} clip ${clipIdx} QC retry `
                    + `${qcAttempt}/${maxQcRetries} failed (${err.message}); keeping best prior take`
                );
                break;
            }
            throw err;
        }

        if (take.usedVeo) anyUsedVeo = true;
        if (take.veoReserved) anyVeoReserved = true;

        if (!AUTOPILOT_QC_ENABLED) {
            return {
                gcsUri: take.gcsUri,
                usedVeo: anyUsedVeo,
                veoReserved: anyVeoReserved,
                extended: Boolean(take.extended),
                qc: null,
                updatedDialogue: null,
            };
        }

        const qc = await runClipQc({ gcsUri: take.gcsUri, segment: workingSegment, job });
        candidates.push({
            ...take,
            qc,
            dialogue: workingSegment.dialogue,
        });

        console.log(
            `[Autopilot] ${job.id} v${variantIdx} clip ${clipIdx} QC `
            + `(take ${qcAttempt + 1}/${1 + maxQcRetries}${take.extended ? ', extend' : ''}): `
            + `pass=${qc.pass} score=${qc.score} issues=[${qc.issues.join(',')}] ${qc.summary}`
        );

        if (qc.pass || !qc.checked) break;
        if (qcAttempt === 0) initialFailedIssues = [...qc.issues];
        if (qcAttempt >= maxQcRetries) break;

        const serious = isSeriousMood(workingSegment.sceneMood, job.spec.toneMode);
        qcFeedback = buildQcRetryGuidance({
            issues: qc.issues,
            fixHint: qc.fixHint,
            serious,
        });

        if (qc.issues.includes('speech_cutoff')) {
            const trimmed = await shortenDialogueForQcRetry({
                segment: workingSegment,
                job,
                isFinalShot,
            });
            if (trimmed) {
                console.log(
                    `[Autopilot] ${job.id} v${variantIdx} clip ${clipIdx} QC cutoff trim: `
                    + `"${workingSegment.dialogue}" → "${trimmed}"`
                );
                workingSegment = { ...workingSegment, dialogue: trimmed };
            }
        }
    }

    const winner = selectBestClipCandidate(candidates);
    const retriesUsed = Math.max(0, candidates.length - 1);
    const repairedIssues = winner.qc?.pass ? initialFailedIssues : [];

    return {
        gcsUri: winner.gcsUri,
        usedVeo: anyUsedVeo,
        veoReserved: anyVeoReserved,
        extended: Boolean(winner.extended),
        qc: compactClipQcRecord({
            qc: winner.qc,
            retries: retriesUsed,
            repairedIssues,
        }),
        updatedDialogue: winner.dialogue !== segment.dialogue ? winner.dialogue : null,
    };
};

/**
 * Turn a variant's clips into the deliverable: concatenate, burn subtitles if
 * asked, composite over the gameplay unless the layout is streamer-only, and
 * persist the result.
 */
const deliverAutopilotVariant = async (job, variantIdx) => {
    const variant = job.variants.find((v) => v.idx === variantIdx);
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), `gh-ap-${job.id}-${variantIdx}-`));
    try {
        // 1. clips → local files
        const localClips = [];
        for (let i = 0; i < variant.clipUris.length; i += 1) {
            const p = path.join(tmpDir, `clip-${String(i).padStart(3, '0')}.mp4`);
            await downloadGcsToFile(variant.clipUris[i], p);
            localClips.push(p);
        }

        // 2. concatenate
        let streamerTrack = path.join(tmpDir, 'streamer.mp4');
        await concatClipFiles(localClips, streamerTrack, tmpDir);

        // 3. optional burned-in subtitles, built server-side from the shot list.
        //
        // For a composite they are burned onto the finished frame inside the
        // compositing encode, styled for the real output size by the same
        // buildAssFromSrt the wizard's subtitle pass uses — so both paths produce the
        // same subtitles, and there is no extra encode. Streamer-only has no
        // composite to ride on; there the streamer track *is* the frame, so it keeps
        // the dedicated pass.
        const wantSubtitles = Boolean(job.spec.subtitles);
        const isComposite = job.spec.layoutType !== 'streamer-only';
        let subtitlesAss = null;
        if (wantSubtitles) {
            const srt = segmentsToSrt(variant.scriptSegments);
            if (isComposite) {
                subtitlesAss = ({ width, height, avoid }) => buildAssFromSrt(srt, { width, height }, { avoid });
            } else {
                streamerTrack = await burnSrtIntoVideo(streamerTrack, srt, tmpDir, 'streamer-sub.mp4');
            }
        }

        // 4. composite (or not, for streamer-only)
        let deliverable = streamerTrack;
        if (isComposite) {
            const gameplayLocal = path.join(tmpDir, 'gameplay.src');
            const recording = gameplayForVariant(job, variantIdx);
            if (!recording) throw new Error('No recording for this variant');
            await downloadGcsToFile(recording.gcsUri, gameplayLocal);
            deliverable = path.join(tmpDir, 'final.mp4');
            await composeVideo({
                gameplayPath: gameplayLocal,
                streamerPath: streamerTrack,
                outputPath: deliverable,
                layout: job.spec.layoutType,
                targetRatio: job.spec.targetRatio,
                pipPlacement: job.spec.pipPlacement,
                stackedPlacement: job.spec.stackedPlacement,
                volumes: job.spec.volumes,
                removeBackground: Boolean(job.spec.removeBackground),
                subtitlesAss,
            });
        } else {
            // Validation gate still applies: the concatenation must be playable.
            const meta = await probeMedia(deliverable);
            if (!(meta.duration > 0)) throw new Error('Concatenated video has no duration');
        }

        // 5. persist
        const gcsUri = await uploadExportToBucket({
            localPath: deliverable,
            ext: 'mp4',
            contentType: 'video/mp4',
            label: `autopilot-${job.id}-v${variantIdx}`,
        });
        if (!gcsUri) throw new Error('Failed to store the finished video');
        console.log(`[Autopilot] ${job.id} v${variantIdx} delivered → ${gcsUri}`);
        return gcsUri;
    } finally {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
};

// ── job store ────────────────────────────────────────────────────────────────
// Datastore is the source of truth rather than process memory: Cloud Run is
// multi-instance and an instance can disappear mid-batch. Everything needed to
// resume sits in the entity, and the heavy fields are unindexed to stay clear of
// the 1500-byte limit on indexed properties.
const AUTOPILOT_JOB_KIND = 'AutopilotJob';

const jobToEntity = (job) => ({
    key: getDb().key([AUTOPILOT_JOB_KIND, job.id]),
    data: {
        ownerEmail: job.ownerEmail,
        status: job.status,
        variantCount: job.spec.variantCount,
        doneCount: job.variants.filter((v) => v.stage === VARIANT_STAGE.DONE).length,
        failedCount: job.variants.filter((v) => v.stage === VARIANT_STAGE.FAILED).length,
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
        // One JSON blob per section. Naming a parent in excludeFromIndexes does
        // not cover its children, so keeping them as strings sidesteps the whole
        // class of "property is longer than 1500 bytes" failures.
        spec: JSON.stringify(job.spec),
        avatar: JSON.stringify(job.avatar),
        variants: JSON.stringify(job.variants),
        counters: JSON.stringify(job.counters || {}),
        leases: JSON.stringify(job.leases || {}),
        veoBudget: job.veoBudget || 0,
        error: job.error ? String(job.error).slice(0, 500) : null,
    },
    excludeFromIndexes: ['spec', 'avatar', 'variants', 'counters', 'leases', 'error'],
});

const entityToJob = (entity) => {
    if (!entity) return null;
    const key = entity[Datastore.KEY];
    const parse = (v, dflt) => {
        try { return v ? JSON.parse(v) : dflt; } catch { return dflt; }
    };
    return {
        id: String(key?.name || ''),
        ownerEmail: entity.ownerEmail,
        status: entity.status,
        createdAt: entity.createdAt,
        updatedAt: entity.updatedAt,
        spec: parse(entity.spec, {}),
        avatar: parse(entity.avatar, { candidates: [], approvedIdx: [], regenCount: 0 }),
        variants: parse(entity.variants, []),
        counters: parse(entity.counters, { veoUsed: 0 }),
        leases: parse(entity.leases, {}),
        veoBudget: Number(entity.veoBudget) || 0,
        error: entity.error || null,
    };
};

const saveJob = async (job) => {
    const db = getDb();
    if (!db) throw new Error('Datastore is not configured; Autopilot needs it to resume jobs');
    await db.save(jobToEntity(job));
    return job;
};

/**
 * Apply a change to a job inside a transaction, retrying on contention.
 *
 * Necessary because several workers progress one batch at once and the entity is
 * written whole. A plain load → mutate → save loses updates: an observed run had
 * the clip count going backwards (11/12 → 10/12) and a failed variant reverting
 * to running, because the last writer clobbered its peers.
 *
 * The expensive generation happens *outside* this call; only the short checkpoint
 * is transactional. `mutate` receives freshly-read state and must be a pure
 * function of it, so a retry re-derives the same delta safely.
 */
const commitJobUpdate = async (jobId, mutate, { attempts = 6 } = {}) => {
    const db = getDb();
    if (!db) throw new Error('Datastore is not configured');
    let lastErr = null;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
        const tx = db.transaction();
        try {
            await tx.run();
            const [entity] = await tx.get(db.key([AUTOPILOT_JOB_KIND, jobId]));
            const current = entityToJob(entity);
            if (!current) { await tx.rollback(); return null; }

            const next = mutate(current);
            if (!next) { await tx.rollback(); return current; }

            tx.save(jobToEntity(next));
            await tx.commit();
            return next;
        } catch (err) {
            lastErr = err;
            await tx.rollback().catch(() => {});
            // Contention is expected with a full worker pool; back off and re-read.
            const wait = 60 * (2 ** attempt) + Math.floor(Math.random() * 80);
            await new Promise((r) => setTimeout(r, wait));
        }
    }
    throw lastErr || new Error('Could not commit the job update');
};

const loadJob = async (id) => {
    const db = getDb();
    if (!db) return null;
    const [entity] = await db.get(db.key([AUTOPILOT_JOB_KIND, id]));
    return entityToJob(entity);
};

/** Jobs belong to their creator; a foreign id is reported as missing, not denied. */
const loadOwnedJob = async (id, ownerEmail) => {
    const job = await loadJob(id);
    if (!job || job.ownerEmail !== ownerEmail) return null;
    return job;
};

const listJobs = async (ownerEmail, limit = 50) => {
    const db = getDb();
    if (!db) return [];
    const query = db.createQuery(AUTOPILOT_JOB_KIND).filter('ownerEmail', '=', ownerEmail);
    const [entities] = await db.runQuery(query);
    return entities
        .map(entityToJob)
        .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))
        .slice(0, limit);
};

// ── executor ─────────────────────────────────────────────────────────────────
// One tick performs at most one unit of work and then checkpoints. Keeping the
// unit small is what makes a lost instance cheap: at worst one clip is redone.

/**
 * Actions currently being executed in this instance, keyed jobId + action.
 *
 * Claiming at action granularity (not per job) is what allows several workers on
 * one batch: an earlier attempt locked per job and silently serialised the whole
 * pipeline — 12 clips took 608 s because only one ever ran at a time.
 */
const claimedActions = new Set();
const claimKey = (jobId, action) => `${jobId}#${actionKey(action)}`;

const renderAvatarCandidates = async (job, count = 1) => {
    const ratio = avatarRatioFor(job.spec);
    const out = [];
    for (let i = 0; i < count; i += 1) {
        const { imageData, mimeType } = await generateAvatarImage({
            prompt: job.spec.avatarPrompt,
            aspectRatio: ratio,
            referenceGcsUri: job.spec.avatarRefGcsUri,
            removeBackground: Boolean(job.spec.removeBackground),
            gamingDevice: job.spec.gamingDevice,
        });
        const gcsUri = await uploadImageToBucket({
            base64: imageData,
            mimeType: mimeType || 'image/png',
            label: 'autopilot-avatar',
            prefix: `autopilot/${job.id}`,
        });
        if (!gcsUri) throw new Error('Failed to store the avatar candidate');
        out.push({ gcsUri });
        recordGenerationLog({
            userEmail: job.ownerEmail,
            type: 'image',
            model: AVATAR_IMAGE_MODEL,
            status: 'success',
            meta: { source: 'autopilot', jobId: job.id, aspectRatio: ratio },
        }).catch(() => {});
    }
    return out;
};

/**
 * The avatar aspect ratio is dictated by the layout: a stacked layout needs the
 * streamer in the opposite orientation to the finished video.
 */
const avatarRatioFor = (spec) => {
    if (spec.layoutType === 'stacked') return spec.targetRatio === '9:16' ? '16:9' : '9:16';
    return spec.targetRatio;
};

/**
 * Advance a job by one step.
 *
 * Returns the (possibly unchanged) job. `awaiting_avatar` returns immediately —
 * nextAction never yields work at the gate, so this function is safe to call
 * from the poll endpoint and the resume sweep alike.
 */
// Identifies this process in leases. Each action also gets its own token, so two
// workers on the same instance cannot mistake each other's lease for their own.
const INSTANCE_ID = randomUUID().slice(0, 8);
const LEASE_RENEW_MS = 60 * 1000;

/** Actions nobody should pick: claimed here, or leased by any instance. */
const takenActions = (job) => {
    const local = [...claimedActions]
        .filter((k) => k.startsWith(`${job.id}#`))
        .map((k) => k.slice(job.id.length + 1));
    return new Set([...local, ...activeLeaseKeys(job)]);
};

/**
 * Advance a job by one step.
 *
 * Returns the (possibly unchanged) job. `awaiting_avatar` returns immediately —
 * nextAction never yields work at the gate, so this function is safe to call
 * from the poll endpoint and the resume sweep alike.
 *
 * The action is leased on the job entity before any work starts, so only one
 * worker on any instance performs it; the result and the release are written in
 * one transaction.
 */
const tickJob = async (jobId, presetAction = null) => {
    let job = await loadJob(jobId);
    if (!job) return { skipped: 'missing' };

    const action = presetAction || nextAction(job, { exclude: takenActions(job) });
    if (action.type === ACTION.WAIT_APPROVAL || action.type === ACTION.NOTHING) {
        return { action: action.type, job };
    }

    const key = claimKey(jobId, action);
    if (claimedActions.has(key)) return { skipped: 'in-flight' };
    claimedActions.add(key);

    const owner = `${INSTANCE_ID}:${randomUUID().slice(0, 8)}`;
    let heartbeat = null;
    try {
        let leaseResult = null;
        const leased = await commitJobUpdate(jobId, (cur) => {
            leaseResult = acquireLease(cur, action, owner);
            return leaseResult.ok ? leaseResult.job : null;
        });
        if (!leased || !leaseResult?.ok) {
            return { skipped: leaseResult?.reason || 'leased', job: leased };
        }
        job = leased;

        // Keep the lease alive while the work runs. If it is lost (an instance
        // stalled past the TTL and another took over) the work still finishes,
        // but the guarded commits below make sure only the first result counts.
        heartbeat = setInterval(() => {
            commitJobUpdate(jobId, (cur) => {
                const r = renewLease(cur, action, owner);
                if (!r.ok) console.warn(`[Autopilot] ${jobId} lost lease on ${actionKey(action)}`);
                return r.ok ? r.job : null;
            }).catch((err) => console.warn(`[Autopilot] ${jobId} lease renewal failed:`, err.message));
        }, LEASE_RENEW_MS);
        heartbeat.unref?.();

        const finish = (apply) => commitJobUpdate(jobId, (cur) => releaseLease(apply(cur) || cur, action, owner));

        if (action.type === ACTION.GENERATE_AVATAR) {
            const candidates = await renderAvatarCandidates(job, 1);
            const updated = await finish((cur) => setAvatarCandidates(cur, candidates));
            return { action: action.type, job: updated };
        }

        if (action.type === ACTION.GENERATE_MOOD_FRAME) {
            let moodUri = '';
            try {
                moodUri = (await generateMoodStartFrame(job, action.moodKey)) || '';
                console.log(`[Autopilot] ${job.id} mood start frame (${action.moodKey}) → ${moodUri || 'none'}`);
                if (moodUri) {
                    recordGenerationLog({
                        userEmail: job.ownerEmail,
                        type: 'image',
                        model: AVATAR_IMAGE_MODEL,
                        status: 'success',
                        meta: { source: 'autopilot-mood', jobId: job.id, moodKey: action.moodKey },
                    }).catch(() => {});
                }
            } catch (moodErr) {
                // Fail-open: never block clips if mood start-frame generation fails;
                // record '' so workers immediately proceed with the approved avatar.
                console.warn(`[Autopilot] ${job.id} mood start frame (${action.moodKey}) skipped:`, moodErr.message);
            }
            const updated = await finish((cur) => applyMoodFrame(cur, action.moodKey, moodUri));
            return { action: action.type, job: updated };
        }

        if (action.type === ACTION.FINALISE) {
            const updated = await finish((cur) => finalise(cur));
            if (updated) console.log(`[Autopilot] ${updated.id} → ${updated.status}`);
            return { action: action.type, job: updated };
        }

        const idx = action.variantIdx;
        try {
            if (action.type === ACTION.GENERATE_SCRIPT) {
                const segments = await generateAutopilotScript(job, idx);
                let scriptError = null;
                const updated = await finish((cur) => {
                    const r = applyScript(cur, idx, segments, {
                        maxClipsPerJob: AUTOPILOT_MAX_CLIPS_PER_JOB,
                        veoBudgetOverride: AUTOPILOT_VEO_CLIP_BUDGET,
                    });
                    if (r.ok) return r.job;
                    scriptError = r.error;
                    // A fatal result already carries the failed job (clip ceiling).
                    return r.fatal ? r.job : failVariant(cur, idx, r.error);
                });
                recordGenerationLog({
                    userEmail: job.ownerEmail,
                    type: 'script',
                    model: GEMINI_SCRIPT_MODEL,
                    status: scriptError ? 'failed' : 'success',
                    meta: { source: 'autopilot', jobId: job.id, variantIdx: idx, shots: segments.length },
                }).catch(() => {});
                return { action: action.type, job: updated, error: scriptError };
            }

            if (action.type === ACTION.GENERATE_CLIP) {
                const { gcsUri, usedVeo, veoReserved, extended, qc, updatedDialogue } = await produceAutopilotClip(
                    job,
                    idx,
                    action.clipIdx
                );
                const updated = await finish(
                    (cur) => applyClip(cur, idx, action.clipIdx, gcsUri, {
                        usedVeo,
                        veoReserved,
                        qc,
                        updatedDialogue,
                    })
                );
                recordGenerationLog({
                    userEmail: job.ownerEmail,
                    type: 'video',
                    model: usedVeo ? VIDEO_MODEL_LAST_RESORT : VIDEO_MODEL_DEFAULT,
                    status: 'success',
                    meta: {
                        source: 'autopilot',
                        jobId: job.id,
                        variantIdx: idx,
                        clipIdx: action.clipIdx,
                        extended: Boolean(extended),
                        qcPass: qc ? Boolean(qc.pass) : null,
                        qcRetries: qc ? Number(qc.retries || 0) : 0,
                    },
                }).catch(() => {});
                return { action: action.type, job: updated };
            }

            if (action.type === ACTION.COMPOSE) {
                const finalUri = await deliverAutopilotVariant(job, idx);
                const updated = await finish((cur) => applyCompose(cur, idx, finalUri));
                recordGenerationLog({
                    userEmail: job.ownerEmail,
                    type: 'export',
                    model: 'ffmpeg-compose',
                    status: 'success',
                    meta: {
                        source: 'autopilot',
                        jobId: job.id,
                        variantIdx: idx,
                        aspectRatio: job.spec.targetRatio,
                        layoutType: job.spec.layoutType,
                        seamlessContinuity: Boolean(job.spec.seamlessContinuity),
                    },
                }).catch(() => {});
                return { action: action.type, job: updated };
            }
        } catch (err) {
            console.error(`[Autopilot] ${jobId} variant ${idx} failed:`, err.message);
            // failAction ignores a failure for work that is no longer this worker's
            // to report — another worker may already have succeeded at it.
            const updated = await finish((cur) => failAction(cur, action, owner, err.message));
            recordGenerationLog({
                userEmail: job.ownerEmail,
                type: action.type === ACTION.GENERATE_SCRIPT ? 'script'
                    : action.type === ACTION.COMPOSE ? 'export' : 'video',
                model: action.type === ACTION.GENERATE_SCRIPT ? GEMINI_SCRIPT_MODEL
                    : action.type === ACTION.COMPOSE ? 'ffmpeg-compose' : VIDEO_MODEL_DEFAULT,
                status: 'failed',
                meta: { source: 'autopilot', jobId: job.id, variantIdx: idx, error: String(err.message || '').slice(0, 200) },
            }).catch(() => {});
            return { action: action.type, job: updated, error: err.message };
        }

        return { action: action.type, job };
    } finally {
        if (heartbeat) clearInterval(heartbeat);
        claimedActions.delete(key);
    }
};

// POST /api/autopilot/upload-url
// Body: { contentType: string, sizeBytes: number }
// Returns: { uploadUrl, gcsUri, uploadId, expiresAt, requiredHeaders }
//
// The browser PUTs the gameplay file straight to Cloud Storage with this URL.
// That is not an optimisation: Cloud Run's HTTP/1 request body limit is 32 MiB
// and cannot be raised, so a 250 MB upload can never transit the app.
apiRouter.post('/autopilot/upload-url', autopilotOnly, async (req, res) => {
    // Signed-URL uploads bypass the app entirely, so validate before handing the
    // URL out — afterwards the object lands in the bucket without touching our code.
    const check = validateUploadRequest(req.body || {}, { maxBytes: AUTOPILOT_UPLOAD_MAX_BYTES });
    if (!check.ok) return res.status(check.status).json({ error: check.error });
    const { contentType, size } = check;

    try {
        const uploadId = randomUUID();
        const objectName = `${AUTOPILOT_UPLOAD_PREFIX}/${uploadId}/gameplay.${check.ext}`;
        const expiresAt = Date.now() + AUTOPILOT_UPLOAD_TTL_MS;

        // v4 signing binds the method and content type: the URL cannot be reused
        // to write anything else, and the client must echo the same header.
        const [uploadUrl] = await getStorage()
            .bucket(GCS_BUCKET_NAME)
            .file(objectName)
            .getSignedUrl({
                version: 'v4',
                action: 'write',
                expires: expiresAt,
                contentType,
            });

        console.log(`[Autopilot] upload URL for ${objectName} (${(size / 1048576).toFixed(1)} MB)`);
        res.json({
            uploadUrl,
            gcsUri: `gs://${GCS_BUCKET_NAME}/${objectName}`,
            uploadId,
            expiresAt,
            requiredHeaders: { 'Content-Type': contentType },
        });
    } catch (err) {
        console.error('[Autopilot] upload-url error:', err);
        res.status(500).json({ error: 'Failed to create upload URL: ' + err.message });
    }
});

// ── concurrency ──────────────────────────────────────────────────────────────
// A batch is mostly waiting on the video models, so several clips are kept in
// flight. The ceilings are separate because the constraints are:
//   * clips  — Omni's 50 requests/minute quota
//   * compose — CPU; ffmpeg saturates the container's 2 vCPU

const activeClipWork = new Map();     // jobId → count of in-flight clip actions
const activeComposeWork = new Map();  // jobId → count of in-flight composites
const activeWorkersByJob = new Map(); // jobId → count of active driveJob loops

const bump = (map, key, delta) => {
    const next = (map.get(key) || 0) + delta;
    if (next <= 0) map.delete(key);
    else map.set(key, next);
    return next;
};

const totalOf = (map) => [...map.values()].reduce((a, b) => a + b, 0);

/**
 * Drive one job with several workers until it can make no further progress.
 *
 * Safe to call repeatedly: workers claim distinct actions through nextAction on
 * freshly loaded state, and every unit checkpoints before the next is chosen.
 * `awaiting_avatar` returns at once because nextAction yields no work there.
 */
const driveJob = async (jobId) => {
    bump(activeWorkersByJob, jobId, 1);
    try {
        for (;;) {
            const job = await loadJob(jobId);
            if (!job || isTerminal(job)) return;

            // Skip whatever peers are already doing — here or on another instance — and
            // whatever kind of work has no free slot, so a worker blocked on full clip
            // slots composites a finished variant instead of waiting. Clips and
            // composites have separate ceilings, so both advance side by side.
            const exclude = takenActions(job);
            const clipsFull = totalOf(activeClipWork) >= AUTOPILOT_CONCURRENCY;
            const composeFull = totalOf(activeComposeWork) >= AUTOPILOT_COMPOSE_CONCURRENCY;
            const skipTypes = new Set([
                ...(clipsFull ? [ACTION.GENERATE_SCRIPT, ACTION.GENERATE_MOOD_FRAME, ACTION.GENERATE_CLIP] : []),
                ...(composeFull ? [ACTION.COMPOSE] : []),
            ]);
            const action = nextAction(job, { exclude, skipTypes });
            if (action.type === ACTION.WAIT_APPROVAL) return;
            if (action.type === ACTION.NOTHING) {
                // Nothing this worker can take. If that is only because every slot is
                // busy, wait for one; if there is genuinely nothing left, stop.
                if (skipTypes.size && nextAction(job, { exclude }).type !== ACTION.NOTHING) {
                    await new Promise((r) => setTimeout(r, 1500));
                    continue;
                }
                return;
            }

            const isCompose = action.type === ACTION.COMPOSE;
            const map = isCompose ? activeComposeWork : activeClipWork;

            bump(map, jobId, 1);
            let result = null;
            try {
                result = await tickJob(jobId, action);
                if (result?.skipped === 'missing') return;
            } finally {
                bump(map, jobId, -1);
            }
            // Lost the race for this action: someone else is doing it. Re-read rather
            // than retry, after a short pause so contending workers spread out.
            if (result?.skipped === 'leased' || result?.skipped === 'not-needed') {
                await new Promise((r) => setTimeout(r, 300 + Math.floor(Math.random() * 400)));
            }
        }
    } finally {
        bump(activeWorkersByJob, jobId, -1);
    }
};

/**
 * Top up active workers for a job up to `maxWorkers` without blocking the caller.
 * Capping per-job loops prevents UI polling (every ~6s) from accumulating dozens
 * of redundant waiting loops on the same job.
 */
const scheduleJob = (jobId, n = AUTOPILOT_CONCURRENCY + AUTOPILOT_COMPOSE_CONCURRENCY) => {
    const maxWorkers = Math.max(1, Math.min(n, AUTOPILOT_CONCURRENCY + AUTOPILOT_COMPOSE_CONCURRENCY));
    const current = activeWorkersByJob.get(jobId) || 0;
    const toStart = Math.max(0, maxWorkers - current);
    for (let i = 0; i < toStart; i += 1) {
        driveJob(jobId).catch((err) => console.error(`[Autopilot] worker error on ${jobId}:`, err.message));
    }
};

/**
 * Pick up jobs that stopped making progress.
 *
 * Needed because an instance can vanish mid-batch. Jobs at the approval gate are
 * skipped: they are not stalled, they are waiting for a person, and sweeping them
 * must never be what starts the expensive work.
 */
const resumeStalledJobs = async ({ olderThanMs = 90 * 1000, limit = 20 } = {}) => {
    const db = getDb();
    if (!db) return { resumed: 0 };
    const [entities] = await db.runQuery(
        db.createQuery(AUTOPILOT_JOB_KIND).filter('status', '=', JOB_STATUS.RUNNING).limit(limit)
    );
    const cutoff = Date.now() - olderThanMs;
    let resumed = 0;
    for (const entity of entities) {
        const job = entityToJob(entity);
        if (!job) continue;
        if (new Date(job.updatedAt).getTime() > cutoff) continue; // still moving
        console.log(`[Autopilot] resuming stalled job ${job.id}`);
        scheduleJob(job.id);
        resumed += 1;
    }
    return { resumed, scanned: entities.length };
};

// POST /api/autopilot/resume
// Sweep for stalled jobs. Intended for a Cloud Scheduler cron so a batch keeps
// moving after the user closes the tab; harmless to call by hand.
apiRouter.post('/autopilot/resume', autopilotOnly, async (req, res) => {
    try {
        const result = await resumeStalledJobs();
        res.json(result);
    } catch (err) {
        console.error('[Autopilot] resume error:', err);
        res.status(500).json({ error: err.message });
    }
});

// POST /api/autopilot/jobs
// Body: the job spec (see validateJobSpec). Returns { jobId, status }.
// Renders the avatar candidate synchronously so the client lands straight on the
// confirmation gate.
apiRouter.post('/autopilot/jobs', autopilotOnly, async (req, res) => {
    const owner = ownerKeyOf(req);
    const check = validateJobSpec(req.body || {}, {
        maxBatch: AUTOPILOT_MAX_BATCH,
        maxClipsPerJob: AUTOPILOT_MAX_CLIPS_PER_JOB,
        ownBucket: GCS_BUCKET_NAME,
        defaultSeamlessContinuity: AUTOPILOT_CONTINUITY_ENABLED,
        defaultMoodStartFrame: AUTOPILOT_MOOD_STARTFRAME_ENABLED,
    });
    if (!check.ok) return res.status(check.status).json({ error: check.error });

    // Every recording is validated for real before anything is spent: a URI that
    // does not resolve fails the job now, naming which one.
    const recordings = gameplaysOf(check.spec);
    for (let i = 0; i < recordings.length; i += 1) {
        const which = recordings.length > 1 ? `Recording ${i + 1}: ` : '';
        const parsed = parseOwnBucketUri(recordings[i].gcsUri, GCS_BUCKET_NAME);
        if (!parsed.ok) return res.status(400).json({ error: which + parsed.error });
        try {
            const [exists] = await getStorage().bucket(parsed.bucket).file(parsed.object).exists();
            if (!exists) {
                return res.status(400).json({ error: `${which}gameplayGcsUri does not exist — finish the upload first` });
            }
        } catch (err) {
            return res.status(400).json({ error: `${which}Could not read gameplayGcsUri: ${err.message}` });
        }
    }

    // Uploaded images are verified the same way the gameplay object is: a URI that
    // does not resolve must fail now, not halfway through the pipeline.
    for (const [label, uri] of [
        ['avatarRefGcsUri', check.spec.avatarRefGcsUri],
        ['avatarImageGcsUri', check.spec.avatarImageGcsUri],
    ]) {
        if (!uri) continue;
        const parsed = parseOwnBucketUri(uri, GCS_BUCKET_NAME);
        if (!parsed.ok) return res.status(400).json({ error: parsed.error });
        try {
            const [exists] = await getStorage().bucket(parsed.bucket).file(parsed.object).exists();
            if (!exists) {
                return res.status(400).json({ error: `${label} does not exist — finish the upload first` });
            }
        } catch (err) {
            return res.status(400).json({ error: `Could not read ${label}: ${err.message}` });
        }
    }

    try {
        let job = createJob({
            id: `ap-${randomUUID()}`,
            ownerEmail: owner,
            spec: check.spec,
            veoBudgetOverride: AUTOPILOT_VEO_CLIP_BUDGET,
        });
        await saveJob(job);

        if (check.spec.avatarImageGcsUri) {
            // The user brought their own streamer, so nothing needs generating —
            // but it still goes to the gate, because confirming is what authorises
            // the expensive half of the run.
            job = useUploadedAvatar(job, check.spec.avatarImageGcsUri);
        } else {
            // Render the first candidate now; on failure the job survives so the
            // user can regenerate rather than losing the whole submission.
            try {
                const candidates = await renderAvatarCandidates(job, 1);
                job = setAvatarCandidates(job, candidates);
            } catch (err) {
                console.error('[Autopilot] initial avatar failed:', err.message);
                job = { ...job, status: JOB_STATUS.AWAITING_AVATAR, error: `Avatar generation failed: ${err.message}` };
            }
        }
        await saveJob(job);

        const estClipsPerVariant = AUTOPILOT_MAX_CLIP_SECONDS >= 10 ? 2 : 4;
        const plannedClips = job.variants.length * estClipsPerVariant;
        console.log(`[Autopilot] created ${job.id} (${job.variants.length} videos: `
            + `${recordings.length || 1} recording(s) × ${check.spec.variantCount}) for ${owner}`);
        // Sign the candidate here rather than leaving it to the first poll: with a
        // user-supplied streamer the response is instant, so the gate would
        // otherwise sit blank for a polling interval.
        const media = await signJobMedia(job);
        res.status(201).json({
            jobId: job.id,
            ...summarise(job),
            ...media,
            // Surfaced so the confirmation gate can state the cost before the
            // user unlocks the expensive half of the pipeline.
            costPreview: {
                estimatedClips: plannedClips,
                veoBudget: job.veoBudget,
                veoSafetyNet: Boolean(VIDEO_MODEL_LAST_RESORT),
            },
        });
    } catch (err) {
        console.error('[Autopilot] create job error:', err);
        res.status(500).json({ error: 'Failed to create job: ' + err.message });
    }
});

/** Signed read URLs for whatever the job has produced so far. */
const signJobMedia = async (job) => {
    const titleBase = String(job.spec.gameTitle || 'video')
        .trim().replace(/\s+/g, '-').slice(0, 60) || 'video';

    const avatarUrls = await Promise.all(
        job.avatar.candidates.map((c) => signedReadUrl(c.gcsUri))
    );

    // Two URLs per finished video, because one cannot do both jobs: the inline
    // player needs a plain response, while a download needs
    // Content-Disposition: attachment (the `download` attribute does nothing
    // cross-origin, so without this the browser just plays the video).
    const recordings = gameplaysOf(job.spec);
    const multi = recordings.length > 1;
    const slug = (t) => String(t || '').trim().replace(/\s+/g, '-').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 60);
    const outputs = await Promise.all(job.variants.map(async (v) => {
        if (!v.finalUri) return null;
        // With several recordings the name says which one it came from, and the
        // variant number restarts per recording, matching how the console groups them.
        const g = recordings[v.gameplayIdx ?? 0];
        const base = slug(g?.gameTitle) || titleBase;
        const downloadName = multi
            ? `${base}-r${(v.gameplayIdx ?? 0) + 1}-v${(v.angleIdx ?? 0) + 1}.mp4`
            : `${titleBase}-v${v.idx + 1}.mp4`;
        const [url, downloadUrl] = await Promise.all([
            signedReadUrl(v.finalUri),
            signedReadUrl(v.finalUri, { downloadAs: downloadName }),
        ]);
        if (!url) return null;
        return { idx: v.idx, gameplayIdx: v.gameplayIdx ?? 0, url, downloadUrl: downloadUrl || url, downloadName };
    }));

    return {
        avatarCandidateUrls: avatarUrls,
        outputs: outputs.filter(Boolean),
    };
};

// GET /api/autopilot/jobs
apiRouter.get('/autopilot/jobs', autopilotOnly, async (req, res) => {
    try {
        const jobs = await listJobs(ownerKeyOf(req));
        res.json({ jobs: jobs.map(summarise) });
    } catch (err) {
        console.error('[Autopilot] list error:', err);
        res.status(500).json({ error: err.message });
    }
});

// GET /api/autopilot/jobs/:id
// Also advances the job by one step, so a polling client keeps the pipeline
// moving even on an instance with no background CPU. The gate is unaffected:
// nextAction returns WAIT_APPROVAL there and no work is done.
apiRouter.get('/autopilot/jobs/:id', autopilotOnly, async (req, res) => {
    try {
        const owner = ownerKeyOf(req);
        let job = await loadOwnedJob(req.params.id, owner);
        if (!job) return res.status(404).json({ error: 'Job not found' });

        if (!isTerminal(job) && job.status === JOB_STATUS.RUNNING) {
            // Fire and forget: the response reflects the state we already have,
            // the next poll picks up whatever these workers complete. This is what
            // keeps a batch moving on an instance with no background CPU.
            scheduleJob(job.id);
        }

        const media = await signJobMedia(job);
        res.json({ ...summarise(job), ...media });
    } catch (err) {
        console.error('[Autopilot] get job error:', err);
        res.status(500).json({ error: err.message });
    }
});

// POST /api/autopilot/jobs/:id/avatar/regenerate
// Body: { avatarPrompt?, avatarRefGcsUri? }
apiRouter.post('/autopilot/jobs/:id/avatar/regenerate', autopilotOnly, async (req, res) => {
    try {
        const job = await loadOwnedJob(req.params.id, ownerKeyOf(req));
        if (!job) return res.status(404).json({ error: 'Job not found' });
        if (job.status !== JOB_STATUS.AWAITING_AVATAR && job.status !== JOB_STATUS.CREATED) {
            return res.status(409).json({ error: `Cannot regenerate the avatar while the job is ${job.status}` });
        }

        const { avatarPrompt, avatarRefGcsUri } = req.body || {};
        if (avatarRefGcsUri) {
            const parsed = parseOwnBucketUri(avatarRefGcsUri, GCS_BUCKET_NAME);
            if (!parsed.ok) return res.status(400).json({ error: parsed.error });
            const [exists] = await getStorage().bucket(parsed.bucket).file(parsed.object).exists();
            if (!exists) {
                return res.status(400).json({ error: 'That reference image has not been uploaded yet' });
            }
        }
        const staged = {
            ...job,
            spec: {
                ...job.spec,
                avatarPrompt: avatarPrompt ? String(avatarPrompt).trim() : job.spec.avatarPrompt,
                avatarRefGcsUri: avatarRefGcsUri !== undefined ? avatarRefGcsUri : job.spec.avatarRefGcsUri,
            },
        };
        const candidates = await renderAvatarCandidates(staged, 1);
        const updated = await commitJobUpdate(job.id, (cur) => ({
            ...regenerateAvatar(cur, candidates, {
                prompt: avatarPrompt,
                refGcsUri: avatarRefGcsUri,
            }),
            error: null,
        }));

        const media = await signJobMedia(updated);
        res.json({ ...summarise(updated), ...media });
    } catch (err) {
        console.error('[Autopilot] regenerate error:', err);
        res.status(500).json({ error: 'Avatar regeneration failed: ' + err.message });
    }
});

// POST /api/autopilot/jobs/:id/avatar/upload-url
// Returns a signed PUT URL for a streamer image the user supplies themselves.
apiRouter.post('/autopilot/jobs/:id/avatar/upload-url', autopilotOnly, async (req, res) => {
    try {
        const job = await loadOwnedJob(req.params.id, ownerKeyOf(req));
        if (!job) return res.status(404).json({ error: 'Job not found' });
        if (isTerminal(job)) return res.status(409).json({ error: `Job is already ${job.status}` });

        const contentType = String(req.body?.contentType || 'image/png');
        if (!['image/png', 'image/jpeg', 'image/webp'].includes(contentType)) {
            return res.status(400).json({ error: 'Streamer image must be PNG, JPEG or WebP' });
        }
        const ext = contentType === 'image/png' ? 'png' : (contentType === 'image/jpeg' ? 'jpg' : 'webp');
        const objectName = `autopilot/${job.id}/avatar-supplied-${Date.now()}.${ext}`;
        const [uploadUrl] = await getStorage().bucket(GCS_BUCKET_NAME).file(objectName).getSignedUrl({
            version: 'v4', action: 'write', expires: Date.now() + 15 * 60 * 1000, contentType,
        });
        res.json({
            uploadUrl,
            gcsUri: `gs://${GCS_BUCKET_NAME}/${objectName}`,
            requiredHeaders: { 'Content-Type': contentType },
        });
    } catch (err) {
        console.error('[Autopilot] avatar upload-url error:', err);
        res.status(500).json({ error: err.message });
    }
});

// POST /api/autopilot/jobs/:id/avatar/use-uploaded
// Body: { gcsUri }
apiRouter.post('/autopilot/jobs/:id/avatar/use-uploaded', autopilotOnly, async (req, res) => {
    try {
        const job = await loadOwnedJob(req.params.id, ownerKeyOf(req));
        if (!job) return res.status(404).json({ error: 'Job not found' });
        if (isTerminal(job)) return res.status(409).json({ error: `Job is already ${job.status}` });

        const parsed = parseOwnBucketUri(req.body?.gcsUri, GCS_BUCKET_NAME);
        if (!parsed.ok) return res.status(400).json({ error: parsed.error });
        const [exists] = await getStorage().bucket(parsed.bucket).file(parsed.object).exists();
        if (!exists) return res.status(400).json({ error: 'That image has not been uploaded yet' });

        const updated = await commitJobUpdate(job.id, (cur) => ({
            ...useUploadedAvatar(cur, req.body.gcsUri),
            error: null,
        }));
        const media = await signJobMedia(updated);
        res.json({ ...summarise(updated), ...media });
    } catch (err) {
        console.error('[Autopilot] use-uploaded error:', err);
        res.status(500).json({ error: err.message });
    }
});

// POST /api/autopilot/jobs/:id/avatar/approve
// Body: { selected?: number[] }
//
// The only transition out of the gate. Everything expensive happens after this
// call, which is why it is an explicit user action and never inferred.
apiRouter.post('/autopilot/jobs/:id/avatar/approve', autopilotOnly, async (req, res) => {
    try {
        const job = await loadOwnedJob(req.params.id, ownerKeyOf(req));
        if (!job) return res.status(404).json({ error: 'Job not found' });

        // Transactional: a worker or a concurrent request must not clobber the
        // transition that unlocks the expensive half of the pipeline.
        let approveError = null;
        const updated = await commitJobUpdate(job.id, (cur) => {
            const r = approveAvatar(cur, req.body?.selected, {});
            if (!r.ok) { approveError = r.error; return null; }
            return r.job;
        });
        if (approveError) return res.status(409).json({ error: approveError });
        const result = { ok: true, job: updated };
        console.log(`[Autopilot] ${job.id} avatar approved → running`);

        // Kick the pipeline immediately with the full worker pool; polling and
        // the resume sweep carry it from here.
        scheduleJob(job.id);
        res.json(summarise(result.job));
    } catch (err) {
        console.error('[Autopilot] approve error:', err);
        res.status(500).json({ error: err.message });
    }
});

// POST /api/autopilot/jobs/:id/tick
// Idempotent single-step advance. Exposed so the UI can drive the pipeline.
apiRouter.post('/autopilot/jobs/:id/tick', autopilotOnly, async (req, res) => {
    try {
        const job = await loadOwnedJob(req.params.id, ownerKeyOf(req));
        if (!job) return res.status(404).json({ error: 'Job not found' });

        const result = await tickJob(job.id);
        const fresh = result.job || await loadJob(job.id);
        res.json({
            action: result.action || result.skipped || 'nothing',
            ...(fresh ? summarise(fresh) : {}),
        });
    } catch (err) {
        console.error('[Autopilot] tick endpoint error:', err);
        res.status(500).json({ error: err.message });
    }
});

// POST /api/autopilot/jobs/:id/cancel
apiRouter.post('/autopilot/jobs/:id/cancel', autopilotOnly, async (req, res) => {
    try {
        const job = await loadOwnedJob(req.params.id, ownerKeyOf(req));
        if (!job) return res.status(404).json({ error: 'Job not found' });
        const cancelled = await commitJobUpdate(job.id, (cur) => cancelJob(cur));
        console.log(`[Autopilot] ${job.id} cancelled by ${job.ownerEmail}`);
        res.json(summarise(cancelled));
    } catch (err) {
        console.error('[Autopilot] cancel error:', err);
        res.status(500).json({ error: err.message });
    }
});

// POST /api/autopilot/image-upload-url
// Body: { contentType: string, kind?: 'reference'|'streamer', sizeBytes?: number }
// Returns: { uploadUrl, gcsUri, requiredHeaders, expiresAt }
//
// Deliberately not scoped to a job: the reference image is chosen while filling in
// the brief, before any job exists. Asking the caller for a gs:// URI instead of
// giving them somewhere to upload to would be unusable — and would mean acting on
// a pointer this app never wrote.
apiRouter.post('/autopilot/image-upload-url', autopilotOnly, async (req, res) => {
    const check = validateImageUploadRequest(req.body || {});
    if (!check.ok) return res.status(check.status).json({ error: check.error });

    try {
        const uploadId = randomUUID();
        const objectName = `${AUTOPILOT_UPLOAD_PREFIX}/${uploadId}/${check.kind}.${check.ext}`;
        const expiresAt = Date.now() + 30 * 60 * 1000;
        const [uploadUrl] = await getStorage()
            .bucket(GCS_BUCKET_NAME)
            .file(objectName)
            .getSignedUrl({
                version: 'v4',
                action: 'write',
                expires: expiresAt,
                contentType: check.contentType,
            });
        console.log(`[Autopilot] image upload URL (${check.kind}) → ${objectName}`);
        res.json({
            uploadUrl,
            gcsUri: `gs://${GCS_BUCKET_NAME}/${objectName}`,
            expiresAt,
            requiredHeaders: { 'Content-Type': check.contentType },
        });
    } catch (err) {
        console.error('[Autopilot] image-upload-url error:', err);
        res.status(500).json({ error: 'Failed to create image upload URL: ' + err.message });
    }
});

// GET /api/autopilot/config
// Returns the caller-visible limits so the UI can validate before uploading.
apiRouter.get('/autopilot/config', autopilotOnly, (req, res) => {
    res.json({
        maxBatch: AUTOPILOT_MAX_BATCH,
        maxClipsPerJob: AUTOPILOT_MAX_CLIPS_PER_JOB,
        maxClipSeconds: AUTOPILOT_MAX_CLIP_SECONDS,
        uploadMaxBytes: AUTOPILOT_UPLOAD_MAX_BYTES,
        allowedGameplayTypes: ALLOWED_GAMEPLAY_MIME,
        imageUploadMaxBytes: IMAGE_UPLOAD_MAX_BYTES,
        allowedImageTypes: ['image/png', 'image/jpeg', 'image/webp'],
        veoSafetyNet: Boolean(VIDEO_MODEL_LAST_RESORT),
        qcEnabled: AUTOPILOT_QC_ENABLED,
        qcMaxRetries: AUTOPILOT_QC_MAX_RETRIES,
        continuityDefault: AUTOPILOT_CONTINUITY_ENABLED,
        moodStartFrameDefault: AUTOPILOT_MOOD_STARTFRAME_ENABLED,
        toneModes: TONE_MODES,
        models: {
            script: GEMINI_SCRIPT_MODEL,
            avatar: AVATAR_IMAGE_MODEL,
            video: VIDEO_MODEL_DEFAULT,
        },
    });
});

app.use('/api', apiRouter);

// Catch-all for API 404s
app.use('/api/*', (req, res) => {
    console.warn(`⚠️  [404] API route not found: ${req.originalUrl}`);
    res.status(404).json({ error: "API endpoint not found", path: req.originalUrl });
});


// --- SERVER STARTUP ---

const startServer = async () => {
    if (!IS_PRODUCTION) {
        console.log("⚡ [Server] Configuring Vite middleware (Development)...");
        try {
            const vite = await import('vite');
            const viteServer = await vite.createServer({
                server: { middlewareMode: true },
                appType: 'spa',
            });
            app.use(viteServer.middlewares);
        } catch (e) {
            console.error("❌ [Server] Failed to start Vite middleware:", e);
        }
    } 
    else {
        console.log("🚀 [Server] Configuring Static Serving (Production)...");
        const distPath = path.join(__dirname, 'dist');
        const indexHtmlPath = path.join(distPath, 'index.html');

        if (!fs.existsSync(indexHtmlPath)) {
            console.error(`❌ [Server] CRITICAL: 'dist/index.html' not found.`);
            console.error(`   Ensure 'vite' is in 'dependencies' in package.json so Cloud Run builds it.`);
        }

        // Serve static files
        app.use(express.static(distPath, {
            index: false,
            immutable: true,
            maxAge: '1y',
            fallthrough: true 
        }));

        // SPA Fallback
        app.get('*', (req, res) => {
            if (fs.existsSync(indexHtmlPath)) {
                // Prevent browsers from serving a stale index.html after a new
                // Cloud Run revision deploys (hashed JS/CSS assets remain cached 1y).
                res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
                res.sendFile(indexHtmlPath);
            } else {
                res.status(500).send("Server Error: Build Output Missing. Check build logs.");
            }
        });
    }

    app.listen(PORT, '0.0.0.0', () => {
        console.log(`\n==================================================`);
        console.log(`✅ [Server] Listening on port ${PORT}`);
        console.log(`==================================================\n`);
    });
};

startServer().catch(e => {
    console.error("❌ [Server] Fatal startup error:", e);
    process.exit(1);
});
