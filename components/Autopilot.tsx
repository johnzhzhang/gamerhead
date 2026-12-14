/**
 * Autopilot — one page, one submit, N finished videos.
 *
 * Four sections stack on the same page as the job progresses:
 *   1. brief      — everything the pipeline needs, filled once
 *   2. ⏸ confirm  — the streamer image; the only place a human is required
 *   3. progress   — per-variant status while the batch renders
 *   4. results    — playable previews and download links
 *
 * The confirmation gate is not just a preview. Crossing it is what authorises the
 * expensive half of the run (a 10-variant batch is roughly 40 video generations),
 * and a streamer image cannot be reproduced once regenerated — so it is confirmed
 * before anything is spent, and the cost is stated on the button.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import NeonButton from './NeonButton';
import { TextField, TextArea } from './TextInput';
import type {
  DialoguePacking, GamingDevice, LayoutType, PipPlacement, StackedPlacement, TargetAspectRatio, ToneMode,
} from '../types';
import {
  approveAvatar,
  cancelJob,
  createJob,
  fetchAutopilotConfig,
  getJob,
  isTerminalStatus,
  listJobs,
  regenerateAvatar,
  uploadGameplay,
  uploadImage,
  uploadOwnAvatar,
  useUploadedAvatar,
  type AutopilotConfig,
  type AutopilotJobView,
  type AutopilotGameplaySpec,
  type AutopilotVariantQc,
} from '../services/autopilot';

const POLL_MS = 6000;

interface RecordingRow {
  key: string;
  file: File | null;
  /** Optional per-recording brief; blank means "use the batch's". */
  gameTitle: string;
  gameUrl: string;
  callToAction: string;
  /** Whether the per-recording fields are shown. */
  custom: boolean;
}
let recordingSeq = 0;
const newRecording = (): RecordingRow => ({
  key: `rec-${(recordingSeq += 1)}`, file: null, gameTitle: '', gameUrl: '', callToAction: '', custom: false,
});

/**
 * Fixed choices, same as the wizard. Neither is free text: the device decides how
 * the streamer is described relating to the game, and the pacing selects a
 * word-count table for each shot length — a clip is a fixed 4, 6 or 8 seconds, so
 * dialogue that runs long is cut off mid-sentence.
 */
const DEVICE_OPTIONS: { value: GamingDevice; label: string }[] = [
  { value: 'PC', label: 'PC (keyboard and mouse)' },
  { value: 'Console', label: 'Console (controller)' },
  { value: 'Mobile (Vertical)', label: 'Mobile — held upright' },
  { value: 'Mobile (Horizontal)', label: 'Mobile — held sideways' },
  { value: 'Hands-free (No device)', label: 'Hands-free (no device)' },
];

const PACING_OPTIONS: { value: DialoguePacking; label: string }[] = [
  { value: 'Slow', label: 'Slow — fewer words, room to breathe' },
  { value: 'Normal', label: 'Normal — balanced' },
  { value: 'Fast', label: 'Fast — packed, high energy' },
];

const TONE_OPTIONS: { value: ToneMode; label: string }[] = [
  { value: 'auto', label: 'Auto — match gameplay mood (recommended)' },
  { value: 'empathetic', label: 'Empathetic / Dramatic — worried & compassionate' },
  { value: 'urgent', label: 'Urgent / High-stakes — tense & focused' },
  { value: 'cozy', label: 'Cozy / Relaxed — warm & conversational' },
  { value: 'energetic', label: 'High-energy — upbeat & hype' },
];

/**
 * The id of the batch last opened in this browser.
 *
 * A batch runs server-side and outlives the tab, so without this the work would
 * be unreachable after a reload — the console would claim you can come back and
 * then offer no way to do it.
 */
const LAST_JOB_KEY = 'gh_autopilot_last_job';

const readLastJobId = (): string | null => {
  try { return localStorage.getItem(LAST_JOB_KEY); } catch { return null; }
};
const writeLastJobId = (id: string | null) => {
  try {
    if (id) localStorage.setItem(LAST_JOB_KEY, id);
    else localStorage.removeItem(LAST_JOB_KEY);
  } catch { /* private mode: recovery falls back to the batch list */ }
};

const relativeTime = (iso: string): string => {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return '';
  const mins = Math.round((Date.now() - then) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.round(hrs / 24)}d ago`;
};

const STAGE_LABEL: Record<string, string> = {
  pending: 'Queued',
  script: 'Writing script',
  clips: 'Rendering clips',
  compose: 'Compositing',
  done: 'Ready',
  failed: 'Failed',
};

const QC_ISSUE_LABEL: Record<string, string> = {
  empty_audio: 'missing audio',
  green_screen_broken: 'green screen broken',
  phone_screen_leak: 'phone screen visible',
  ui_artifact: 'fake UI / text overlay',
  speech_cutoff: 'speech cut off at end',
  speech_repeat: 'repeated phrase',
  speech_stall: 'mid-speech stall',
  tone_mismatch: 'tone mismatch',
};

const QcBadge: React.FC<{
  qc?: AutopilotVariantQc;
  expanded?: boolean;
  onToggle?: () => void;
}> = ({ qc, expanded = false, onToggle }) => {
  if (!qc || qc.checked <= 0) return null;
  const hasDetails = Boolean(onToggle && qc.clips && qc.clips.length > 0);
  const chevron = hasDetails ? (
    <span className="ml-1 text-[9px] opacity-75" aria-hidden="true">{expanded ? '▲' : '▼'}</span>
  ) : null;

  let toneClass = 'bg-emerald-900/25 text-emerald-400 border-emerald-800/50 hover:bg-emerald-900/40';
  let label = `QC ✓ ${qc.passed}/${qc.checked}`;
  let title = `All ${qc.checked} clip${qc.checked === 1 ? '' : 's'} passed automated audio & visual QC`;

  if (qc.warned > 0) {
    const reasons = (qc.issues || []).map((c) => QC_ISSUE_LABEL[c] || c).join(', ');
    toneClass = 'bg-amber-900/40 text-amber-300 border-amber-700/60 hover:bg-amber-900/60';
    label = `⚠ Review${qc.warned > 1 ? ` (${qc.warned}/${qc.checked})` : ''}`;
    title = reasons
      ? `Suggested review (${qc.warned}/${qc.checked} clips): ${reasons}`
      : `Suggested review (${qc.warned}/${qc.checked} clips)`;
  } else if (qc.retried > 0) {
    toneClass = 'bg-emerald-900/35 text-emerald-300 border-emerald-700/60 hover:bg-emerald-900/50';
    label = `QC ✓ ${qc.passed}/${qc.checked} (${qc.retried} retried)`;
    title = `All ${qc.checked} clip${qc.checked === 1 ? '' : 's'} passed QC (${qc.retried} auto-retried)`;
  }

  const baseClass = `inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium border flex-shrink-0 transition-colors ${toneClass}`;
  if (hasDetails) {
    return (
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        title={`${title} — click to ${expanded ? 'hide' : 'view'} per-shot details`}
        className={`${baseClass} cursor-pointer`}
      >
        {label}{chevron}
      </button>
    );
  }
  return <span title={title} className={baseClass}>{label}</span>;
};

const QcDetailsPanel: React.FC<{ qc?: AutopilotVariantQc; compact?: boolean }> = ({ qc, compact = false }) => {
  if (!qc?.clips?.length) return null;
  return (
    <div className={compact
      ? 'mt-2 rounded-lg bg-gray-900/70 border border-gray-700/80 px-3 py-2.5 space-y-2'
      : 'border-t border-gray-800 bg-gray-950/70 px-3 py-2.5 space-y-2'}>
      <div className="flex items-center justify-between text-[11px] text-gray-400">
        <span className="font-medium text-gray-300">
          Clip QC Report ({qc.passed}/{qc.checked} passed{qc.retried > 0 ? ` · ${qc.retried} retried` : ''})
        </span>
        <span className="text-[10px] text-gray-500">FFmpeg Audio + Gemini 4</span>
      </div>
      <ul className="space-y-1.5">
        {qc.clips.map((c) => {
          const timeRange = c.startTime && c.endTime
            ? `${c.startTime}–${c.endTime}`
            : (c.duration > 0 ? `${c.duration}s` : '');
          return (
            <li key={c.idx} className="rounded-md bg-gray-900/80 border border-gray-800 px-2.5 py-2">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2">
                  <span className="text-[11px] font-medium text-gray-200">Shot {c.idx + 1}</span>
                  {timeRange && <span className="text-[10px] text-gray-500">{timeRange}</span>}
                </div>
                <div className="flex items-center gap-1.5 flex-wrap">
                  {c.pass ? (
                    <span className="text-[10px] font-medium text-emerald-400">
                      ✓ Pass{c.retries > 0 ? ` (after ${c.retries} retry)` : ''}
                    </span>
                  ) : (
                    <span className="text-[10px] font-medium text-amber-300">
                      ⚠ Review{c.retries > 0 ? ` (${c.retries} retry)` : ''}
                    </span>
                  )}
                </div>
              </div>
              {c.repairedIssues.length > 0 && (
                <div className="mt-1 flex items-center gap-1 flex-wrap">
                  <span className="text-[10px] text-emerald-400/80">Auto-fixed:</span>
                  {c.repairedIssues.map((code) => (
                    <span key={code} className="px-1.5 py-0.2 rounded bg-emerald-950/70 border border-emerald-800/50 text-[10px] text-emerald-300">
                      {QC_ISSUE_LABEL[code] || code}
                    </span>
                  ))}
                </div>
              )}
              {!c.pass && c.issues.length > 0 && (
                <div className="mt-1 flex items-center gap-1 flex-wrap">
                  {c.issues.map((code) => (
                    <span key={code} className="px-1.5 py-0.2 rounded bg-amber-950/70 border border-amber-700/60 text-[10px] text-amber-300">
                      {QC_ISSUE_LABEL[code] || code}
                    </span>
                  ))}
                </div>
              )}
              {c.summary && (
                <p className="mt-1 text-[11px] text-gray-400 leading-relaxed">{c.summary}</p>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
};

const STATUS_LABEL: Record<string, string> = {
  created: 'Preparing',
  awaiting_avatar: 'Waiting for your confirmation',
  running: 'Producing',
  completed: 'All videos ready',
  partially_completed: 'Finished with some failures',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

const Section: React.FC<{ step: string; title: string; hint?: string; children: React.ReactNode }> = ({
  step, title, hint, children,
}) => (
  <section className="bg-google-gray border border-gray-700 rounded-2xl p-6 mb-6">
    <header className="mb-5">
      <div className="flex items-center gap-3">
        <span className="flex-shrink-0 w-7 h-7 rounded-full bg-gray-700 text-gray-200 text-xs font-bold flex items-center justify-center">
          {step}
        </span>
        <h2 className="text-lg font-medium text-gray-100">{title}</h2>
      </div>
      {hint && <p className="text-xs text-gray-400 mt-2 ml-10">{hint}</p>}
    </header>
    {children}
  </section>
);

const SELECT_CLASS = 'w-full bg-gray-800 border border-gray-600 rounded-lg px-3 py-2 text-sm '
  + 'text-gray-200 focus:ring-2 focus:ring-google-blue focus:border-transparent outline-none '
  + 'transition-all disabled:opacity-50';

/** Label + single-select, for the fields that have a fixed set of choices. */
function SelectField<T extends string>({ id, label, value, options, onChange, hint, disabled }: {
  id: string;
  label: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  hint?: string;
  disabled?: boolean;
}) {
  return (
  <div>
    <label htmlFor={id} className="block text-xs text-gray-400 mb-1.5">{label}</label>
    <select id={id} value={value} disabled={disabled}
            onChange={(e) => onChange(e.target.value as T)}
            className={SELECT_CLASS}>
      {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
      {hint && <p className="text-[11px] text-gray-500 mt-1.5">{hint}</p>}
    </div>
  );
}

const INPUT_CLASS = 'w-full bg-gray-800 border border-gray-600 rounded-lg px-3 py-2 text-sm '
  + 'text-gray-200 placeholder-gray-500 focus:ring-2 focus:ring-google-blue focus:border-transparent '
  + 'outline-none transition-all disabled:opacity-50';

/**
 * Label + IME-safe input. TextField/TextArea are unstyled and report changes as
 * (name, value), so the label and class live here rather than being repeated.
 */
const Field: React.FC<{
  name: string;
  label: string;
  value: string;
  onCommit: (name: string, value: string) => void;
  placeholder?: string;
  hint?: string;
  required?: boolean;
  multiline?: boolean;
  rows?: number;
  inputMode?: 'text' | 'url';
  disabled?: boolean;
}> = ({ name, label, value, onCommit, placeholder, hint, required, multiline, rows, inputMode, disabled }) => (
  <div>
    <label htmlFor={`ap-${name}`} className="block text-xs text-gray-400 mb-1.5">
      {label}{required && <span className="text-google-red ml-1" aria-hidden="true">*</span>}
    </label>
    {multiline ? (
      <TextArea id={`ap-${name}`} name={name} value={value} onCommit={onCommit}
                rows={rows ?? 2} placeholder={placeholder} disabled={disabled}
                className={INPUT_CLASS} aria-label={label} />
    ) : (
      <TextField id={`ap-${name}`} name={name} value={value} onCommit={onCommit}
                 inputMode={inputMode} placeholder={placeholder} disabled={disabled}
                 className={INPUT_CLASS} aria-label={label} />
    )}
    {hint && <p className="text-[11px] text-gray-500 mt-1.5">{hint}</p>}
  </div>
);

/**
 * A file picker with a thumbnail. Images go through an upload, never a URI the
 * user has to construct.
 */
const ImagePicker: React.FC<{
  id: string;
  label: string;
  hint?: string;
  file: File | null;
  preview: string | null;
  accept: string;
  disabled?: boolean;
  disabledNote?: string;
  onPick: (f: File | null) => void;
}> = ({ id, label, hint, file, preview, accept, disabled, disabledNote, onPick }) => (
  <div className={disabled ? 'opacity-50' : ''}>
    <label htmlFor={id} className="block text-xs text-gray-400 mb-1.5">{label}</label>
    <div className="flex items-start gap-3">
      {preview && (
        <img src={preview} alt={`${label} preview`}
             className="w-16 h-16 rounded-lg object-cover border border-gray-600 flex-shrink-0" />
      )}
      <div className="flex-1 min-w-0">
        <input id={id} type="file" accept={accept} disabled={disabled}
               onChange={(e) => onPick(e.target.files?.[0] || null)}
               className="w-full text-xs text-gray-400 file:mr-2 file:py-1.5 file:px-3 file:rounded-full file:border-0 file:text-xs file:bg-gray-700 file:text-gray-200 hover:file:bg-gray-600 disabled:cursor-not-allowed" />
        {file && (
          <p className="text-[11px] text-gray-500 mt-1 truncate">
            {file.name} — {(file.size / 1024).toFixed(0)} KB
            <button type="button" onClick={() => onPick(null)} disabled={disabled}
                    className="ml-2 text-gray-500 hover:text-gray-300">remove</button>
          </p>
        )}
        {disabledNote
          ? <p className="text-[11px] text-gray-500 mt-1">{disabledNote}</p>
          : hint && <p className="text-[11px] text-gray-500 mt-1">{hint}</p>}
      </div>
    </div>
  </div>
);

const STATUS_TONE: Record<string, string> = {
  completed: 'text-google-blue',
  partially_completed: 'text-google-yellow',
  failed: 'text-google-red',
  cancelled: 'text-gray-500',
  awaiting_avatar: 'text-google-yellow',
  running: 'text-gray-200',
  created: 'text-gray-400',
};

/**
 * Batches this user has run.
 *
 * The console exists to let people walk away, so there has to be a way back:
 * reopening a batch shows live progress, and for a finished one it re-signs the
 * download links (they expire after an hour).
 */
const BatchList: React.FC<{
  jobs: AutopilotJobView[];
  activeId: string | null;
  busy: boolean;
  onOpen: (id: string) => void;
}> = ({ jobs, activeId, busy, onOpen }) => {
  if (!jobs.length) return null;
  return (
    <section className="bg-google-gray border border-gray-700 rounded-2xl p-5 mb-6">
      <h2 className="text-sm font-medium text-gray-200 mb-1">Your batches</h2>
      <p className="text-[11px] text-gray-500 mb-4">
        Batches keep running after you close this page. Open one to see progress or
        get fresh download links.
      </p>
      <ul className="divide-y divide-gray-700/60">
        {jobs.map((j) => {
          const isActive = j.id === activeId;
          return (
            <li key={j.id} className="py-2.5 flex items-center gap-3 flex-wrap">
              <span className="text-sm text-gray-200 flex-1 min-w-[8rem] truncate">
                {j.gameTitle || 'Untitled'}
                {isActive && <span className="ml-2 text-[10px] text-google-blue">open</span>}
              </span>
              <span className={`text-xs w-40 ${STATUS_TONE[j.status] || 'text-gray-400'}`}>
                {STATUS_LABEL[j.status] || j.status}
              </span>
              <span className="text-xs text-gray-500 w-24">
                {j.doneCount}/{j.variantCount} ready
              </span>
              <span className="text-xs text-gray-500 w-20">{relativeTime(j.updatedAt)}</span>
              <button
                type="button"
                disabled={busy || isActive}
                onClick={() => onOpen(j.id)}
                className="text-xs text-google-blue hover:underline disabled:opacity-40 disabled:no-underline"
              >
                {isActive ? '—' : 'Open'}
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
};

const Bar: React.FC<{ value: number; total: number }> = ({ value, total }) => {
  const pct = total > 0 ? Math.round((value / total) * 100) : 0;
  return (
    <div className="w-full h-1.5 bg-gray-700 rounded-full overflow-hidden" role="progressbar"
         aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
      <div className="h-full bg-google-blue transition-all duration-500" style={{ width: `${pct}%` }} />
    </div>
  );
};

const Autopilot: React.FC = () => {
  const [config, setConfig] = useState<AutopilotConfig | null>(null);
  const [configChecked, setConfigChecked] = useState(false);

  // brief — one object so the IME-safe inputs can share a single commit handler
  const [brief, setBrief] = useState({
    gameTitle: '',
    gameUrl: '',
    callToAction: '',
    extraInstructions: '',
    avatarPrompt: '',
  });
  const commitField = useCallback((name: string, value: string) => {
    setBrief((prev) => (prev[name as keyof typeof prev] === value ? prev : { ...prev, [name]: value }));
  }, []);
  const [gamingDevice, setGamingDevice] = useState<GamingDevice>('PC');
  const [dialoguePacing, setDialoguePacing] = useState<DialoguePacking>('Normal');
  const [toneMode, setToneMode] = useState<ToneMode>('auto');
  const [targetRatio, setTargetRatio] = useState<TargetAspectRatio>('16:9');
  const [expandedQc, setExpandedQc] = useState<Record<string, boolean>>({});
  const toggleQc = useCallback((key: string) => {
    setExpandedQc((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);
  const [layoutType, setLayoutType] = useState<LayoutType>('classic-pip');
  const [pipPlacement, setPipPlacement] = useState<PipPlacement>('bottom-left');
  const [stackedPlacement, setStackedPlacement] = useState<StackedPlacement>('left');
  const [subtitles, setSubtitles] = useState(false);
  const [removeBackground, setRemoveBackground] = useState(false);
  const [searchGrounding, setSearchGrounding] = useState(false);
  const [seamlessContinuity, setSeamlessContinuity] = useState(true);
  const [moodStartFrame, setMoodStartFrame] = useState(true);
  const [variantCount, setVariantCount] = useState(3);
  // One or more recordings. Each row may override the game it shows; blank fields
  // fall back to the brief above, so the common case — several recordings of the
  // same game — needs nothing filled in per row.
  const [recordings, setRecordings] = useState<RecordingRow[]>([newRecording()]);
  const updateRecording = useCallback((key: string, patch: Partial<RecordingRow>) => {
    setRecordings((rows) => rows.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  }, []);
  // Two optional images, both uploaded rather than referenced by URI:
  //   reference — pins the streamer's look while it is generated
  //   streamer  — a finished streamer, which skips generation altogether
  const [refFile, setRefFile] = useState<File | null>(null);
  const [refPreview, setRefPreview] = useState<string | null>(null);
  const [ownFile, setOwnFile] = useState<File | null>(null);
  const [ownPreview, setOwnPreview] = useState<string | null>(null);
  const [gateRefFile, setGateRefFile] = useState<File | null>(null);
  const gateRefInput = useRef<HTMLInputElement>(null);

  // job
  const [job, setJob] = useState<AutopilotJobView | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [uploadPct, setUploadPct] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [regenPrompt, setRegenPrompt] = useState('');
  const [jobs, setJobs] = useState<AutopilotJobView[]>([]);
  const [restoring, setRestoring] = useState(true);
  const commitRegen = useCallback((_n: string, v: string) => setRegenPrompt(v), []);
  const ownAvatarInput = useRef<HTMLInputElement>(null);
  useEffect(() => { setExpandedQc({}); }, [jobId]);

  // Object URLs have to be revoked or the blob leaks for the page's lifetime.
  useEffect(() => {
    if (!refFile) { setRefPreview(null); return undefined; }
    const url = URL.createObjectURL(refFile);
    setRefPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [refFile]);

  useEffect(() => {
    if (!ownFile) { setOwnPreview(null); return undefined; }
    const url = URL.createObjectURL(ownFile);
    setOwnPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [ownFile]);

  const refreshJobs = useCallback(async () => {
    try {
      setJobs(await listJobs());
    } catch { /* the list is a convenience; failing to load it is not fatal */ }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      let cfg: AutopilotConfig | null = null;
      try { cfg = await fetchAutopilotConfig(); } catch { cfg = null; }
      if (cancelled) return;
      setConfig(cfg);
      setConfigChecked(true);
      if (!cfg) { setRestoring(false); return; }
      if (cfg.continuityDefault !== undefined) setSeamlessContinuity(Boolean(cfg.continuityDefault));
      if (cfg.moodStartFrameDefault !== undefined) setMoodStartFrame(Boolean(cfg.moodStartFrameDefault));

      // Reopen whatever this browser was last looking at, then fall back to the
      // newest batch that is still running so an interrupted run is never lost.
      let list: AutopilotJobView[] = [];
      try { list = await listJobs(); } catch { list = []; }
      if (cancelled) return;
      setJobs(list);

      const remembered = readLastJobId();
      const target = list.find((j) => j.id === remembered)
        || list.find((j) => !isTerminalStatus(j.status))
        || null;
      if (target) {
        setJob(target);
        setJobId(target.id);
      } else if (remembered) {
        writeLastJobId(null);
      }
      setRestoring(false);
    })();
    return () => { cancelled = true; };
  }, []);

  // A stacked layout needs the streamer in the opposite orientation, so the
  // placement options change with the aspect ratio.
  useEffect(() => {
    setStackedPlacement((prev) => (targetRatio === '9:16'
      ? (prev === 'top' || prev === 'bottom' ? prev : 'top')
      : (prev === 'left' || prev === 'right' ? prev : 'left')));
  }, [targetRatio]);

  useEffect(() => { writeLastJobId(jobId); }, [jobId]);

  // Poll while the job is live. The GET also nudges the server-side pipeline, so
  // an instance with no background CPU still makes progress while this is open.
  useEffect(() => {
    if (!jobId) return;
    let cancelled = false;
    let timer: number | undefined;

    const poll = async () => {
      try {
        const fresh = await getJob(jobId);
        if (cancelled) return;
        setJob(fresh);
        if (!isTerminalStatus(fresh.status)) timer = window.setTimeout(poll, POLL_MS);
        else refreshJobs();
      } catch (err: any) {
        if (!cancelled) {
          setError(err.message || 'Lost contact with the job');
          timer = window.setTimeout(poll, POLL_MS * 2);
        }
      }
    };
    poll();
    return () => { cancelled = true; if (timer) window.clearTimeout(timer); };
  }, [jobId, refreshJobs]);

  const needsGameplay = layoutType !== 'streamer-only';
  const imageAccept = (config?.allowedImageTypes || ['image/png', 'image/jpeg', 'image/webp']).join(',');
  // Grounding has nothing to search without a store page, so the toggle follows it.
  const groundingAvailable = brief.gameUrl.trim().length > 0
    || (needsGameplay && recordings.some((r) => r.gameUrl.trim().length > 0));
  // Keying only works in a picture-in-picture box: stacked fills its whole slot
  // with the streamer, and streamer-only has no gameplay to sit on.
  const cutoutAvailable = layoutType === 'classic-pip';
  const recordingCount = needsGameplay ? recordings.length : 1;
  // How a batch's videos are named on screen. Single-recording batches keep the
  // plain "Video n"; with several recordings each is "Recording r · n", numbered
  // within its recording, matching the download names the server gives them.
  const jobRecordings = job?.gameplays || [];
  const multiRecording = jobRecordings.length > 1;
  const perRecording = job?.variantsPerGameplay || job?.variantCount || 1;
  const recordingName = (gi: number) => {
    const g = jobRecordings[gi];
    const title = g?.gameTitle && g.gameTitle !== job?.gameTitle ? ` — ${g.gameTitle}` : '';
    return `Recording ${gi + 1}${title}${g?.label ? ` (${g.label})` : ''}`;
  };
  const videoName = (idx: number, gi = 0) => (multiRecording
    ? `R${gi + 1} · ${(idx % perRecording) + 1}`
    : `Video ${idx + 1}`);
  const totalVideos = variantCount * recordingCount;
  const estClipsPerVideo = (config?.maxClipSeconds ?? 10) >= 10 ? 2 : 4;
  const estimatedClips = totalVideos * estClipsPerVideo;
  const overBatch = !!config && totalVideos > config.maxBatch;

  // A streamer has to come from somewhere: either a description to generate from,
  // or a finished image the user supplies.
  const hasStreamerSource = brief.avatarPrompt.trim().length > 0 || !!ownFile;
  const formValid = useMemo(() => (
    brief.gameTitle.trim().length > 0
    && hasStreamerSource
    && (!needsGameplay || recordings.every((r) => !!r.file))
    && variantCount >= 1
    && !overBatch
  ), [brief.gameTitle, hasStreamerSource, needsGameplay, recordings, variantCount, overBatch]);

  const submit = useCallback(async () => {
    setError(null);
    setBusy('Preparing');
    setUploadPct(0);
    try {
      // Recordings are uploaded one after another so the progress bar means
      // something; each goes straight to storage.
      let gameplayGcsUri: string | null = null;
      const gameplays: AutopilotGameplaySpec[] = [];
      if (needsGameplay) {
        for (let i = 0; i < recordings.length; i += 1) {
          const r = recordings[i];
          if (!r.file) continue;
          setBusy(recordings.length > 1 ? `Uploading recording ${i + 1} of ${recordings.length}` : 'Uploading gameplay');
          setUploadPct(0);
          const uri = await uploadGameplay(r.file, setUploadPct);
          gameplays.push({
            gcsUri: uri,
            label: r.file.name,
            gameTitle: r.gameTitle.trim(),
            gameUrl: r.gameUrl.trim(),
            callToAction: r.callToAction.trim(),
          });
        }
        gameplayGcsUri = gameplays[0]?.gcsUri || null;
      }

      let avatarRefGcsUri: string | null = null;
      let avatarImageGcsUri: string | null = null;
      if (ownFile) {
        setBusy('Uploading your streamer image');
        avatarImageGcsUri = await uploadImage(ownFile, 'streamer');
      } else if (refFile) {
        setBusy('Uploading the reference image');
        avatarRefGcsUri = await uploadImage(refFile, 'reference');
      }

      setBusy(ownFile ? 'Preparing' : 'Generating the streamer');
      const created = await createJob({
        gameTitle: brief.gameTitle.trim(),
        gameUrl: brief.gameUrl.trim(),
        callToAction: brief.callToAction.trim(),
        gamingDevice,
        dialoguePacing,
        toneMode,
        extraInstructions: brief.extraInstructions.trim(),
        targetRatio,
        layoutType,
        pipPlacement,
        stackedPlacement,
        subtitles,
        removeBackground: removeBackground && cutoutAvailable,
        searchGrounding: searchGrounding && groundingAvailable,
        seamlessContinuity,
        moodStartFrame,
        variantCount,
        // One recording is sent exactly as before, so single-recording batches
        // are unchanged end to end.
        ...(gameplays.length > 1 ? { gameplays } : { gameplayGcsUri }),
        avatarPrompt: brief.avatarPrompt.trim(),
        avatarRefGcsUri,
        avatarImageGcsUri,
      });
      setJob(created);
      setJobId(created.jobId || created.id);
      refreshJobs();
    } catch (err: any) {
      setError(err.message || 'Could not start the batch');
    } finally {
      setBusy(null);
    }
  }, [
    needsGameplay, recordings, refFile, ownFile, brief, gamingDevice, dialoguePacing, toneMode,
    targetRatio, layoutType,
    pipPlacement, stackedPlacement, subtitles, removeBackground, cutoutAvailable,
    searchGrounding, groundingAvailable, seamlessContinuity, moodStartFrame,
    variantCount, refreshJobs,
  ]);

  const act = useCallback(async (label: string, fn: () => Promise<AutopilotJobView>) => {
    setError(null);
    setBusy(label);
    try {
      setJob(await fn());
    } catch (err: any) {
      setError(err.message || `${label} failed`);
    } finally {
      setBusy(null);
    }
  }, []);

  const onPickOwnAvatar = useCallback(async (file: File) => {
    if (!jobId) return;
    await act('Uploading your image', async () => {
      const gcsUri = await uploadOwnAvatar(jobId, file);
      return useUploadedAvatar(jobId, gcsUri);
    });
  }, [jobId, act]);

  const openJob = useCallback(async (id: string) => {
    setError(null);
    setBusy('Opening');
    try {
      // Re-fetching also re-signs the download links, which expire after an hour.
      const fresh = await getJob(id);
      setJob(fresh);
      setJobId(id);
    } catch (err: any) {
      setError(err.message || 'Could not open that batch');
    } finally {
      setBusy(null);
    }
  }, []);

  /** Back to a blank brief. The batch itself is untouched and stays in the list. */
  const reset = useCallback(() => {
    setRecordings([newRecording()]);
    setJob(null);
    setJobId(null);
    setError(null);
    setUploadPct(0);
    setRegenPrompt('');
    setGateRefFile(null);
    setRefFile(null);
    setOwnFile(null);
    refreshJobs();
  }, [refreshJobs]);

  if (!configChecked || (config && restoring)) {
    return (
      <div className="max-w-4xl mx-auto py-16 text-center text-gray-500 text-sm">
        {configChecked ? 'Looking for batches you left running…' : 'Checking availability…'}
      </div>
    );
  }

  if (!config) {
    return (
      <div className="max-w-2xl mx-auto py-16 text-center">
        <h2 className="text-lg text-gray-200 mb-2">Autopilot is not enabled</h2>
        <p className="text-sm text-gray-400">
          Batch production is switched off for this deployment. Enable it with{' '}
          <code className="text-gray-300 bg-gray-800 px-1.5 py-0.5 rounded">./deploy.sh</code> → mode 4.
        </p>
      </div>
    );
  }

  const awaiting = job?.status === 'awaiting_avatar';
  const running = job?.status === 'running';
  const finished = job ? isTerminalStatus(job.status) : false;
  const candidateUrl = job?.avatarCandidateUrls?.[0] || null;
  const maxMb = Math.round(config.uploadMaxBytes / 1048576);

  return (
    <div className="max-w-4xl mx-auto w-full animate-fade-in pb-16">
      <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-light text-gray-100">Autopilot</h1>
          <p className="text-sm text-gray-400 mt-1">
            Fill this in once, confirm the streamer, and collect the finished videos.
            Script, shot list, clips and compositing all run unattended.
          </p>
        </div>
        {job && (
          <NeonButton variant="secondary" onClick={reset} disabled={!!busy}>
            New batch
          </NeonButton>
        )}
      </div>

      {error && (
        <div className="mb-6 p-4 rounded-xl bg-google-red/10 border border-google-red/40 text-sm text-google-red" role="alert">
          {error}
        </div>
      )}

      <BatchList jobs={jobs} activeId={jobId} busy={!!busy} onOpen={openJob} />

      {/* ── 1. brief ─────────────────────────────────────────────────── */}
      {!job && (
        <Section step="1" title="The brief" hint="Everything the pipeline needs. You will not be asked again.">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <Field name="gameTitle" label="Game title" value={brief.gameTitle} onCommit={commitField}
                   placeholder="Blockfall" required disabled={!!busy} />
            <Field name="gameUrl" label="Store page URL" value={brief.gameUrl} onCommit={commitField}
                   inputMode="url" disabled={!!busy}
                   placeholder="https://store.steampowered.com/app/123456/Your_Game/"
                   hint="The game's official store or product page. Needed if you want the script grounded in real facts." />
            <Field name="callToAction" label="Call to action" value={brief.callToAction} onCommit={commitField}
                   placeholder="Play free now" disabled={!!busy} />
            <SelectField<GamingDevice> id="ap-device" label="Device / platform" value={gamingDevice}
                         options={DEVICE_OPTIONS} onChange={setGamingDevice} disabled={!!busy}
                         hint="Decides how the streamer is shown holding the game." />
            <SelectField<DialoguePacking> id="ap-pacing" label="Dialogue pacing" value={dialoguePacing}
                         options={PACING_OPTIONS} onChange={setDialoguePacing} disabled={!!busy}
                         hint="Sets the word and syllable budget per shot so speech finishes cleanly." />
            <SelectField<ToneMode> id="ap-tone" label="Emotional tone" value={toneMode}
                         options={TONE_OPTIONS} onChange={setToneMode} disabled={!!busy}
                         hint="Auto matches expression and voice to each scene (e.g. serious on dramatic/sad footage)." />
            <div className="md:col-span-2">
              <Field name="extraInstructions" label="Extra direction (optional)" multiline
                     value={brief.extraInstructions} onCommit={commitField} disabled={!!busy}
                     placeholder="Anything the script should mention or avoid" />
            </div>
            <div className="md:col-span-2">
              <Field name="avatarPrompt" label="Streamer appearance and background"
                     multiline required={!ownFile}
                     value={brief.avatarPrompt} onCommit={commitField} disabled={!!busy || !!ownFile}
                     placeholder="An energetic streamer with headphones in a neon-lit room"
                     hint={ownFile
                       ? 'Ignored while you are supplying your own streamer image.'
                       : 'This is what gets rendered next for your confirmation.'} />
            </div>
          </div>

          {/* Two optional images. Both are uploaded — the API never asks the user
              for a storage URI. */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mt-6">
            <ImagePicker
              id="ap-ref"
              label="Reference image (optional)"
              hint="Pins the streamer's look. Generation follows this face or character instead of inventing one."
              file={refFile}
              preview={refPreview}
              accept={imageAccept}
              disabled={!!busy || !!ownFile}
              disabledNote={ownFile ? 'Not needed — you are supplying the streamer directly.' : undefined}
              onPick={setRefFile}
            />
            <ImagePicker
              id="ap-own"
              label="Or use my own streamer image (optional)"
              hint="Skips generation entirely. You will still confirm it before any video is produced."
              file={ownFile}
              preview={ownPreview}
              accept={imageAccept}
              disabled={!!busy}
              onPick={(f) => { setOwnFile(f); if (f) setRefFile(null); }}
            />
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mt-6">
            <div>
              <label htmlFor="ap-ratio" className="block text-xs text-gray-400 mb-1.5">Aspect ratio</label>
              <select id="ap-ratio" value={targetRatio}
                      onChange={(e) => setTargetRatio(e.target.value as TargetAspectRatio)}
                      className="w-full bg-gray-800 border border-gray-600 rounded-lg px-3 py-2 text-sm text-gray-200">
                <option value="16:9">16:9 landscape</option>
                <option value="9:16">9:16 portrait</option>
              </select>
            </div>
            <div>
              <label htmlFor="ap-layout" className="block text-xs text-gray-400 mb-1.5">Layout</label>
              <select id="ap-layout" value={layoutType}
                      onChange={(e) => setLayoutType(e.target.value as LayoutType)}
                      className="w-full bg-gray-800 border border-gray-600 rounded-lg px-3 py-2 text-sm text-gray-200">
                <option value="classic-pip">Picture in picture</option>
                <option value="stacked">Stacked</option>
                <option value="streamer-only">Streamer only</option>
              </select>
            </div>
            <div>
              {layoutType === 'classic-pip' && (
                <>
                  <label htmlFor="ap-pip" className="block text-xs text-gray-400 mb-1.5">Streamer corner</label>
                  <select id="ap-pip" value={pipPlacement}
                          onChange={(e) => setPipPlacement(e.target.value as PipPlacement)}
                          className="w-full bg-gray-800 border border-gray-600 rounded-lg px-3 py-2 text-sm text-gray-200">
                    <option value="bottom-left">Bottom left</option>
                    <option value="bottom-right">Bottom right</option>
                    <option value="top-left">Top left</option>
                    <option value="top-right">Top right</option>
                  </select>
                </>
              )}
              {layoutType === 'stacked' && (
                <>
                  <label htmlFor="ap-stack" className="block text-xs text-gray-400 mb-1.5">Streamer position</label>
                  <select id="ap-stack" value={stackedPlacement}
                          onChange={(e) => setStackedPlacement(e.target.value as StackedPlacement)}
                          className="w-full bg-gray-800 border border-gray-600 rounded-lg px-3 py-2 text-sm text-gray-200">
                    {targetRatio === '9:16'
                      ? [<option key="t" value="top">Top</option>, <option key="b" value="bottom">Bottom</option>]
                      : [<option key="l" value="left">Left</option>, <option key="r" value="right">Right</option>]}
                  </select>
                </>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mt-6 items-end">
            <div>
              <label htmlFor="ap-count" className="block text-xs text-gray-400 mb-1.5">
                {recordingCount > 1
                  ? `Videos per recording (${config.maxBatch} max in total)`
                  : `How many videos (${config.maxBatch} max)`}
              </label>
              <input id="ap-count" type="number" min={1} max={config.maxBatch} value={variantCount}
                     onChange={(e) => setVariantCount(Math.max(1, Math.min(config.maxBatch, Number(e.target.value) || 1)))}
                     aria-invalid={overBatch}
                     className={`w-full bg-gray-800 border rounded-lg px-3 py-2 text-sm text-gray-200 ${overBatch ? 'border-red-500' : 'border-gray-600'}`} />
              <p className={`text-[11px] mt-1.5 ${overBatch ? 'text-red-400' : 'text-gray-500'}`} role={overBatch ? 'alert' : undefined}>
                {recordingCount > 1
                  ? `${recordingCount} recordings × ${variantCount} = ${totalVideos} video${totalVideos === 1 ? '' : 's'}`
                    + (overBatch ? ` — over the ${config.maxBatch}-video limit. Lower this or remove a recording.` : '.')
                    + ' Each gets its own script; all share the streamer you confirm next.'
                  : 'Each gets its own script and angle; they share the streamer you confirm next.'}
              </p>
            </div>
            <div className="flex flex-col gap-3 pb-1">
              <label className="flex items-center gap-2 text-sm text-gray-300">
                <input type="checkbox" checked={subtitles} onChange={(e) => setSubtitles(e.target.checked)}
                       className="w-4 h-4 accent-google-blue" />
                Burn in subtitles
              </label>
              <label className={`flex items-start gap-2 text-sm ${cutoutAvailable ? 'text-gray-300' : 'text-gray-500'}`}>
                <input type="checkbox" checked={removeBackground && cutoutAvailable}
                       disabled={!cutoutAvailable}
                       onChange={(e) => setRemoveBackground(e.target.checked)}
                       className="w-4 h-4 accent-google-blue mt-0.5" />
                <span>
                  Remove the streamer's background
                  <span className="block text-[11px] text-gray-500">
                    {cutoutAvailable
                      ? 'Generates a native transparent cutout (Nano Banana 3) so the streamer sits directly on your gameplay with no webcam frame. Avoid bright green clothing.'
                      : 'Only available with the picture-in-picture layout.'}
                  </span>
                </span>
              </label>
              <label className="flex items-start gap-2 text-sm text-gray-300">
                <input type="checkbox" checked={seamlessContinuity}
                       onChange={(e) => setSeamlessContinuity(e.target.checked)}
                       className="w-4 h-4 accent-google-blue mt-0.5" />
                <span>
                  Seamless shot continuity (Omni 1.2 Extend)
                  <span className="block text-[11px] text-gray-500">
                    Chains multi-shot clips sequentially so pose, phone grip and voice flow with zero jump cuts. Uncheck for faster parallel rendering.
                  </span>
                </span>
              </label>
              <label className="flex items-start gap-2 text-sm text-gray-300">
                <input type="checkbox" checked={moodStartFrame}
                       onChange={(e) => setMoodStartFrame(e.target.checked)}
                       className="w-4 h-4 accent-google-blue mt-0.5" />
                <span>
                  Auto emotion-matched start frame
                  <span className="block text-[11px] text-gray-500">
                    For dramatic or urgent footage, derives a concerned same-person opening frame (Nano Banana 3) so clips never start with a smile.
                  </span>
                </span>
              </label>
              <label className={`flex items-start gap-2 text-sm ${groundingAvailable ? 'text-gray-300' : 'text-gray-500'}`}>
                <input type="checkbox" checked={searchGrounding && groundingAvailable}
                       disabled={!groundingAvailable}
                       onChange={(e) => setSearchGrounding(e.target.checked)}
                       className="w-4 h-4 accent-google-blue mt-0.5" />
                <span>
                  Look the game up with Google Search
                  <span className="block text-[11px] text-gray-500">
                    {groundingAvailable
                      ? 'Scripts cite real mechanics and features instead of guessing. Adds a few seconds per variant.'
                      : 'Add the store page URL above to enable this.'}
                  </span>
                </span>
              </label>
            </div>
          </div>

          {needsGameplay && (
            <div className="mt-6">
              <div className="flex items-center justify-between mb-1.5">
                <span className="block text-xs text-gray-400">
                  Gameplay footage (up to {maxMb} MB each)
                </span>
                {recordings.length < config.maxBatch && (
                  <button type="button" onClick={() => setRecordings((rows) => [...rows, newRecording()])}
                          className="text-xs text-google-blue hover:underline">
                    + Add another recording
                  </button>
                )}
              </div>
              <div className="space-y-3">
                {recordings.map((r, i) => (
                  <div key={r.key} className={recordings.length > 1 ? 'bg-gray-900/60 border border-gray-700 rounded-lg p-3' : ''}>
                    <div className="flex items-center gap-3">
                      {recordings.length > 1 && (
                        <span className="text-xs text-gray-500 w-6 shrink-0">#{i + 1}</span>
                      )}
                      <input id={i === 0 ? 'ap-file' : `ap-file-${r.key}`} type="file"
                             aria-label={`Gameplay recording ${i + 1}`}
                             accept={config.allowedGameplayTypes.join(',')}
                             onChange={(e) => updateRecording(r.key, { file: e.target.files?.[0] || null })}
                             className="flex-1 min-w-0 text-sm text-gray-400 file:mr-3 file:py-2 file:px-4 file:rounded-full file:border-0 file:text-sm file:bg-gray-700 file:text-gray-200 hover:file:bg-gray-600" />
                      {recordings.length > 1 && (
                        <button type="button" aria-label={`Remove recording ${i + 1}`}
                                onClick={() => setRecordings((rows) => rows.filter((x) => x.key !== r.key))}
                                className="text-xs text-gray-500 hover:text-red-400 shrink-0">
                          Remove
                        </button>
                      )}
                    </div>
                    {r.file && (
                      <p className="text-[11px] text-gray-500 mt-1.5">
                        {r.file.name} — {(r.file.size / 1048576).toFixed(1)} MB.
                        {recordings.length === 1 && ' Uploaded straight to storage, not through the app.'}
                      </p>
                    )}
                    {recordings.length > 1 && (
                      <div className="mt-2">
                        <label className="flex items-center gap-2 text-xs text-gray-400">
                          <input type="checkbox" checked={r.custom}
                                 onChange={(e) => updateRecording(r.key, { custom: e.target.checked })}
                                 className="w-3.5 h-3.5 accent-google-blue" />
                          This recording is a different game
                        </label>
                        {r.custom && (
                          <div className="grid grid-cols-1 md:grid-cols-3 gap-2 mt-2">
                            {([
                              ['gameTitle', 'Game title', brief.gameTitle],
                              ['gameUrl', 'Store page URL', brief.gameUrl],
                              ['callToAction', 'Call to action', brief.callToAction],
                            ] as const).map(([field, label, fallback]) => (
                              <input key={field} type="text" aria-label={`${label} for recording ${i + 1}`}
                                     value={r[field]} placeholder={fallback ? `${label} (default: ${fallback})` : label}
                                     onChange={(e) => updateRecording(r.key, { [field]: e.target.value } as Partial<RecordingRow>)}
                                     className="w-full bg-gray-800 border border-gray-600 rounded-lg px-3 py-1.5 text-xs text-gray-200 placeholder-gray-500" />
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>
              {recordings.length > 1 && (
                <p className="text-[11px] text-gray-500 mt-2">
                  Each recording gets its own scripts written against its own footage. Fields left
                  blank use the brief above.
                </p>
              )}
            </div>
          )}

          {busy && busy.startsWith('Uploading') && busy !== 'Uploading your streamer image' && busy !== 'Uploading the reference image' && (
            <div className="mt-4">
              <p className="text-xs text-gray-400 mb-1.5">{busy}… {Math.round(uploadPct * 100)}%</p>
              <Bar value={uploadPct * 100} total={100} />
            </div>
          )}

          <div className="mt-8 flex items-center gap-4">
            <NeonButton onClick={submit} disabled={!formValid || !!busy} isLoading={!!busy}>
              Generate the streamer
            </NeonButton>
            <p className="text-xs text-gray-500">
              Nothing is rendered yet beyond one streamer image — you confirm it before any video is produced.
            </p>
          </div>
        </Section>
      )}

      {/* ── 2. the confirmation gate ──────────────────────────────────── */}
      {job && (awaiting || job.status === 'created') && (
        <Section step="2" title="Confirm your streamer"
                 hint="This is the one step that needs you. The same streamer appears in every video, and regenerating never returns the same person — so it is settled before anything is spent.">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div
              className="bg-gray-900 rounded-xl border border-gray-700 overflow-hidden flex items-center justify-center min-h-[240px]"
              style={job.removeBackground ? {
                backgroundColor: '#1b1d21',
                backgroundImage:
                  'linear-gradient(45deg, #2b2f36 25%, transparent 25%), '
                  + 'linear-gradient(-45deg, #2b2f36 25%, transparent 25%), '
                  + 'linear-gradient(45deg, transparent 75%, #2b2f36 75%), '
                  + 'linear-gradient(-45deg, transparent 75%, #2b2f36 75%)',
                backgroundSize: '20px 20px',
                backgroundPosition: '0 0, 0 10px, 10px -10px, -10px 0px',
              } : undefined}
            >
              {candidateUrl
                ? <img src={candidateUrl} alt="Generated streamer" className="w-full h-auto" />
                : <p className="text-sm text-gray-500 p-6 text-center">
                    {job.error || 'No image yet — try regenerating.'}
                  </p>}
            </div>

            <div className="flex flex-col">
              <Field name="regenPrompt" label="Adjust the description and try again" multiline rows={3}
                     value={regenPrompt} onCommit={commitRegen} disabled={!!busy}
                     placeholder="Leave blank to reuse the description you gave" />
              <div className="mt-3">
                <button type="button" disabled={!!busy}
                        onClick={() => gateRefInput.current?.click()}
                        className="text-xs text-google-blue hover:underline disabled:opacity-50">
                  {gateRefFile ? `Reference: ${gateRefFile.name} (change)` : 'Attach a reference image'}
                </button>
                {gateRefFile && (
                  <button type="button" disabled={!!busy} onClick={() => setGateRefFile(null)}
                          className="text-xs text-gray-500 hover:text-gray-300 ml-3">
                    remove
                  </button>
                )}
                <input id="ap-gate-ref" ref={gateRefInput} type="file" accept={imageAccept}
                       className="hidden" aria-hidden="true"
                       onChange={(e) => { setGateRefFile(e.target.files?.[0] || null); e.target.value = ''; }} />
                <p className="text-[11px] text-gray-500 mt-1">
                  A reference image makes the next attempt follow that look instead of inventing a new person.
                </p>
              </div>

              <div className="flex flex-wrap gap-3 mt-4">
                <NeonButton variant="secondary" disabled={!!busy}
                            onClick={() => act('Regenerating', async () => {
                              const refUri = gateRefFile ? await uploadImage(gateRefFile, 'reference') : undefined;
                              return regenerateAvatar(jobId!, {
                                avatarPrompt: regenPrompt.trim() || undefined,
                                ...(refUri ? { avatarRefGcsUri: refUri } : {}),
                              });
                            })}>
                  Regenerate
                </NeonButton>
                <NeonButton variant="secondary" disabled={!!busy}
                            onClick={() => ownAvatarInput.current?.click()}>
                  Upload my own
                </NeonButton>
                <input id="ap-gate-own" ref={ownAvatarInput} type="file" accept={imageAccept}
                       className="hidden" aria-hidden="true"
                       onChange={(e) => {
                         const f = e.target.files?.[0];
                         if (f) onPickOwnAvatar(f);
                         e.target.value = '';
                       }} />
              </div>

              <p className="text-[11px] text-gray-500 mt-3">
                Regenerated {job.avatar.regenCount} time{job.avatar.regenCount === 1 ? '' : 's'}.
                Images are cheap — videos are not, so take your time here.
              </p>

              <div className="mt-auto pt-6">
                <div className="p-3 rounded-lg bg-gray-800/60 border border-gray-700 mb-4">
                  <p className="text-xs text-gray-300">
                    Confirming starts <strong className="text-gray-100">{job.variantCount} video{job.variantCount === 1 ? '' : 's'}</strong>,
                    roughly <strong className="text-gray-100">{job.costPreview?.estimatedClips ?? estimatedClips} clip generations</strong>.
                  </p>
                  {job.costPreview?.veoSafetyNet && (
                    <p className="text-[11px] text-gray-500 mt-1">
                      Up to {job.costPreview.veoBudget} may fall back to Veo (pay-as-you-go) if a clip is safety-blocked.
                    </p>
                  )}
                </div>
                <div className="flex gap-3">
                  <NeonButton disabled={!!busy || !candidateUrl} isLoading={busy === 'Starting'}
                              onClick={() => act('Starting', () => approveAvatar(jobId!, [0]))}>
                    Confirm and produce {job.variantCount} video{job.variantCount === 1 ? '' : 's'}
                  </NeonButton>
                  <NeonButton variant="danger" disabled={!!busy}
                              onClick={() => act('Cancelling', () => cancelJob(jobId!))}>
                    Cancel
                  </NeonButton>
                </div>
              </div>
            </div>
          </div>
        </Section>
      )}

      {/* ── 3. progress ──────────────────────────────────────────────── */}
      {job && (running || finished) && (
        <Section step="3" title={STATUS_LABEL[job.status] || job.status}
                 hint={running
                   ? 'Running server-side — you can close this tab and come back.'
                   : undefined}>
          <div className="mb-5">
            <div className="flex justify-between text-xs text-gray-400 mb-2">
              <span>{job.doneCount} of {job.variantCount} ready{job.failedCount ? ` · ${job.failedCount} failed` : ''}</span>
              <span>{job.clipProgress.ready}/{job.clipProgress.total} clips</span>
            </div>
            <Bar value={job.clipProgress.ready} total={job.clipProgress.total} />
          </div>

          <ul className="divide-y divide-gray-700/60">
            {job.variants.map((v) => {
              const rowKey = `step3-${v.idx}`;
              const isOpen = Boolean(expandedQc[rowKey]);
              return (
                <li key={v.idx} className="py-3">
                  <div className="flex items-center gap-4">
                    <span className="text-xs text-gray-500 w-16 flex-shrink-0">{videoName(v.idx, v.gameplayIdx ?? 0)}</span>
                    <span className={`text-sm flex-shrink-0 w-32 ${
                      v.stage === 'done' ? 'text-google-blue'
                        : v.stage === 'failed' ? 'text-google-red' : 'text-gray-300'
                    }`}>
                      {STAGE_LABEL[v.stage] || v.stage}
                    </span>
                    <span className="text-xs text-gray-500 flex-shrink-0 w-20">
                      {v.shots > 0 ? `${v.clipsReady}/${v.shots}` : '—'}
                    </span>
                    <QcBadge qc={v.qc} expanded={isOpen} onToggle={() => toggleQc(rowKey)} />
                    <span className="text-xs text-gray-500 truncate flex-1" title={v.error || undefined}>
                      {v.error || ''}
                    </span>
                  </div>
                  {isOpen && <QcDetailsPanel qc={v.qc} compact />}
                </li>
              );
            })}
          </ul>

          {job.qc && job.qc.checked > 0 && (
            <p className="text-[11px] text-gray-500 mt-4">
              Clip QC: {job.qc.passed}/{job.qc.checked} passed
              {job.qc.retried > 0 ? ` · ${job.qc.retried} auto-retried` : ''}
              {job.qc.warned > 0 ? ` · ${job.qc.warned} flagged for review` : ''}.
            </p>
          )}

          {job.veo.used > 0 && (
            <p className="text-[11px] text-gray-500 mt-2">
              {job.veo.used} of {job.veo.budget} Veo fallbacks used.
            </p>
          )}

          {running && (
            <div className="mt-6">
              <NeonButton variant="danger" disabled={!!busy}
                          onClick={() => act('Cancelling', () => cancelJob(jobId!))}>
                Stop this batch
              </NeonButton>
            </div>
          )}
        </Section>
      )}

      {/* ── 4. results ───────────────────────────────────────────────── */}
      {job && (job.outputs?.length || 0) > 0 && (
        <Section step="4" title="Your videos"
                 hint="Links stay valid for an hour; reload this page to refresh them.">
          {(multiRecording ? jobRecordings.map((g) => g.idx) : [0]).map((gi) => {
            const items = job.outputs!.filter((o) => !multiRecording || (o.gameplayIdx ?? 0) === gi);
            if (!items.length) return null;
            return (
              <div key={gi} className={multiRecording ? 'mb-8' : ''}>
                {multiRecording && (
                  <h4 className="text-sm text-gray-300 mb-3">{recordingName(gi)}</h4>
                )}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                  {items.map((o) => {
                    const variantQc = job.variants.find((v) => v.idx === o.idx)?.qc;
                    const cardKey = `step4-${o.idx}`;
                    const isOpen = Boolean(expandedQc[cardKey]);
                    return (
                      <div key={o.idx} className="bg-gray-900 rounded-xl border border-gray-700 overflow-hidden">
                        <video src={o.url} controls preload="metadata" className="w-full bg-black" />
                        <div className="p-3 flex items-center justify-between gap-3">
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="text-xs text-gray-400">{videoName(o.idx, o.gameplayIdx ?? 0)}</span>
                            <QcBadge qc={variantQc} expanded={isOpen} onToggle={() => toggleQc(cardKey)} />
                          </div>
                          <a href={o.downloadUrl || o.url}
                             download={o.downloadName || `video-${o.idx + 1}.mp4`}
                             className="text-xs text-google-blue hover:underline flex-shrink-0">
                            Download
                          </a>
                        </div>
                        {isOpen && <QcDetailsPanel qc={variantQc} />}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}

          {finished && (
            <div className="mt-8 flex items-center gap-4">
              <NeonButton variant="secondary" onClick={reset}>Start another batch</NeonButton>
              {job.status === 'partially_completed' && (
                <p className="text-xs text-gray-500">
                  {job.failedCount} video{job.failedCount === 1 ? '' : 's'} could not be produced.
                  The ones above are unaffected.
                </p>
              )}
            </div>
          )}
        </Section>
      )}

      {job && finished && (job.outputs?.length || 0) === 0 && (
        <Section step="4" title="Nothing was produced">
          <p className="text-sm text-gray-400 mb-6">
            {job.error || 'Every video failed. The per-video reasons are listed above.'}
          </p>
          <NeonButton variant="secondary" onClick={reset}>Try again</NeonButton>
        </Section>
      )}
    </div>
  );
};

export default Autopilot;
