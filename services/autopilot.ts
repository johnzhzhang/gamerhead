/**
 * Autopilot client — typed wrappers over /api/autopilot/*.
 *
 * The gameplay file is the one thing that does not go through the app: it is PUT
 * straight to Cloud Storage with a signed URL, because Cloud Run caps an HTTP/1
 * request body at 32 MiB and the UI accepts gameplay up to 250 MB.
 */

import { apiFetch } from './auth';
import type { DialoguePacking, GamingDevice, LayoutType, TargetAspectRatio, ToneMode } from '../types';

export type AutopilotStage = 'pending' | 'script' | 'clips' | 'compose' | 'done' | 'failed';

export type AutopilotStatus =
  | 'created'
  | 'awaiting_avatar'
  | 'running'
  | 'completed'
  | 'partially_completed'
  | 'failed'
  | 'cancelled';

export interface AutopilotConfig {
  maxBatch: number;
  maxClipsPerJob: number;
  maxClipSeconds?: number;
  uploadMaxBytes: number;
  allowedGameplayTypes: string[];
  imageUploadMaxBytes?: number;
  allowedImageTypes?: string[];
  veoSafetyNet: boolean;
  qcEnabled?: boolean;
  qcMaxRetries?: number;
  continuityDefault?: boolean;
  moodStartFrameDefault?: boolean;
  toneModes?: ToneMode[];
  models?: {
    script: string;
    avatar: string;
    video: string;
  };
}

export interface AutopilotClipQcItem {
  idx: number;
  startTime: string;
  endTime: string;
  duration: number;
  pass: boolean;
  retries: number;
  issues: string[];
  repairedIssues: string[];
  summary: string;
}

export interface AutopilotVariantQc {
  checked: number;
  passed: number;
  retried: number;
  warned: number;
  issues: string[];
  clips?: AutopilotClipQcItem[];
}

export interface AutopilotVariantView {
  idx: number;
  /** Which recording this video is composited over (0 for single-recording batches). */
  gameplayIdx?: number;
  stage: AutopilotStage;
  shots: number;
  clipsReady: number;
  error: string | null;
  hasOutput: boolean;
  qc?: AutopilotVariantQc;
}

export interface AutopilotOutput {
  idx: number;
  gameplayIdx?: number;
  /** Plain signed URL, for the inline player. */
  url: string;
  /**
   * Signed URL that responds with Content-Disposition: attachment.
   *
   * Needed because the HTML `download` attribute is ignored for cross-origin
   * URLs, and a Cloud Storage URL is always cross-origin here — so linking to
   * `url` would just play the video instead of saving it.
   */
  downloadUrl: string;
  downloadName: string | null;
}

export interface AutopilotJobView {
  id: string;
  status: AutopilotStatus;
  createdAt: string;
  updatedAt: string;
  /** Enough to recognise a batch in the list; ids alone are unusable. */
  gameTitle: string;
  layoutType: string | null;
  targetRatio: string | null;
  toneMode?: ToneMode;
  removeBackground?: boolean;
  seamlessContinuity?: boolean;
  moodStartFrame?: boolean;
  awaitingApproval: boolean;
  /** Total videos in the batch: variants per recording × recordings. */
  variantCount: number;
  variantsPerGameplay?: number;
  gameplays?: { idx: number; label: string; gameTitle: string }[];
  doneCount: number;
  failedCount: number;
  clipProgress: { ready: number; total: number };
  qc?: { checked: number; passed: number; retried: number; warned: number };
  veo: { used: number; budget: number };
  error: string | null;
  avatar: {
    source: 'generated' | 'uploaded' | null;
    regenCount: number;
    approvedIdx: number[];
    candidateCount: number;
    moodFrameReady?: boolean;
  };
  variants: AutopilotVariantView[];
  avatarCandidateUrls?: (string | null)[];
  outputs?: AutopilotOutput[];
  costPreview?: {
    estimatedClips: number;
    veoBudget: number;
    veoSafetyNet: boolean;
  };
  jobId?: string;
}

export interface AutopilotGameplaySpec {
  gcsUri: string;
  label?: string;
  gameTitle?: string;
  gameUrl?: string;
  callToAction?: string;
}

export interface AutopilotSubmitSpec {
  gameTitle: string;
  gameUrl?: string;
  callToAction?: string;
  gamingDevice?: GamingDevice;
  dialoguePacing?: DialoguePacking;
  toneMode?: ToneMode;
  extraInstructions?: string;
  targetRatio: TargetAspectRatio;
  layoutType: LayoutType;
  pipPlacement?: string;
  stackedPlacement?: string;
  subtitles?: boolean;
  /** Key the streamer's own background away; picture-in-picture only. */
  removeBackground?: boolean;
  /** Look the game up with Google Search; needs gameUrl to be set. */
  searchGrounding?: boolean;
  /** Chain multi-shot clips sequentially with Omni 1.2 Extend (zero jump cuts). */
  seamlessContinuity?: boolean;
  /** Derive a concerned/serious same-person start frame for tragic/urgent shots. */
  moodStartFrame?: boolean;
  /** Variants per recording. */
  variantCount: number;
  /** Single-recording form, unchanged. */
  gameplayGcsUri?: string | null;
  /**
   * Several recordings, each scripted against its own footage. Fields left blank
   * fall back to the batch's game title, store page and call to action, so a
   * batch can mix recordings of the same game or of different games.
   */
  gameplays?: AutopilotGameplaySpec[];
  avatarPrompt: string;
  avatarRefGcsUri?: string | null;
  /** Supply a finished streamer image instead of generating one. */
  avatarImageGcsUri?: string | null;
  volumes?: { gameplay: number; streamer: number };
}

const json = async (res: Response) => {
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON error page */ }
  if (!res.ok) throw new Error(data?.error || `Request failed (${res.status})`);
  return data;
};

/** Autopilot is opt-in; when the server has it off every route 404s. */
export const fetchAutopilotConfig = async (): Promise<AutopilotConfig | null> => {
  const res = await apiFetch('/api/autopilot/config');
  if (res.status === 404) return null;
  return json(res);
};

/**
 * Upload gameplay footage directly to Cloud Storage.
 *
 * `onProgress` reports 0..1. XMLHttpRequest is used rather than fetch because it
 * is the only way to observe upload progress in the browser.
 */
export const uploadGameplay = async (
  file: File,
  onProgress?: (fraction: number) => void,
): Promise<string> => {
  const { uploadUrl, gcsUri, requiredHeaders } = await json(
    await apiFetch('/api/autopilot/upload-url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contentType: file.type || 'video/mp4', sizeBytes: file.size }),
    }),
  );

  // Worth naming the host in any failure: it tells whoever reads the message whether
  // the request even reached Cloud Storage.
  let uploadHost = 'storage.googleapis.com';
  try { uploadHost = new URL(uploadUrl as string).host; } catch { /* keep the default */ }

  await new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', uploadUrl, true);
    Object.entries(requiredHeaders || {}).forEach(([k, v]) => xhr.setRequestHeader(k, String(v)));
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total);
    };
    // A status here means Cloud Storage answered and refused, which is a different
    // problem from the onerror case below.
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300
      ? resolve()
      : reject(new Error(
          `Cloud Storage refused the upload (HTTP ${xhr.status}). The signed URL is `
          + 'bound to the method and content type, so 403 usually means it expired '
          + 'mid-upload and 400 means the Content-Type did not match.',
        )));
    // onerror fires only when the browser got no usable HTTP response at all. A
    // signature or content-type problem comes back with a real status and lands in
    // onload above, so reaching here narrows the cause to the network/CORS layer
    // rather than anything Cloud Storage decided. Say that, instead of asserting one
    // cause: the old wording blamed CORS and sent people to reconfigure a rule that
    // was usually already correct.
    xhr.onerror = () => reject(new Error(
      `Upload was blocked before Cloud Storage could answer (${uploadHost}). `
      + 'No HTTP status came back, so this is not a rejected signature — it is the '
      + "bucket's CORS rule, a blocked network path, or a dropped connection. "
      + 'In DevTools → Network, find the failed request to that host: if the OPTIONS '
      + 'preflight is missing or carries no Access-Control-Allow-Origin for '
      + `${window.location.origin}, the bucket's CORS rule does not list this origin. `
      + 'That is what happens when the app is reached through a custom domain or a '
      + 'load balancer instead of its run.app URL. Fix with ./deploy.sh → 3 → 3.',
    ));
    xhr.onabort = () => reject(new Error('Upload cancelled'));
    xhr.send(file);
  });

  if (onProgress) onProgress(1);
  return gcsUri as string;
};

/**
 * Upload an image before any job exists.
 *
 * `kind: 'reference'` pins the streamer's look for generation; `kind: 'streamer'`
 * supplies a finished streamer and skips generation entirely. Both need a real
 * upload path — a caller cannot be expected to produce a gs:// URI by hand.
 */
export const uploadImage = async (
  file: File,
  kind: 'reference' | 'streamer',
): Promise<string> => {
  const { uploadUrl, gcsUri, requiredHeaders } = await json(
    await apiFetch('/api/autopilot/image-upload-url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contentType: file.type || 'image/png', sizeBytes: file.size, kind }),
    }),
  );
  const res = await fetch(uploadUrl, { method: 'PUT', headers: requiredHeaders || {}, body: file });
  if (!res.ok) throw new Error(`Image upload failed (${res.status})`);
  return gcsUri as string;
};

/** Upload a streamer image the user supplies instead of generating one. */
export const uploadOwnAvatar = async (jobId: string, file: File): Promise<string> => {
  const { uploadUrl, gcsUri, requiredHeaders } = await json(
    await apiFetch(`/api/autopilot/jobs/${jobId}/avatar/upload-url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contentType: file.type || 'image/png' }),
    }),
  );
  const res = await fetch(uploadUrl, {
    method: 'PUT',
    headers: requiredHeaders || {},
    body: file,
  });
  if (!res.ok) throw new Error(`Avatar upload failed (${res.status})`);
  return gcsUri as string;
};

export const createJob = async (spec: AutopilotSubmitSpec): Promise<AutopilotJobView> =>
  json(await apiFetch('/api/autopilot/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(spec),
  }));

export const getJob = async (jobId: string): Promise<AutopilotJobView> =>
  json(await apiFetch(`/api/autopilot/jobs/${jobId}`));

export const listJobs = async (): Promise<AutopilotJobView[]> => {
  const data = await json(await apiFetch('/api/autopilot/jobs'));
  return data?.jobs || [];
};

export const regenerateAvatar = async (
  jobId: string,
  body: { avatarPrompt?: string; avatarRefGcsUri?: string | null },
): Promise<AutopilotJobView> =>
  json(await apiFetch(`/api/autopilot/jobs/${jobId}/avatar/regenerate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }));

export const useUploadedAvatar = async (jobId: string, gcsUri: string): Promise<AutopilotJobView> =>
  json(await apiFetch(`/api/autopilot/jobs/${jobId}/avatar/use-uploaded`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ gcsUri }),
  }));

/** Cross the confirmation gate. Everything expensive happens after this call. */
export const approveAvatar = async (jobId: string, selected: number[] = [0]): Promise<AutopilotJobView> =>
  json(await apiFetch(`/api/autopilot/jobs/${jobId}/avatar/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ selected }),
  }));

export const cancelJob = async (jobId: string): Promise<AutopilotJobView> =>
  json(await apiFetch(`/api/autopilot/jobs/${jobId}/cancel`, { method: 'POST' }));

export const TERMINAL_STATUSES: AutopilotStatus[] = [
  'completed', 'partially_completed', 'failed', 'cancelled',
];

export const isTerminalStatus = (s: AutopilotStatus) => TERMINAL_STATUSES.includes(s);
