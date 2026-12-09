import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateDownloadVideoUri, extractVeoVideoPayload } from '../lib/security.js';
import { areClipsConcatCompatible } from '../lib/compose.js';

// ── SSRF & bucket allowlist validation ───────────────────────────────────────

test('validateDownloadVideoUri permits own bucket gs:// and storage.googleapis.com paths', () => {
    const gcs = validateDownloadVideoUri('gs://my-bucket/videos/clip1.mp4', { ownBucket: 'my-bucket' });
    assert.strictEqual(gcs.ok, true);
    assert.strictEqual(gcs.kind, 'gcs');
    assert.strictEqual(gcs.bucket, 'my-bucket');
    assert.strictEqual(gcs.object, 'videos/clip1.mp4');

    const httpsStorage = validateDownloadVideoUri(
        'https://storage.googleapis.com/my-bucket/videos/clip1.mp4',
        { ownBucket: 'my-bucket' },
    );
    assert.strictEqual(httpsStorage.ok, true);
    assert.strictEqual(httpsStorage.kind, 'gcs');
    assert.strictEqual(httpsStorage.object, 'videos/clip1.mp4');
});

test('validateDownloadVideoUri permits regional Vertex AI HTTPS video URIs', () => {
    const r = validateDownloadVideoUri(
        'https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/files/abc',
        { ownBucket: 'my-bucket' },
    );
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.kind, 'https');
});

test('validateDownloadVideoUri blocks foreign buckets, SSRF hosts, HTTP, metadata, credentials, and traversal', () => {
    const badCases = [
        'gs://other-bucket/secret.mp4',
        'gs://my-bucket/videos/../secret.mp4',
        'https://storage.googleapis.com/other-bucket/secret.mp4',
        'https://evil.example/steal-token',
        'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
        'http://us-central1-aiplatform.googleapis.com/v1/foo',
        'https://user:pass@us-central1-aiplatform.googleapis.com/v1/foo',
        'file:///etc/passwd',
        'https://169.254.169.254/latest/meta-data/',
    ];
    for (const uri of badCases) {
        const res = validateDownloadVideoUri(uri, { ownBucket: 'my-bucket' });
        assert.strictEqual(res.ok, false, `Expected rejection for: ${uri}`);
    }
});

// ── Veo response payload extraction (URI + inline bytes) ─────────────────────

test('extractVeoVideoPayload handles all Veo URI and inline-byte response shapes', () => {
    assert.deepStrictEqual(
        extractVeoVideoPayload({ response: { videos: [{ gcsUri: 'gs://b/v.mp4' }] } }),
        { uri: 'gs://b/v.mp4', base64: null, mimeType: 'video/mp4' },
    );
    assert.deepStrictEqual(
        extractVeoVideoPayload({ response: { generatedVideos: [{ video: { videoBytes: 'AAAA', mimeType: 'video/mp4' } }] } }),
        { uri: null, base64: 'AAAA', mimeType: 'video/mp4' },
    );
    assert.deepStrictEqual(
        extractVeoVideoPayload({ response: { generatedSamples: [{ video: { bytesBase64Encoded: 'BBBB' } }] } }),
        { uri: null, base64: 'BBBB', mimeType: 'video/mp4' },
    );
});

// ── heterogeneous clip concatenation detection ───────────────────────────────

test('areClipsConcatCompatible allows matching streams and detects Omni+Veo/sliced heterogeneity', () => {
    const omni = {
        videoCodec: 'h264', videoProfile: 'High', videoLevel: 31,
        videoTimeBase: '1/90000', videoEncoder: '',
        width: 720, height: 1280, fps: 24, pixFmt: 'yuv420p',
        hasAudio: true, audioCodec: 'aac', audioTimeBase: '1/48000', sampleRate: 48000, channels: 2,
    };
    assert.strictEqual(areClipsConcatCompatible([omni, { ...omni }]).compatible, true);

    const diffTimeBase = { ...omni, videoTimeBase: '1/12288' };
    assert.strictEqual(areClipsConcatCompatible([omni, diffTimeBase]).compatible, false);

    const diffEncoder = { ...omni, videoEncoder: 'Lavc59.37.100 libx264' };
    assert.strictEqual(areClipsConcatCompatible([omni, diffEncoder]).compatible, false);

    const diffRes = { ...omni, width: 1080, height: 1920 };
    assert.strictEqual(areClipsConcatCompatible([omni, diffRes]).compatible, false);

    const diffFps = { ...omni, fps: 30 };
    assert.strictEqual(areClipsConcatCompatible([omni, diffFps]).compatible, false);

    const noAudio = { ...omni, hasAudio: false, audioCodec: '', audioTimeBase: '', sampleRate: 0, channels: 0 };
    assert.strictEqual(areClipsConcatCompatible([omni, noAudio]).compatible, false);

    const diffSampleRate = { ...omni, sampleRate: 44100 };
    assert.strictEqual(areClipsConcatCompatible([omni, diffSampleRate]).compatible, false);
});
