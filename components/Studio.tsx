
import React, { useState, useRef, useCallback, useEffect } from 'react';
import NeonButton from './NeonButton';
import {
  ScriptResult, AvatarConfig, VeoSegment, LayoutType, TargetAspectRatio,
  PipPlacement, StackedPlacement, ExportRecord, VideoModel, ToneMode,
  DialoguePacking, ClipQcRecord,
} from '../types';
import {
  generateVeoClip, stitchClipsServer, burnSubtitlesServer, saveExportToGcs,
  fetchAppConfig, generateMoodStartFrame, uploadStudioGameplay, composeMixServer,
} from '../services/gemini';
import { compositePipVideo } from '../utils/videoUtils';
import { logEvent } from '../services/logging';
import { buildFallbackSrt } from '../utils/subtitles';

/**
 * What to do with a finished render: hand the user the file, or just show it.
 * Rendering is identical either way — only delivery differs.
 */
type DeliverMode = 'download' | 'preview';

const SERIOUS_MOODS = new Set(['dramatic_sad', 'urgent_crisis', 'tense_suspense']);
const MOOD_LABEL: Record<string, string> = {
  dramatic_sad: 'Dramatic / Sad',
  urgent_crisis: 'Urgent Crisis',
  tense_suspense: 'Tense',
  cozy_warm: 'Cozy',
  exciting_hype: 'High Energy',
  funny_playful: 'Playful',
  relieved_hopeful: 'Relieved',
};
const isSeriousClientMood = (sceneMood?: string, toneMode?: ToneMode): boolean => (
  toneMode === 'empathetic'
  || toneMode === 'urgent'
  || (sceneMood ? SERIOUS_MOODS.has(sceneMood.toLowerCase()) : false)
);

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

const StudioQcBadge: React.FC<{
  qc?: ClipQcRecord | null;
  expanded?: boolean;
  onToggle?: () => void;
}> = ({ qc, expanded = false, onToggle }) => {
  if (!qc || !qc.checked) return null;
  const toneClass = !qc.pass
    ? 'bg-amber-900/40 text-amber-300 border-amber-700/60 hover:bg-amber-900/60'
    : qc.retries > 0
      ? 'bg-emerald-900/35 text-emerald-300 border-emerald-700/60 hover:bg-emerald-900/50'
      : 'bg-emerald-900/25 text-emerald-400 border-emerald-800/50 hover:bg-emerald-900/40';
  const label = !qc.pass
    ? `⚠ Review${qc.retries > 0 ? ` (${qc.retries} retry)` : ''}`
    : qc.retries > 0
      ? `QC ✓ (${qc.retries} retried)`
      : 'QC ✓';
  const title = !qc.pass
    ? `Suggested review: ${(qc.issues || []).map(c => QC_ISSUE_LABEL[c] || c).join(', ') || qc.summary}`
    : qc.retries > 0
      ? `Passed QC after ${qc.retries} auto-retry`
      : 'Passed automated audio & visual QC';
  const baseClass = `inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold border transition-colors ${toneClass}`;
  if (onToggle) {
    return (
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        title={`${title} — click to ${expanded ? 'hide' : 'view'} QC details`}
        className={`${baseClass} cursor-pointer`}
      >
        {label}
        <span className="ml-1 text-[8px] opacity-75" aria-hidden="true">{expanded ? '▲' : '▼'}</span>
      </button>
    );
  }
  return <span title={title} className={baseClass}>{label}</span>;
};

interface StudioProps {
  scriptResult: ScriptResult | null;
  segments: VeoSegment[];
  setSegments: React.Dispatch<React.SetStateAction<VeoSegment[]>>;
  avatarImage: string | null;
  avatarImageGcsUri?: string | null;
  avatarConfig: AvatarConfig;
  gameplayFile: File | null;
  layoutType: LayoutType;
  targetAspectRatio: TargetAspectRatio;
  pipPlacement: PipPlacement;
  stackedPlacement: StackedPlacement;
  onGenerateScript: () => void;
  isLoading: boolean;
  statusMessage: string;
  externalError: string | null;
  gamingDevice?: string;
  toneMode?: ToneMode;
  dialoguePacking?: DialoguePacking;
  /** Called whenever a render is persisted to GCS, so it lands in project history. */
  onExportSaved?: (record: ExportRecord) => void;
}

const Studio: React.FC<StudioProps> = ({
    scriptResult,
    segments,
    setSegments,
    avatarImage,
    avatarImageGcsUri,
    avatarConfig,
    gameplayFile,
    layoutType,
    targetAspectRatio,
    pipPlacement,
    stackedPlacement,
    onGenerateScript,
    isLoading,
    statusMessage,
    externalError,
    gamingDevice,
    toneMode = 'auto',
    dialoguePacking = 'Normal',
    onExportSaved
}) => {
  const [error, setError] = useState<string | null>(null);
  
  // Cancellation Control
  const abortControllerRef = useRef<AbortController | null>(null);

  // State for final stitch playback & processing
  const [showFinalPlayer, setShowFinalPlayer] = useState(false);
  const [finalBlobs, setFinalBlobs] = useState<string[]>([]);
  const [currentPlayIndex, setCurrentPlayIndex] = useState(0);
  const [isProcessingExport, setIsProcessingExport] = useState(false);
  const [exportProgress, setExportProgress] = useState<string | null>(null);

  // Preview of the actual finished export (previously the file was only
  // auto-downloaded and never shown).
  const [exportPreview, setExportPreview] = useState<{
      url: string;
      fileName: string;
      kind: 'streamer' | 'composite';
      subtitles: boolean;
      gcsUri?: string;
      saveError?: string;
      downloaded: boolean;
  } | null>(null);
  const [deliverMode, setDeliverMode] = useState<DeliverMode>('download');

  // Revoke the preview object URL when it is replaced or the view unmounts.
  const previewUrlRef = useRef<string | null>(null);
  useEffect(() => {
      previewUrlRef.current = exportPreview?.url || null;
      return () => {
          if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
      };
  }, [exportPreview?.url]);

  // The player fills the viewport, so a fresh render below the fold would be
  // easy to miss — scroll it into view.
  const previewPanelRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
      if (exportPreview && !isProcessingExport) {
          previewPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
  }, [exportPreview?.url, isProcessingExport]);
  
  // Audio Mix State
  const [audioVolumes, setAudioVolumes] = useState({ streamer: 1.2, gameplay: 0.3 });

  // Video Model Selection
  // Not user-selectable: defaults to Gemini Omni 1.2 Flash (GA PayGo) with
  // automatic server-side Veo 3.1 safety net on <= 8s RAI blocks.
  const veoModel: VideoModel = 'gemini-omni-1.2-flash';

  // Generation Mode Selection (Single vs 2 Options)
  const [genMode, setGenMode] = useState<'single' | 'options'>('single');

  // v1.9 Studio ↔ Autopilot parity toggles (initialized from /api/config)
  const [seamlessExtend, setSeamlessExtend] = useState(true);
  const [autoMoodStartFrame, setAutoMoodStartFrame] = useState(true);
  const [autoClipQc, setAutoClipQc] = useState(true);
  const [maxClipSeconds, setMaxClipSeconds] = useState(10);
  const [generatingStatus, setGeneratingStatus] = useState<Record<number, string>>({});
  const [expandedQcShots, setExpandedQcShots] = useState<Record<number, boolean>>({});
  const [isBrowserFallbackExport, setIsBrowserFallbackExport] = useState(false);
  const moodFrameCacheRef = useRef<{ key: string; imageData: string } | null>(null);
  const uploadedGameplayRef = useRef<{ key: string; gcsUri: string } | null>(null);

  useEffect(() => {
      fetchAppConfig().then((cfg) => {
          if (!cfg) return;
          setSeamlessExtend(cfg.seamlessContinuityDefault);
          setAutoMoodStartFrame(cfg.moodStartFrameDefault);
          setAutoClipQc(cfg.qcEnabled);
          setMaxClipSeconds(cfg.maxClipSeconds || 10);
      }).catch(() => {});
  }, []);

  // Burn subtitles on export (built from script dialogue)
  const [burnSubtitles, setBurnSubtitles] = useState(false);

  const handleDownloadScript = () => {
      if (!scriptResult) return;
      const element = document.createElement("a");
      const file = new Blob([scriptResult.fullText], {type: 'text/plain'});
      element.href = URL.createObjectURL(file);
      element.download = "streamer_script.txt";
      document.body.appendChild(element);
      element.click();
      document.body.removeChild(element);
  };

  // --- Frame Extraction Utility ---
  const extractLastFrame = async (videoUrl: string): Promise<string> => {
    return new Promise((resolve, reject) => {
        const video = document.createElement('video');
        video.crossOrigin = "anonymous";
        video.muted = true;
        video.src = videoUrl;
        
        video.onloadedmetadata = () => {
            video.currentTime = Math.max(0, video.duration - 0.1); // Seek to end
        };

        video.onseeked = () => {
            try {
                const canvas = document.createElement('canvas');
                canvas.width = video.videoWidth;
                canvas.height = video.videoHeight;
                const ctx = canvas.getContext('2d');
                if (!ctx) {
                    reject(new Error("Could not get canvas context"));
                    return;
                }
                ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
                const dataUrl = canvas.toDataURL('image/png');
                resolve(dataUrl);
            } catch (e) {
                reject(e);
            }
        };

        video.onerror = (e) => reject(new Error("Error loading video for frame extraction"));
    });
  };

  const handleStopAll = () => {
      // Abort active generation
      if (abortControllerRef.current) {
          abortControllerRef.current.abort();
          abortControllerRef.current = null;
      }
  };

  const selectSegmentOption = (index: number, optionIndex: number) => {
      setSegments(prev => {
          const newSegs = [...prev];
          const seg = newSegs[index];
          if (seg.videoOptions && seg.videoOptions[optionIndex]) {
              newSegs[index] = {
                  ...seg,
                  selectedOptionIndex: optionIndex,
                  videoUrl: seg.videoOptions[optionIndex],
                  videoGcsUri: seg.videoOptionGcsUris?.[optionIndex],
                  qc: seg.videoOptionQcs?.[optionIndex] ?? null,
                  extended: seg.videoOptionExtended?.[optionIndex],
              };
          }
          return newSegs;
      });
  };

  const handleGenerateSegment = useCallback(async (index: number) => {
    // 1. Abort any PREVIOUSLY running generation (stops subsequent clips if they are running)
    if (abortControllerRef.current) {
        abortControllerRef.current.abort();
    }

    // 2. Create new controller
    const controller = new AbortController();
    abortControllerRef.current = controller;

    const currentSegment = segments[index];
    const strategy = index === 0 ? 'avatar' : (currentSegment.startingFrame || 'continuity');
    const prevSegment = index > 0 ? segments[index - 1] : null;
    const prevUrl = prevSegment?.videoUrl || null;

    if (strategy === 'continuity' && (!prevSegment || !prevUrl)) {
        setError(`Cannot generate Shot ${index + 1}. Previous shot video is missing (Required for continuity).`);
        abortControllerRef.current = null;
        return;
    }
    if (strategy === 'avatar' && !avatarImage) {
        setError("Missing starting image source.");
        abortControllerRef.current = null;
        return;
    }

    const setStatus = (text: string) => {
        setGeneratingStatus(prev => ({ ...prev, [index]: text }));
    };

    // Update state to generating immediately so mood-frame & frame-extraction show progress
    setSegments(prev => {
        const newSegs = [...prev];
        newSegs[index] = {
            ...newSegs[index],
            isGenerating: true,
            videoUrl: undefined,
            videoGcsUri: undefined,
            videoOptions: undefined,
            videoOptionGcsUris: undefined,
            videoOptionQcs: undefined,
            videoOptionExtended: undefined,
            selectedOptionIndex: undefined,
            qc: undefined,
            extended: undefined,
        };
        return newSegs;
    });
    setError(null);
    setStatus('Preparing start frame...');

    const avatarPromptText = [avatarConfig.appearance, avatarConfig.setting]
        .map(s => (s || '').trim())
        .filter(Boolean)
        .join('. ');

    try {
        let startImageBase64: string | null = null;

        if (strategy === 'avatar') {
            startImageBase64 = avatarImage;
            if (autoMoodStartFrame && isSeriousClientMood(currentSegment.sceneMood, toneMode) && avatarImage) {
                const cacheKey = `${avatarImageGcsUri || `${avatarImage.length}:${avatarImage.slice(-64)}`}|${Boolean(avatarConfig.removeBackground)}`;
                if (moodFrameCacheRef.current?.key === cacheKey) {
                    startImageBase64 = moodFrameCacheRef.current.imageData;
                } else {
                    setStatus('Matching serious start frame...');
                    try {
                        const moodFrame = await generateMoodStartFrame({
                            avatarGcsUri: avatarImageGcsUri,
                            avatarBase64: avatarImage,
                            avatarPrompt: avatarPromptText,
                            gamingDevice,
                            aspectRatio: avatarConfig.aspectRatio,
                            removeBackground: Boolean(avatarConfig.removeBackground),
                            signal: controller.signal,
                        });
                        if (moodFrame?.imageData) {
                            moodFrameCacheRef.current = { key: cacheKey, imageData: moodFrame.imageData };
                            startImageBase64 = moodFrame.imageData;
                        }
                    } catch (moodErr: any) {
                        if (moodErr?.name === 'AbortError') throw moodErr;
                        console.warn('[Studio] Serious mood start frame skipped (using base avatar):', moodErr?.message);
                    }
                }
            }
        } else {
            // Always extract the previous clip's last frame — used directly for
            // image-to-video, and as an instant fallback if Omni Extend fails.
            startImageBase64 = await extractLastFrame(prevUrl!);
        }

        if (!startImageBase64) {
            throw new Error("Missing starting image source.");
        }

        const useExtend = strategy === 'continuity'
            && seamlessExtend
            && Boolean(prevSegment?.videoGcsUri)
            && currentSegment.duration <= 10;

        setStatus(useExtend ? 'Extending seamlessly (Omni 1.2)...' : 'Generating clip...');

        const clipOpts = {
            segment: currentSegment,
            avatarPrompt: avatarPromptText,
            toneMode,
            dialoguePacing: dialoguePacking,
            removeBackground: Boolean(avatarConfig.removeBackground),
            isFinalShot: index === segments.length - 1,
            prevClipGcsUri: useExtend ? prevSegment?.videoGcsUri : undefined,
            enableExtend: useExtend,
            enableQc: autoClipQc,
            onStatus: setStatus,
        };

        if (genMode === 'options') {
            const p1 = generateVeoClip(
                currentSegment.prompt,
                currentSegment.dialogue,
                startImageBase64,
                avatarConfig.aspectRatio,
                currentSegment.duration,
                veoModel,
                controller.signal,
                gamingDevice,
                clipOpts
            );
            const p2 = generateVeoClip(
                currentSegment.prompt,
                currentSegment.dialogue,
                startImageBase64,
                avatarConfig.aspectRatio,
                currentSegment.duration,
                veoModel,
                controller.signal,
                gamingDevice,
                clipOpts
            );

            const [res1, res2] = await Promise.all([p1, p2]);

            setSegments(prev => {
                const newSegs = [...prev];
                newSegs[index] = {
                    ...newSegs[index],
                    videoOptions: [res1.blobUrl, res2.blobUrl],
                    videoOptionGcsUris: [res1.gcsUri, res2.gcsUri],
                    videoOptionQcs: [res1.qc ?? null, res2.qc ?? null],
                    videoOptionExtended: [res1.extended, res2.extended],
                    videoUrl: undefined, // Needs user choice
                    videoGcsUri: undefined,
                    selectedOptionIndex: undefined,
                    generatedAt: Date.now(),
                    generatedUsingPrevUrl: prevUrl || undefined,
                    isGenerating: false
                };
                return newSegs;
            });
        } else {
            const clip = await generateVeoClip(
                currentSegment.prompt,
                currentSegment.dialogue,
                startImageBase64,
                avatarConfig.aspectRatio,
                currentSegment.duration,
                veoModel,
                controller.signal,
                gamingDevice,
                clipOpts
            );

            setSegments(prev => {
                const newSegs = [...prev];
                newSegs[index] = {
                    ...newSegs[index],
                    dialogue: clip.updatedDialogue || newSegs[index].dialogue,
                    videoUrl: clip.blobUrl,
                    videoGcsUri: clip.gcsUri,
                    qc: clip.qc ?? null,
                    extended: clip.extended,
                    generatedAt: Date.now(),
                    generatedUsingPrevUrl: prevUrl || undefined,
                    isGenerating: false
                };
                return newSegs;
            });
        }

        if (abortControllerRef.current === controller) {
             abortControllerRef.current = null;
        }

    } catch (err: any) {
        if (err.name === 'AbortError' || err.message?.includes('Aborted')) {
            console.log(`Generation for segment ${index} aborted.`);
        } else {
            console.error(err);
            setError(err.message || `Generation failed for Segment ${index + 1}.`);
        }

        setSegments(prev => {
            const newSegs = [...prev];
            newSegs[index] = { ...newSegs[index], isGenerating: false };
            return newSegs;
        });

        if (abortControllerRef.current === controller) {
             abortControllerRef.current = null;
        }
    } finally {
        setGeneratingStatus(prev => {
            const next = { ...prev };
            delete next[index];
            return next;
        });
    }
  }, [
      segments, avatarImage, avatarImageGcsUri, avatarConfig.aspectRatio,
      avatarConfig.appearance, avatarConfig.setting, avatarConfig.removeBackground,
      setSegments, veoModel, genMode, gamingDevice, toneMode, dialoguePacking,
      seamlessExtend, autoMoodStartFrame, autoClipQc,
  ]);

  const updateSegmentField = (index: number, field: 'prompt' | 'dialogue', value: string) => {
      setSegments(prev => {
          const newSegs = [...prev];
          // @ts-ignore
          newSegs[index] = { ...newSegs[index], [field]: value };
          return newSegs;
      });
  };

  const updateSegmentDuration = (index: number, duration: number) => {
      setSegments(prev => {
          const newSegs = [...prev];
          newSegs[index] = { ...newSegs[index], duration };
          return newSegs;
      });
  };

  const updateSegmentStrategy = (index: number, strategy: 'avatar' | 'continuity') => {
      setSegments(prev => {
          const newSegs = [...prev];
          newSegs[index] = { ...newSegs[index], startingFrame: strategy };
          return newSegs;
      });
  };

  const handleStitchAndPlay = () => {
     const blobs = segments.map(s => s.videoUrl).filter(url => url !== undefined) as string[];
     if (blobs.length !== segments.length) {
         setError("Please generate all video segments before stitching.");
         return;
     }
     setFinalBlobs(blobs);
     setCurrentPlayIndex(0);
     setShowFinalPlayer(true);
  };

  // --- Export Handlers ---
  const subtitleLogMeta = () => ({ subtitles: burnSubtitles ? 'on' : 'off' });

  /**
   * Trigger the browser download. Kept alongside the new preview so the
   * existing "click export, get a file" behaviour is unchanged.
   */
  const triggerDownload = (url: string, fileName: string) => {
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
  };

  /** Show the finished render and record it in project history. */
  const publishExport = (
      blob: Blob,
      fileName: string,
      kind: 'streamer' | 'composite',
      gcsUri: string | undefined,
      saveError: string | undefined,
      deliver: DeliverMode,
  ) => {
      const previewUrl = URL.createObjectURL(blob);
      if (deliver === 'download') triggerDownload(previewUrl, fileName);
      setExportPreview({
          url: previewUrl,
          fileName,
          kind,
          subtitles: burnSubtitles,
          gcsUri,
          saveError,
          downloaded: deliver === 'download',
      });

      if (gcsUri && onExportSaved) {
          onExportSaved({
              gcsUri,
              kind,
              subtitles: burnSubtitles,
              aspectRatio: targetAspectRatio,
              layoutType: kind === 'composite' ? layoutType : undefined,
              fileName,
              createdAt: Date.now(),
          });
      }
  };

  const handleDownloadStreamerOnly = async (deliver: DeliverMode = 'download') => {
    if (finalBlobs.length === 0) return;
    setIsProcessingExport(true);
    setIsBrowserFallbackExport(false);
    setDeliverMode(deliver);
    setError(null);
    setExportProgress("Stitching clips on server...");
    
    try {
        const subtitleSrt = burnSubtitles ? buildFallbackSrt(segments) : undefined;
        const clipGcsUris = segments.map(s => s.videoGcsUri).filter((u): u is string => Boolean(u && u.startsWith('gs://')));
        const canComposeFromGcs = clipGcsUris.length === segments.length && clipGcsUris.length > 0;

        let stitchedBlob: Blob;
        let gcsUri: string | undefined;

        if (canComposeFromGcs) {
            const res = await composeMixServer({
                clipGcsUris,
                layoutType: 'streamer-only',
                targetRatio: targetAspectRatio,
                subtitleSrt,
                onProgress: setExportProgress,
            });
            stitchedBlob = res.blob;
            gcsUri = res.gcsUri;
        } else {
            const res = await stitchClipsServer(
                finalBlobs,
                setExportProgress,
                subtitleSrt,
                true,
            );
            stitchedBlob = res.blob;
            gcsUri = res.gcsUri;
        }
        const ext = stitchedBlob.type.includes('mp4') ? 'mp4' : 'webm';

        const suffix = burnSubtitles ? '_Subtitled' : '';
        let filename = `Gamerheads_Streamer${suffix}_${Date.now()}`;
        if (gameplayFile) {
            const originalName = gameplayFile.name.substring(0, gameplayFile.name.lastIndexOf('.')) || gameplayFile.name;
            filename = `Gamerheads_Streamer_${originalName}${suffix}_${Date.now()}`;
        }
        const fileName = `${filename}.${ext}`;

        publishExport(
            stitchedBlob,
            fileName,
            'streamer',
            gcsUri,
            gcsUri ? undefined : 'Could not be saved to cloud storage — download only.',
            deliver,
        );

        logEvent('export', 'stitch-only', 'success', {
            aspectRatio: targetAspectRatio,
            gcsUri,
            ...subtitleLogMeta(),
        });

    } catch (e: any) {
        console.error("Export failed", e);
        setError(e?.message || "Failed to export streamer video.");
        logEvent('export', 'stitch-only', 'failed', { error: String(e), ...subtitleLogMeta() });
    } finally {
        setIsProcessingExport(false);
        setIsBrowserFallbackExport(false);
        setExportProgress(null);
    }
  };

  const handleDownloadFullGameplay = async (deliver: DeliverMode = 'download') => {
      if (finalBlobs.length === 0) return;
      
      // If Streamer Only, redirect to simple stitch
      if (layoutType === 'streamer-only') {
          await handleDownloadStreamerOnly(deliver);
          return;
      }

      if (!gameplayFile) {
          setError("Gameplay video is missing. Cannot create composite.");
          return;
      }

      setIsProcessingExport(true);
      setIsBrowserFallbackExport(false);
      setDeliverMode(deliver);
      setError(null);

      const wantsSubtitles = burnSubtitles;
      const subtitleSrt = wantsSubtitles ? buildFallbackSrt(segments) : '';
      const clipGcsUris = segments.map(s => s.videoGcsUri).filter((u): u is string => Boolean(u && u.startsWith('gs://')));
      const canUseServerCompose = clipGcsUris.length === segments.length && clipGcsUris.length > 0;

      try {
          let finalBlob: Blob | null = null;
          let gcsUri: string | undefined;
          let saveError: string | undefined;
          let usedServerCompose = false;

          // Primary path: Server-side FFmpeg compose (exact parity with Autopilot).
          // Avoids Chrome's AudioContext.resume() user-gesture deadlock, 1x real-time
          // tab-throttling hangs, and Cloud Run's 32 MiB MediaRecorder upload limit.
          if (canUseServerCompose) {
              try {
                  const fileKey = `${gameplayFile.name}:${gameplayFile.size}:${gameplayFile.lastModified}`;
                  let gameplayGcsUri = uploadedGameplayRef.current?.key === fileKey
                      ? uploadedGameplayRef.current.gcsUri
                      : null;

                  if (!gameplayGcsUri) {
                      setExportProgress('Uploading gameplay for server mix (0%)...');
                      gameplayGcsUri = await uploadStudioGameplay(gameplayFile, (frac) => {
                          setExportProgress(`Uploading gameplay for server mix (${Math.round(frac * 100)}%)...`);
                      });
                      uploadedGameplayRef.current = { key: fileKey, gcsUri: gameplayGcsUri };
                  }

                  const serverMix = await composeMixServer({
                      clipGcsUris,
                      gameplayGcsUri,
                      layoutType,
                      targetRatio: targetAspectRatio,
                      pipPlacement,
                      stackedPlacement,
                      volumes: audioVolumes,
                      removeBackground: Boolean(avatarConfig.removeBackground) && layoutType === 'classic-pip',
                      subtitleSrt,
                      onProgress: setExportProgress,
                  });
                  finalBlob = serverMix.blob;
                  gcsUri = serverMix.gcsUri;
                  usedServerCompose = true;
              } catch (serverErr: any) {
                  const msg = String(serverErr?.message || '');
                  // Surface real FFmpeg/validation failures (e.g. missing green screen);
                  // only fall back to browser canvas if GCS upload/bucket is unavailable.
                  const isStorageUnavailable = /No GCS bucket|network\/CORS|upload URL/i.test(msg);
                  if (!isStorageUnavailable) {
                      throw serverErr;
                  }
                  console.warn('[Studio] Server-side mix unavailable, falling back to browser compositor:', msg);
              }
          }

          // Fallback path (local dev without GCS bucket): browser Canvas compositor
          if (!usedServerCompose || !finalBlob) {
              setIsBrowserFallbackExport(true);
              setExportProgress("Stitching streamer clips...");
              const { blob: stitchedStreamerBlob } = await stitchClipsServer(finalBlobs, setExportProgress);
              const stitchedStreamerUrl = URL.createObjectURL(stitchedStreamerBlob);

              setExportProgress("Compositing in browser (keep this tab active)...");
              const compositeBlob = await compositePipVideo(
                  gameplayFile,
                  stitchedStreamerUrl,
                  audioVolumes,
                  layoutType,
                  targetAspectRatio,
                  pipPlacement,
                  stackedPlacement,
                  setExportProgress,
                  Boolean(avatarConfig.removeBackground) && layoutType === 'classic-pip',
              );
              URL.revokeObjectURL(stitchedStreamerUrl);

              finalBlob = compositeBlob;

              if (wantsSubtitles && subtitleSrt.trim()) {
                  const burned = await burnSubtitlesServer(compositeBlob, subtitleSrt, setExportProgress, true, {
                      layoutType, targetRatio: targetAspectRatio, pipPlacement, stackedPlacement,
                  });
                  finalBlob = burned.blob;
                  gcsUri = burned.gcsUri;
              }

              if (!gcsUri) {
                  try {
                      gcsUri = await saveExportToGcs(finalBlob, 'mix', setExportProgress);
                  } catch (uploadErr) {
                      console.error('Saving export to GCS failed', uploadErr);
                      saveError = 'Could not be saved to cloud storage — download only.';
                  }
              }
          }

          const ext = finalBlob.type.includes('mp4') ? 'mp4' : 'webm';
          const originalName = gameplayFile.name.substring(0, gameplayFile.name.lastIndexOf('.')) || gameplayFile.name;
          const suffix = wantsSubtitles ? '_Subtitled' : '';
          const fileName = `GamerHeads_${originalName}_Mix${suffix}_${Date.now()}.${ext}`;

          publishExport(finalBlob, fileName, 'composite', gcsUri, saveError, deliver);

          logEvent('export', 'composite', 'success', {
              aspectRatio: targetAspectRatio,
              layout: layoutType,
              engine: usedServerCompose ? 'server-ffmpeg' : 'browser-canvas',
              gcsUri,
              ...subtitleLogMeta(),
          });

      } catch (e: any) {
          console.error("Full export failed", e);
          setError(e?.message || "Failed to create final composite video.");
          logEvent('export', 'composite', 'failed', { error: String(e), ...subtitleLogMeta() });
      } finally {
          setIsProcessingExport(false);
          setIsBrowserFallbackExport(false);
          setExportProgress(null);
      }
  };
  
  const isAnyGenerating = segments.some(s => s.isGenerating);

  // --- Render ---

  if (!avatarImage) {
    return (
      <div className="h-full flex flex-col items-center justify-center text-center p-12 bg-google-surface rounded-3xl border border-gray-700 shadow-card">
        <div className="text-6xl mb-4 grayscale opacity-30">🎬</div>
        <h2 className="text-2xl font-bold text-gray-400 mb-2">Studio Locked</h2>
        <p className="text-gray-400 max-w-md">
             Complete the Project Details and generate your Avatar to proceed with this step.
        </p>
      </div>
    );
  }

  // If we don't have segments yet (and not generating), show the generation start button
  if (segments.length === 0) {
       return (
        <div className="bg-google-surface border border-gray-700 rounded-3xl p-12 flex flex-col items-center text-center shadow-card animate-fade-in">
           <div className="w-20 h-20 bg-gray-800 rounded-full flex items-center justify-center mb-6 border border-gray-700">
             {isLoading ? (
                 <div className="w-10 h-10 border-4 border-google-blue border-t-transparent rounded-full animate-spin"></div>
             ) : (
                 <span className="text-4xl">📝</span>
             )}
           </div>
           <h2 className="text-2xl font-bold text-white mb-4">
               {isLoading ? 'Generating Script & Shots...' : 'Ready for Production'}
           </h2>
           <p className="text-gray-400 max-w-lg mb-6">
             {isLoading 
                ? statusMessage 
                : "Your project details and avatar are ready. Click below to generate your script and shot list."}
           </p>
           {isLoading && (
               <p className="text-xs text-google-yellow mb-8 animate-pulse font-bold">
                   ⚠️ Keep this tab active to ensure video processing completes smoothly.
               </p>
           )}
           {!isLoading && (
               <NeonButton onClick={onGenerateScript}>
                 Generate Script & Shot List
               </NeonButton>
           )}
           {externalError && (
               <div className="mt-8 p-4 bg-red-900/20 border border-red-900/50 text-red-300 rounded-xl text-sm max-w-lg flex items-start gap-3 animate-fade-in">
                   <svg className="w-5 h-5 shrink-0 mt-0.5" fill="currentColor" viewBox="0 0 20 20"><path fillRule="evenodd" d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7 4a1 1 0 11-2 0 1 1 0 012 0zm-1-9a1 1 0 00-1 1v4a1 1 0 102 0V6a1 1 0 00-1-1z" clipRule="evenodd" /></svg>
                   <div className="text-left">
                       <strong className="block font-bold mb-1">Generation Failed</strong>
                       {externalError}
                   </div>
               </div>
           )}
        </div>
       );
  }

  return (
    <div className="min-h-full animate-fade-in pb-20 relative">

      {/* Header */}
      <div className="mb-8 flex justify-between items-end">
         <div>
             <h1 className="text-2xl font-bold text-white mb-2 flex items-center gap-3">
                 <span>🎬</span> Production Studio
             </h1>
             <p className="text-gray-400">Review shots, generate clips sequentially, and stitch them together.</p>
             <div className="mt-2 flex flex-wrap gap-2">
                 <span className="text-xs bg-gray-800 text-gray-400 px-2 py-1 rounded border border-gray-700">Format: {targetAspectRatio}</span>
                 <span className="text-xs bg-gray-800 text-gray-400 px-2 py-1 rounded border border-gray-700">Layout: {layoutType}</span>
                 {toneMode && toneMode !== 'auto' && (
                     <span className="text-xs bg-blue-900/20 text-blue-300 px-2 py-1 rounded border border-blue-800/50">Tone: {toneMode}</span>
                 )}
             </div>
             {scriptResult?.groundingUrls && scriptResult.groundingUrls.length > 0 && (
                 <div className="mt-3 flex flex-wrap gap-2 items-center">
                     <span className="text-xs text-google-blue font-bold flex items-center gap-1 shrink-0">
                         🔍 Researched Sources:
                     </span>
                     {scriptResult.groundingUrls.map((url, idx) => {
                         let display = `Source ${idx + 1}`;
                         try {
                             display = new URL(url).hostname.replace('www.', '');
                         } catch { /* ignore */ }
                         return (
                             <a
                                 key={idx}
                                 href={url}
                                 target="_blank"
                                 rel="noopener noreferrer"
                                 className="text-[10px] bg-blue-900/20 text-blue-300 hover:text-white px-2 py-0.5 rounded border border-blue-900/50 hover:bg-google-blue/30 transition-all truncate max-w-[150px]"
                                 title={url}
                             >
                                 {display}
                             </a>
                         );
                     })}
                 </div>
             )}
         </div>
         <button 
              onClick={handleDownloadScript}
              className="text-xs text-gray-400 hover:text-white flex items-center gap-1 bg-gray-800 hover:bg-gray-700 px-3 py-1.5 rounded-lg border border-gray-700 transition-colors"
          >
              <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" /></svg>
              Download Script
          </button>
      </div>

      {error && (
        <div className="mb-6 p-4 bg-red-900/30 border border-red-700/50 text-red-200 rounded-xl sticky top-20 z-30 shadow-md backdrop-blur-md">
          {error}
        </div>
      )}

      {/* Segments List */}
      <div className="space-y-12">
            
            {/* Toolbar Area - Split into Left (Model/Options) and Right (Actions) */}
            <div className="flex flex-col sm:flex-row justify-between items-start sm:items-end sticky top-20 z-20 pointer-events-none gap-4 mb-6">

                {/* Left: Model & Mode Selectors */}
                <div className="pointer-events-auto flex flex-col md:flex-row gap-3">
                    <div className="bg-[#2D2D2D] p-1.5 rounded-xl border border-gray-700 shadow-float backdrop-blur-md">
                         {/* The model is no longer a user choice. Gemini Omni 1.2 Flash (GA)
                             is used by default with server-side safety fallback. */}
                         <div className="flex items-center gap-1.5 px-2 py-1">
                            <span className="px-2 py-1 rounded-lg text-xs font-bold bg-google-green text-gray-900 flex items-center gap-1">
                                Gemini Omni 1.2
                                <span className="text-[8px] font-bold opacity-80">GA</span>
                            </span>
                         </div>
                         <div className="mt-1 text-[9px] text-gray-400 max-w-[240px] leading-tight px-1">
                            GA video model (3–15s). Automatic server-side safety fallback.
                         </div>
                    </div>

                    <div className="bg-[#2D2D2D] p-1.5 rounded-xl border border-gray-700 shadow-float backdrop-blur-md">
                         <div className="flex gap-1">
                            <button
                                onClick={() => setGenMode('single')}
                                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${
                                    genMode === 'single'
                                    ? 'bg-google-blue text-gray-900 shadow-sm'
                                    : 'text-gray-400 hover:text-white hover:bg-white/5'
                                }`}
                            >
                                Single Clip
                            </button>
                            <button
                                 onClick={() => setGenMode('options')}
                                 className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${
                                    genMode === 'options'
                                    ? 'bg-google-blue text-gray-900 shadow-sm'
                                    : 'text-gray-400 hover:text-white hover:bg-white/5'
                                }`}
                            >
                                2 Options (Parallel)
                            </button>
                         </div>
                         <div className="mt-1.5 text-[9px] text-gray-400 max-w-[200px] leading-tight px-1">
                            Choose 1 of 2 before final editing.
                         </div>
                    </div>

                    <div className="bg-[#2D2D2D] px-3 py-2 rounded-xl border border-gray-700 shadow-float backdrop-blur-md flex flex-wrap items-center gap-x-4 gap-y-1.5">
                         <label className="flex items-center gap-1.5 text-[11px] text-gray-200 cursor-pointer select-none" title="Chains Prev Clip shots using Omni 1.2 native extend for seamless pose and voice">
                             <input
                                 type="checkbox"
                                 checked={seamlessExtend}
                                 onChange={(e) => setSeamlessExtend(e.target.checked)}
                                 className="w-3.5 h-3.5 accent-google-blue cursor-pointer"
                             />
                             <span>Seamless Extend</span>
                         </label>
                         <label className="flex items-center gap-1.5 text-[11px] text-gray-200 cursor-pointer select-none" title="Uses Nano Banana 3 to generate a concerned/serious start frame for tragic or urgent shots">
                             <input
                                 type="checkbox"
                                 checked={autoMoodStartFrame}
                                 onChange={(e) => setAutoMoodStartFrame(e.target.checked)}
                                 className="w-3.5 h-3.5 accent-google-blue cursor-pointer"
                             />
                             <span>Mood Start Frame</span>
                         </label>
                         <label className="flex items-center gap-1.5 text-[11px] text-gray-200 cursor-pointer select-none" title="Runs FFmpeg audio + Gemini 4 multimodal QC with 1 automatic targeted retry on defects">
                             <input
                                 type="checkbox"
                                 checked={autoClipQc}
                                 onChange={(e) => setAutoClipQc(e.target.checked)}
                                 className="w-3.5 h-3.5 accent-google-blue cursor-pointer"
                             />
                             <span>Auto QC</span>
                         </label>
                    </div>
                </div>

                {/* Right: Actions */}
                <div className="pointer-events-auto shadow-float rounded-full bg-[#2D2D2D] p-1.5 flex gap-2 border border-gray-700 backdrop-blur-md">
                    {isAnyGenerating ? (
                         <NeonButton 
                            onClick={handleStopAll} 
                            variant="danger"
                            className="shadow-none rounded-full"
                        >
                            Stop Generating
                        </NeonButton>
                    ) : (
                        <NeonButton 
                            onClick={handleStitchAndPlay} 
                            disabled={segments.some(s => !s.videoUrl)}
                            variant={segments.every(s => s.videoUrl) ? 'primary' : 'secondary'}
                            className="shadow-none rounded-full"
                        >
                            Preview Final Video
                        </NeonButton>
                    )}
                </div>
            </div>

            <div className="bg-blue-900/20 border border-blue-800/50 p-4 rounded-xl text-sm text-blue-200 mb-6 flex items-start gap-3">
                <span className="text-xl">💡</span>
                <div>
                    <strong className="block font-bold mb-1">Pro Tip: Fine-tune your shots</strong>
                    You can edit the <strong>Dialogue</strong> and <strong>Visual Prompt</strong> for each shot below before generating to get the perfect result.
                </div>
            </div>

            <div className="space-y-6">
                {segments.map((seg, idx) => {
                    // Logic: User decides via UI. Default for index > 0 is 'continuity'.
                    // If no choice made yet, assume 'continuity' for > 0, 'avatar' for 0.
                    const strategy = idx === 0 ? 'avatar' : (seg.startingFrame || 'continuity');
                    
                    const needsPrevious = strategy === 'continuity';
                    const prevHasVideo = needsPrevious ? !!segments[idx-1].videoUrl : true;
                    
                    const canGenerate = prevHasVideo && !seg.isGenerating;
                    
                    // Continuity Check logic: warning displayed if generated using prev URL but now that URL has changed
                    const isStale = needsPrevious && !!seg.videoUrl && seg.generatedUsingPrevUrl !== segments[idx-1].videoUrl;
                    
                    return (
                        <div key={idx} className={`bg-google-surface border rounded-2xl overflow-hidden shadow-card transition-shadow hover:shadow-card-hover ${isStale ? 'border-orange-500/50' : 'border-gray-700'}`}>
                            
                            {isStale && (
                                <div className="bg-orange-900/30 text-orange-200 text-xs px-4 py-2 flex items-center gap-2 border-b border-orange-800/50">
                                    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" /></svg>
                                    <strong>Continuity Warning:</strong> The previous clip was regenerated. This clip may not seamlessly connect anymore. Please regenerate this clip.
                                </div>
                            )}

                            <div className="grid grid-cols-1 lg:grid-cols-12 gap-0">
                                {/* Left: Editor */}
                                <div className="lg:col-span-5 p-6 border-b lg:border-b-0 lg:border-r border-gray-700">
                                    <div className="flex justify-between items-center gap-2 mb-4 flex-wrap">
                                        <div className="flex items-center gap-2 flex-wrap">
                                            <span className="text-gray-500 font-mono font-bold text-sm">SHOT {idx + 1}</span>
                                            {strategy === 'avatar' && idx > 0 && (
                                                <span className="text-[10px] bg-blue-900/30 text-blue-300 px-1.5 py-0.5 rounded border border-blue-800/50" title="Resets visual quality using original avatar">
                                                    KEYFRAME
                                                </span>
                                            )}
                                            {seg.sceneMood && (
                                                <span
                                                    className={`text-[10px] px-1.5 py-0.5 rounded border font-medium ${
                                                        SERIOUS_MOODS.has(seg.sceneMood.toLowerCase())
                                                            ? 'bg-rose-950/50 text-rose-300 border-rose-800/50'
                                                            : 'bg-sky-950/40 text-sky-300 border-sky-800/50'
                                                    }`}
                                                    title={seg.vocalTone ? `Tone: ${seg.vocalTone}` : undefined}
                                                >
                                                    {MOOD_LABEL[seg.sceneMood] || seg.sceneMood}
                                                </span>
                                            )}
                                            {seg.extended && (
                                                <span className="text-[10px] bg-purple-950/50 text-purple-300 px-1.5 py-0.5 rounded border border-purple-800/50" title="Generated with Omni 1.2 native extend continuity">
                                                    EXTEND
                                                </span>
                                            )}
                                            <StudioQcBadge
                                                qc={seg.qc}
                                                expanded={Boolean(expandedQcShots[idx])}
                                                onToggle={seg.qc?.checked ? () => setExpandedQcShots(prev => ({ ...prev, [idx]: !prev[idx] })) : undefined}
                                            />
                                        </div>
                                        <select
                                            value={seg.duration}
                                            disabled={seg.isGenerating}
                                            onChange={(e) => updateSegmentDuration(idx, Number(e.target.value))}
                                            aria-label={`Shot ${idx + 1} duration`}
                                            className="text-xs font-bold text-gray-200 bg-gray-700 border border-gray-600 px-2 py-1 rounded outline-none focus:ring-1 focus:ring-google-blue disabled:opacity-50"
                                        >
                                            {Array.from(new Set([
                                                ...Array.from({ length: Math.max(1, maxClipSeconds - 3 + 1) }, (_, k) => k + 3),
                                                seg.duration,
                                            ])).sort((a, b) => a - b).map((sec) => (
                                                <option key={sec} value={sec}>{sec}s</option>
                                            ))}
                                        </select>
                                    </div>

                                    {seg.qc?.checked && expandedQcShots[idx] && (
                                        <div className="mb-4 rounded-lg bg-gray-900/80 border border-gray-700/80 px-3 py-2.5 text-[11px] space-y-1.5 animate-fade-in">
                                            <div className="flex items-center justify-between text-gray-300">
                                                <span className="font-semibold">
                                                    {seg.qc.pass ? '✓ Passed Automated QC' : '⚠ Suggested Manual Review'}
                                                    {seg.qc.retries > 0 ? ` · ${seg.qc.retries} auto-retry` : ''}
                                                </span>
                                                <span className="text-[10px] text-gray-500">FFmpeg Audio + Gemini 4</span>
                                            </div>
                                            {seg.qc.repairedIssues?.length > 0 && (
                                                <div className="flex items-center gap-1 flex-wrap">
                                                    <span className="text-[10px] text-emerald-400/80">Auto-fixed:</span>
                                                    {seg.qc.repairedIssues.map((code) => (
                                                        <span key={code} className="px-1.5 py-0.5 rounded bg-emerald-950/70 border border-emerald-800/50 text-[10px] text-emerald-300">
                                                            {QC_ISSUE_LABEL[code] || code}
                                                        </span>
                                                    ))}
                                                </div>
                                            )}
                                            {!seg.qc.pass && seg.qc.issues?.length > 0 && (
                                                <div className="flex items-center gap-1 flex-wrap">
                                                    {seg.qc.issues.map((code) => (
                                                        <span key={code} className="px-1.5 py-0.5 rounded bg-amber-950/70 border border-amber-700/60 text-[10px] text-amber-300">
                                                            {QC_ISSUE_LABEL[code] || code}
                                                        </span>
                                                    ))}
                                                </div>
                                            )}
                                            {seg.qc.summary && (
                                                <p className="text-gray-400 leading-relaxed">{seg.qc.summary}</p>
                                            )}
                                            {seg.qc.audio && (
                                                <p className="text-[10px] text-gray-500">
                                                    Audio: {seg.qc.audio.duration.toFixed(1)}s
                                                    {seg.qc.audio.maxMidPauseSecs != null ? ` · max pause ${seg.qc.audio.maxMidPauseSecs.toFixed(1)}s` : ''}
                                                    {seg.qc.audio.trailingSilenceSecs != null ? ` · tail silence ${seg.qc.audio.trailingSilenceSecs.toFixed(2)}s` : ''}
                                                </p>
                                            )}
                                        </div>
                                    )}
                                    
                                    <div className="space-y-4">
                                        <div>
                                            <label className="text-xs font-bold text-gray-500 block mb-1 uppercase tracking-wide">Dialogue</label>
                                            <textarea 
                                                value={seg.dialogue}
                                                onChange={(e) => updateSegmentField(idx, 'dialogue', e.target.value)}
                                                className="w-full bg-[#2D2D2D] border border-gray-600 rounded-lg p-3 text-sm text-gray-200 outline-none resize-none h-24 focus:ring-2 focus:ring-google-blue focus:border-transparent transition-all"
                                            />
                                        </div>
                                        <div>
                                            <label className="text-xs font-bold text-gray-500 block mb-1 uppercase tracking-wide">Visual Prompt</label>
                                            <textarea 
                                                value={seg.prompt}
                                                onChange={(e) => updateSegmentField(idx, 'prompt', e.target.value)}
                                                className="w-full bg-[#2D2D2D] border border-gray-600 rounded-lg p-3 text-xs text-gray-400 outline-none resize-none h-24 focus:ring-2 focus:ring-google-blue focus:border-transparent transition-all"
                                            />
                                        </div>
                                    </div>
                                </div>

                                {/* Center: Action Area */}
                                <div className="lg:col-span-2 bg-[#2D2D2D] flex flex-col items-center justify-center p-4 border-b lg:border-b-0 lg:border-r border-gray-700 gap-4">
                                    
                                    {/* Strategy Selector (Only for Index > 0) */}
                                    {idx > 0 && (
                                        <div className="w-full mb-2">
                                            <label className="text-[10px] uppercase font-bold text-gray-500 mb-2 block text-center tracking-wider">Start Frame</label>
                                            <div className="flex bg-black/30 p-1 rounded-lg border border-gray-700">
                                                <button 
                                                    onClick={() => updateSegmentStrategy(idx, 'continuity')}
                                                    className={`flex-1 text-[10px] py-1.5 rounded-md transition-colors font-medium ${strategy === 'continuity' ? 'bg-gray-700 text-white shadow-sm' : 'text-gray-500 hover:text-gray-300'}`}
                                                    title="Use previous clip's last frame"
                                                >
                                                    Prev Clip
                                                </button>
                                                <button 
                                                    onClick={() => updateSegmentStrategy(idx, 'avatar')}
                                                    className={`flex-1 text-[10px] py-1.5 rounded-md transition-colors font-medium ${strategy === 'avatar' ? 'bg-gray-700 text-white shadow-sm' : 'text-gray-500 hover:text-gray-300'}`}
                                                    title="Use original avatar image"
                                                >
                                                    Avatar
                                                </button>
                                            </div>
                                            {strategy === 'continuity' && (
                                                <p className="text-[9px] text-gray-500 mt-2 text-center leading-tight opacity-80">
                                                    {seamlessExtend && seg.duration <= 10
                                                        ? 'Omni 1.2 native extend: seamless pose & voice.'
                                                        : 'Seeds from previous clip last frame.'}
                                                </p>
                                            )}
                                        </div>
                                    )}

                                    {seg.isGenerating ? (
                                        <>
                                            <div className="w-10 h-10 border-4 border-google-blue border-t-transparent rounded-full animate-spin mb-2"></div>
                                            <span className="text-[11px] text-google-blue font-bold text-center px-2">
                                                {generatingStatus[idx] || 'Generating...'}
                                            </span>
                                            {genMode === 'options' && (
                                                <span className="text-[9px] text-gray-500">Producing 2 Options</span>
                                            )}
                                        </>
                                    ) : (!seg.videoUrl && !seg.videoOptions) ? (
                                        <>
                                            <div className="w-12 h-12 rounded-full bg-google-surface border border-gray-600 shadow-sm flex items-center justify-center">
                                                <span className="text-xl text-gray-400">⬇️</span>
                                            </div>
                                            <NeonButton
                                                onClick={() => handleGenerateSegment(idx)}
                                                disabled={!canGenerate}
                                                isLoading={seg.isGenerating}
                                                className="w-full text-xs shadow-sm"
                                                variant="secondary"
                                            >
                                                Generate Clip
                                            </NeonButton>
                                            {!canGenerate && (
                                                <p className="text-[10px] text-gray-500 text-center px-2">
                                                    {needsPrevious && idx > 0 && segments[idx-1].videoOptions && !segments[idx-1].videoUrl
                                                        ? 'Select previous clip option'
                                                        : 'Waiting for Previous Clip'}
                                                </p>
                                            )}
                                        </>
                                    ) : (!seg.videoUrl && seg.videoOptions) ? (
                                        <>
                                            <div className="w-12 h-12 rounded-full bg-yellow-900/20 border border-yellow-700/50 flex items-center justify-center animate-pulse">
                                                <span className="text-xl text-yellow-500">👉</span>
                                            </div>
                                            <span className="text-[11px] text-yellow-500 font-bold text-center px-2">
                                                Choose Option
                                            </span>
                                            <button
                                                onClick={() => handleGenerateSegment(idx)}
                                                className="text-[10px] text-gray-500 hover:text-google-blue underline mt-1"
                                            >
                                                Regenerate Options
                                            </button>
                                        </>
                                    ) : (
                                        <>
                                             <div className="w-12 h-12 rounded-full bg-green-900/30 border border-green-700 flex items-center justify-center">
                                                <span className="text-xl text-green-400">✅</span>
                                             </div>
                                             <button
                                                 onClick={() => handleGenerateSegment(idx)}
                                                 className="text-xs text-gray-400 hover:text-google-blue underline"
                                                 disabled={seg.isGenerating}
                                             >
                                                 Regenerate
                                             </button>
                                        </>
                                    )}
                                </div>

                                {/* Right: Preview */}
                                <div className="lg:col-span-5 bg-black relative flex items-center justify-center min-h-[250px]">
                                    {seg.videoOptions && seg.videoOptions.length === 2 ? (
                                        <div className="w-full h-full p-2 grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-[350px] overflow-y-auto">
                                            {[0, 1].map(oIdx => {
                                                const optUrl = seg.videoOptions![oIdx];
                                                const isSelected = seg.selectedOptionIndex === oIdx;
                                                return (
                                                    <div
                                                        key={oIdx}
                                                        onClick={() => selectSegmentOption(idx, oIdx)}
                                                        className={`cursor-pointer group relative rounded-lg overflow-hidden border-2 transition-all bg-[#151515] flex flex-col justify-between ${
                                                            isSelected
                                                            ? 'border-google-green ring-2 ring-google-green/30'
                                                            : 'border-gray-800 hover:border-gray-600'
                                                        }`}
                                                    >
                                                        <video
                                                            src={optUrl}
                                                            controls
                                                            className="w-full object-contain aspect-video"
                                                        />
                                                        <div className={`p-1.5 text-[10px] font-bold text-center transition-colors uppercase flex items-center justify-center gap-1.5 ${
                                                            isSelected ? 'bg-google-green text-gray-900' : 'bg-black/40 text-gray-400 group-hover:text-white'
                                                        }`}>
                                                            <span>{isSelected ? '✓ Chosen Option ' + (oIdx + 1) : 'Use Option ' + (oIdx + 1)}</span>
                                                            {seg.videoOptionQcs?.[oIdx]?.checked && (
                                                                <span className={
                                                                    isSelected
                                                                        ? (seg.videoOptionQcs[oIdx]!.pass ? 'text-gray-900' : 'text-amber-950')
                                                                        : (seg.videoOptionQcs[oIdx]!.pass ? 'text-emerald-400' : 'text-amber-300')
                                                                }>
                                                                    {seg.videoOptionQcs[oIdx]!.pass ? '· QC ✓' : '· ⚠'}
                                                                </span>
                                                            )}
                                                        </div>
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    ) : seg.videoUrl ? (
                                        <video
                                            src={seg.videoUrl}
                                            controls
                                            className="w-full h-full object-contain max-h-[300px]"
                                        />
                                    ) : (
                                        <div className="text-gray-600 flex flex-col items-center">
                                            <svg className="w-12 h-12 mb-2 opacity-20" fill="currentColor" viewBox="0 0 24 24"><path d="M21 3H3c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h18c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm0 16H3V5h18v14zm-10-7h9v6h-9z"/></svg>
                                            <span className="text-sm">No Video Generated</span>
                                        </div>
                                    )}
                                    {seg.isGenerating && (
                                        <div className="absolute inset-0 bg-black/80 flex flex-col items-center justify-center z-10 px-4 text-center">
                                            <div className="w-10 h-10 border-4 border-google-blue border-t-transparent rounded-full animate-spin mb-3"></div>
                                            <span className="text-google-blue text-sm font-bold">{generatingStatus[idx] || 'Producing...'}</span>
                                        </div>
                                    )}
                                </div>
                            </div>
                        </div>
                    );
                })}
            </div>
      </div>

      {/* Final Player Modal */}
      {showFinalPlayer && (
          <div className="fixed inset-0 z-50 bg-black/90 flex flex-col items-center justify-center p-4 backdrop-blur-sm">
              <div className="w-full max-w-5xl aspect-video bg-black rounded-xl overflow-hidden shadow-2xl relative border border-gray-700">
                  <video 
                     key={currentPlayIndex} // Force remount on index change to ensure clean play
                     src={finalBlobs[currentPlayIndex]}
                     autoPlay
                     controls
                     className="w-full h-full"
                     onEnded={() => {
                         if (currentPlayIndex < finalBlobs.length - 1) {
                             setCurrentPlayIndex(prev => prev + 1);
                         }
                     }}
                  />
                  <div className="absolute top-4 left-4 bg-black/50 text-white px-3 py-1 rounded text-xs font-mono backdrop-blur-md">
                      CLIP {currentPlayIndex + 1} / {finalBlobs.length}
                  </div>
              </div>

              {/* Controls */}
              <div className="mt-6 flex flex-col w-full max-w-5xl">
                
                {/* Audio Mix Controls */}
                {layoutType !== 'streamer-only' && (
                    <div className="w-full bg-google-surface p-6 rounded-xl border border-gray-700 mb-6 shadow-float">
                        <h3 className="text-sm font-bold text-white mb-4 flex items-center gap-2">
                            <span>🎚️</span> Export Audio Mix
                        </h3>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
                            <div>
                                <div className="flex justify-between text-xs mb-2 font-medium">
                                    <span className="text-google-blue flex items-center gap-2">
                                        <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z" /></svg>
                                        Streamer Voice
                                    </span>
                                    <span className="text-white font-bold">{Math.round(audioVolumes.streamer * 100)}%</span>
                                </div>
                                <input 
                                    type="range" 
                                    min="0" max="2" step="0.1"
                                    value={audioVolumes.streamer}
                                    onChange={(e) => setAudioVolumes(prev => ({...prev, streamer: parseFloat(e.target.value)}))}
                                    className="w-full h-1.5 bg-gray-600 rounded-lg appearance-none cursor-pointer accent-google-blue"
                                />
                            </div>
                            <div>
                                <div className="flex justify-between text-xs mb-2 font-medium">
                                    <span className="text-gray-400 flex items-center gap-2">
                                        <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15.536 8.464a5 5 0 010 7.072m2.828-9.9a9 9 0 010 12.728M5.586 15H4a1 1 0 01-1-1v-4a1 1 0 011-1h1.586l4.707-4.707C10.923 3.663 12 4.109 12 5v14c0 .891-1.077 1.337-1.707.707L5.586 15z" /></svg>
                                        Gameplay Audio
                                    </span>
                                    <span className="text-white font-bold">{Math.round(audioVolumes.gameplay * 100)}%</span>
                                </div>
                                <input 
                                    type="range" 
                                    min="0" max="1" step="0.05"
                                    value={audioVolumes.gameplay}
                                    onChange={(e) => setAudioVolumes(prev => ({...prev, gameplay: parseFloat(e.target.value)}))}
                                    className="w-full h-1.5 bg-gray-600 rounded-lg appearance-none cursor-pointer accent-gray-500"
                                />
                            </div>
                        </div>
                    </div>
                )}

                {/* Subtitle toggle */}
                <div className="mb-4 flex flex-col items-center gap-1">
                    <label className="flex items-center gap-2 text-sm text-gray-200 cursor-pointer select-none">
                        <input
                            type="checkbox"
                            checked={burnSubtitles}
                            onChange={(e) => setBurnSubtitles(e.target.checked)}
                            disabled={isProcessingExport}
                            className="w-4 h-4 accent-google-blue cursor-pointer disabled:cursor-not-allowed"
                        />
                        <span>Add subtitles (from script)</span>
                    </label>
                    <p className="text-xs text-gray-500">
                        Burns subtitles built from the script dialogue onto the final video —
                        adaptive-size gaming-variety style, landing on the full frame, not the PiP window.
                    </p>
                </div>

                {/* Buttons */}
                <div className="flex flex-wrap gap-3 justify-center items-center">
                    <button 
                        onClick={() => {
                            setCurrentPlayIndex(0);
                        }}
                        className="px-6 py-2.5 bg-white text-gray-900 rounded-full font-bold hover:bg-gray-200 transition-colors"
                    >
                        Replay All
                    </button>
                    <div className="w-px h-8 bg-gray-600 mx-1 hidden sm:block"></div>

                    {/* Preview renders the real export (stitched / composited /
                        subtitled) and shows it inline instead of downloading. */}
                    <NeonButton
                        onClick={() => handleDownloadFullGameplay('preview')}
                        disabled={layoutType !== 'streamer-only' && !gameplayFile}
                        isLoading={isProcessingExport && deliverMode === 'preview'}
                        variant="secondary"
                        className="text-xs px-4 border-google-blue/60 text-google-blue hover:bg-google-blue/10"
                    >
                        {layoutType === 'streamer-only' ? '▶ Preview Streamer Video' : '▶ Preview Final Mix'}
                    </NeonButton>

                    {layoutType !== 'streamer-only' && (
                        <NeonButton
                            onClick={() => handleDownloadStreamerOnly('preview')}
                            isLoading={isProcessingExport && deliverMode === 'preview'}
                            variant="secondary"
                            className="text-xs px-4 border-gray-600 text-gray-300 hover:bg-gray-700"
                        >
                            ▶ Preview Streamer Only
                        </NeonButton>
                    )}

                    <div className="w-px h-8 bg-gray-600 mx-1 hidden sm:block"></div>

                    {layoutType !== 'streamer-only' && (
                        <NeonButton 
                            onClick={() => handleDownloadStreamerOnly('download')}
                            isLoading={isProcessingExport && deliverMode === 'download'}
                            variant="secondary"
                            className="text-xs px-4 border-gray-600 text-gray-300 hover:bg-gray-700"
                        >
                            Download Streamer Only
                        </NeonButton>
                    )}
                    
                    <NeonButton 
                        onClick={() => handleDownloadFullGameplay('download')}
                        disabled={layoutType !== 'streamer-only' && !gameplayFile} 
                        isLoading={isProcessingExport && deliverMode === 'download'}
                        className="text-xs px-4"
                    >
                        {layoutType === 'streamer-only' ? 'Download Streamer Video' : 'Download Final Mix'}
                    </NeonButton>
                    
                    <button 
                        onClick={() => setShowFinalPlayer(false)}
                        className="ml-4 px-6 py-2 text-gray-400 hover:text-white transition-colors"
                    >
                        Close
                    </button>
                </div>
              </div>
              
              {error && !isProcessingExport && (
                  <div className="mt-5 w-full max-w-3xl p-4 bg-red-900/40 border border-red-700/60 text-red-200 rounded-xl text-sm">
                      {error}
                  </div>
              )}

              {isProcessingExport && (
                  <div className="mt-6 flex flex-col items-center gap-3">
                      <div className="text-white font-medium bg-black/50 px-6 py-2 rounded-full backdrop-blur-md border border-white/20 animate-pulse">
                          {exportProgress || "Processing video..."}
                      </div>
                      {isBrowserFallbackExport ? (
                          <p className="text-xs text-google-yellow font-bold animate-bounce">
                              ⚠️ IMPORTANT: Keep this tab active and visible until
                              {deliverMode === 'preview' ? ' the preview appears' : ' the download starts'} to prevent glitches.
                          </p>
                      ) : (
                          <p className="text-xs text-gray-400">
                              Server-side FFmpeg rendering — same pipeline as Autopilot (safe to switch tabs).
                          </p>
                      )}
                  </div>
              )}

              {exportPreview && !isProcessingExport && (
                  <div
                      ref={previewPanelRef}
                      className="mt-8 w-full max-w-3xl bg-[#1c1c1c] border border-gray-700 rounded-xl p-5"
                  >
                      <div className="flex items-center justify-between gap-4 mb-3">
                          <h4 className="text-sm font-bold text-white">
                              {exportPreview.downloaded ? '✅ Final export ready' : '▶ Final render preview'}
                              <span className="ml-2 text-xs font-normal text-gray-400">
                                  {exportPreview.kind === 'composite' ? 'Full Mix' : 'Streamer Only'}
                                  {exportPreview.subtitles ? ' · subtitled' : ''}
                              </span>
                          </h4>
                          <button
                              onClick={() => setExportPreview(null)}
                              className="text-gray-500 hover:text-white text-xs"
                              aria-label="Dismiss export preview"
                          >
                              Dismiss
                          </button>
                      </div>

                      <video
                          key={exportPreview.url}
                          src={exportPreview.url}
                          controls
                          autoPlay={!exportPreview.downloaded}
                          playsInline
                          aria-label={`Preview of ${exportPreview.fileName}`}
                          className="w-full max-h-[50vh] rounded-lg bg-black"
                      />

                      <div className="mt-3 flex flex-wrap items-center gap-3">
                          <NeonButton
                              onClick={() => triggerDownload(exportPreview.url, exportPreview.fileName)}
                              variant={exportPreview.downloaded ? 'secondary' : 'primary'}
                              className={exportPreview.downloaded
                                  ? 'text-xs px-4 border-gray-600 text-gray-300 hover:bg-gray-700'
                                  : 'text-xs px-4'}
                          >
                              {exportPreview.downloaded ? 'Download again' : '⬇ Download this file'}
                          </NeonButton>
                          <span className="text-xs text-gray-500 break-all">{exportPreview.fileName}</span>
                      </div>

                      {exportPreview.gcsUri ? (
                          <p className="mt-3 text-xs text-google-green break-all">
                              ☁️ Saved to cloud storage: <code className="text-gray-400">{exportPreview.gcsUri}</code>
                          </p>
                      ) : (
                          <p className="mt-3 text-xs text-google-yellow">
                              ⚠️ {exportPreview.saveError || 'Not saved to cloud storage.'}
                          </p>
                      )}
                  </div>
              )}
          </div>
      )}
    </div>
  );
};

export default Studio;
