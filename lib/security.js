/**
 * Security validators & Veo response payload normalizers (v1.8).
 *
 * Pure module (no I/O) so SSRF / bucket allowlist rules and Veo inline-bytes
 * parsing are directly unit-tested.
 */

const ALLOWED_GOOGLE_VIDEO_HOSTS = [
    'aiplatform.googleapis.com',
    'generativelanguage.googleapis.com',
];

const isAllowedAiplatformHost = (hostname) => {
    const h = String(hostname || '').toLowerCase();
    if (ALLOWED_GOOGLE_VIDEO_HOSTS.includes(h)) return true;
    // Regional Vertex AI endpoints such as us-central1-aiplatform.googleapis.com
    return /^[a-z0-9-]+\.aiplatform\.googleapis\.com$/.test(h)
        || /^[a-z0-9-]+-aiplatform\.googleapis\.com$/.test(h);
};

/**
 * Validate a URI passed to `/api/gemini/download-video` or `copyVideoToBucket`
 * so ADC Bearer tokens and Cloud Storage reads can NEVER be abused for SSRF
 * or cross-bucket data exfiltration.
 */
export const validateDownloadVideoUri = (rawUri, { ownBucket = '', allowManagedTempBuckets = false } = {}) => {
    const uri = String(rawUri || '').trim();
    if (!uri) return { ok: false, status: 400, error: 'uri is required' };
    if (/[\r\n\0]/.test(uri)) return { ok: false, status: 400, error: 'Invalid URI characters' };

    if (uri.startsWith('gs://')) {
        const withoutScheme = uri.slice(5);
        const slashIdx = withoutScheme.indexOf('/');
        if (slashIdx <= 0 || slashIdx === withoutScheme.length - 1) {
            return { ok: false, status: 400, error: 'Invalid GCS URI' };
        }
        const bucket = withoutScheme.slice(0, slashIdx);
        const object = withoutScheme.slice(slashIdx + 1);
        if (!/^[a-z0-9._-]+$/i.test(bucket)) {
            return { ok: false, status: 400, error: 'Invalid GCS bucket name' };
        }
        if (object.split('/').some((seg) => seg === '..')) {
            return { ok: false, status: 400, error: 'Invalid GCS object path' };
        }
        if (ownBucket) {
            const isOwn = bucket === ownBucket;
            const isVertexManagedTemp = allowManagedTempBuckets && /^(cloud-ai-platform-|vertex-ai-)/i.test(bucket);
            if (!isOwn && !isVertexManagedTemp) {
                return { ok: false, status: 403, error: 'URI is outside the configured application bucket.' };
            }
        } else if (!/^(cloud-ai-platform-|vertex-ai-)/i.test(bucket)) {
            return { ok: false, status: 403, error: 'No GCS bucket configured for downloads.' };
        }
        return { ok: true, kind: 'gcs', bucket, object, uri };
    }

    let parsed;
    try {
        parsed = new URL(uri);
    } catch {
        return { ok: false, status: 400, error: 'Invalid URI format' };
    }
    if (parsed.protocol !== 'https:') {
        return { ok: false, status: 403, error: 'Only gs:// or allowlisted https:// Google API URIs are permitted.' };
    }
    if (parsed.username || parsed.password) {
        return { ok: false, status: 403, error: 'Credentials in URI are not permitted.' };
    }

    const host = parsed.hostname.toLowerCase();
    if (host === 'storage.googleapis.com') {
        if (!ownBucket) {
            return { ok: false, status: 403, error: 'No GCS bucket configured for downloads.' };
        }
        const decodedPath = decodeURIComponent(parsed.pathname || '');
        if (!decodedPath.startsWith(`/${ownBucket}/`) || decodedPath.includes('..')) {
            return { ok: false, status: 403, error: 'URI is outside the configured application bucket.' };
        }
        const object = decodedPath.slice(ownBucket.length + 2);
        if (!object) return { ok: false, status: 400, error: 'Invalid GCS object path' };
        return { ok: true, kind: 'gcs', bucket: ownBucket, object, uri: `gs://${ownBucket}/${object}` };
    }

    if (isAllowedAiplatformHost(host)) {
        return { ok: true, kind: 'https', host, uri: parsed.toString() };
    }

    return { ok: false, status: 403, error: 'URI host is not allowlisted for authenticated video download.' };
};

/**
 * Extract either a video URI or inline base64 bytes from any Veo LRO response
 * shape (`videos[]`, `generatedVideos[]`, `generatedSamples[]`, including both
 * `bytesBase64Encoded` and SDK-normalized `videoBytes`).
 */
export const extractVeoVideoPayload = (operation) => {
    const r = operation?.response;
    if (!r || typeof r !== 'object') return { uri: null, base64: null, mimeType: 'video/mp4' };

    const candidates = [
        r.videos?.[0],
        r.generatedVideos?.[0]?.video,
        r.generatedSamples?.[0]?.video,
    ].filter(Boolean);

    let uri = null;
    let base64 = null;
    let mimeType = 'video/mp4';

    for (const c of candidates) {
        if (!uri) uri = c.gcsUri || c.uri || null;
        if (!base64) base64 = c.bytesBase64Encoded || c.videoBytes || null;
        if (c.mimeType) mimeType = c.mimeType;
    }

    return { uri, base64, mimeType };
};
