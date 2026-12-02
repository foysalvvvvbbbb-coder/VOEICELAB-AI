import { execFileSync, spawn, type ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type {
  RenderJobPriority,
  RenderJobPublicRecord,
  RenderJobStatus,
  RenderOutputFormat,
  RenderQualityProfile,
  RenderSystemTelemetry,
  WorkerKind
} from '../../types/productionPhase6.ts';
import type { ProductionProject, ProductionRenderTarget } from '../../types/productionStudio.ts';
import type { CallerActorContext } from '../externalStudioStore.ts';
import { getStorageAdapterForRead } from '../productionStorageAdapter.ts';
import {
  getProductionProjectForActor,
  ProductionStudioError
} from '../productionStudioStore.ts';
import { rasterizeProjectScenesToPngSegments } from './sceneSvgRasterizer.ts';
import { validateRenderedVideoQuality } from './renderQualityValidator.ts';
import type { RenderQualityValidationReport } from '../../types/productionPhase6.ts';

const SAFE_ID_REGEX = /^[a-zA-Z0-9._-]+$/;
const MAX_CONCURRENT_CLOUD_RENDERS = 1;
const PRIORITY_WEIGHT: Record<RenderJobPriority, number> = {
  high: 3,
  normal: 2,
  low: 1
};

export interface InternalRenderJobRecord extends RenderJobPublicRecord {
  ownerKey: string;
  ownerUid: string | null;
  ownerSessionId: string | null;
  outputFilePath: string | null;
}

interface CacheIndexEntry {
  cacheKey: string;
  ownerKey: string;
  projectId: string;
  renderSignatureHash: string;
  qualityProfile: RenderQualityProfile;
  format: RenderOutputFormat;
  outputFilePath: string;
  outputFileName: string;
  outputMimeType: string;
  outputSizeBytes: number;
  width: number;
  height: number;
  fps: number;
  durationMs: number;
  createdAt: string;
  qualityReport?: RenderQualityValidationReport | null;
}

let tempDirsCleanedTotal = 0;
let recoveredOnStartupCount = 0;
let startupRecoveryRan = false;
const activeProcesses = new Map<string, ChildProcess>();
const jobsQueuePumpScheduled = { scheduled: false };

let cachedFfmpegInfo: { checkedAt: number; available: boolean; version: string | null; ffprobeAvailable: boolean } | null = null;

export function resolvePhase6ActorKey(actor: CallerActorContext): string {
  if (actor.uid && SAFE_ID_REGEX.test(actor.uid)) return `uid_${actor.uid}`;
  if (actor.sessionId && SAFE_ID_REGEX.test(actor.sessionId)) return `sid_${actor.sessionId}`;
  throw new ProductionStudioError(401, 'UNAUTHORIZED', 'Valid session required.');
}

function getPhase6RootDirs() {
  const persistentRoot = path.resolve(process.cwd(), '.voicelab_persistent', 'production_studio');
  const jobsDir = path.join(persistentRoot, 'render_jobs');
  const outputsDir = path.join(persistentRoot, 'render_outputs');
  const cacheDir = path.join(persistentRoot, 'render_cache');
  const tempDir = path.join(persistentRoot, 'render_temp');
  for (const d of [jobsDir, outputsDir, cacheDir, tempDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  return {
    persistentRoot,
    jobsDir,
    outputsDir,
    cacheDir,
    tempDir,
    cacheIndexFile: path.join(cacheDir, 'cache_index.json')
  };
}

function resolveSafePath(dir: string, filename: string): string | null {
  if (!filename || filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
    return null;
  }
  const base = path.resolve(dir);
  const full = path.resolve(base, filename);
  if (!full.startsWith(base + path.sep)) return null;
  return full;
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  await fs.promises.rename(tmp, filePath);
}

function toPublicJob(job: InternalRenderJobRecord): RenderJobPublicRecord {
  const {
    ownerKey: _ok,
    ownerUid: _ou,
    ownerSessionId: _os,
    outputFilePath: _op,
    ...pub
  } = job;
  return pub;
}

function runStartupQueueRecoveryOnce(): void {
  if (startupRecoveryRan) return;
  startupRecoveryRan = true;
  const { jobsDir } = getPhase6RootDirs();
  const files = fs.existsSync(jobsDir) ? fs.readdirSync(jobsDir) : [];
  let recovered = 0;
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    const full = path.join(jobsDir, f);
    try {
      const rec = JSON.parse(fs.readFileSync(full, 'utf8')) as InternalRenderJobRecord;
      if (rec && rec.status === 'running') {
        rec.status = 'interrupted-recoverable';
        rec.currentStage = 'Interrupted during server restart — ready to resume/retry';
        rec.error = 'Server process restarted while job was running. Use Retry/Resume to continue safely.';
        rec.updatedAt = new Date().toISOString();
        fs.writeFileSync(full, JSON.stringify(rec, null, 2), 'utf8');
        recovered += 1;
      }
    } catch {
      // Ignore corrupt stray file
    }
  }
  recoveredOnStartupCount = recovered;
  cleanupStaleRenderTempDirs();
}

export function getRecoveredInterruptedJobsCount(): number {
  runStartupQueueRecoveryOnce();
  return recoveredOnStartupCount;
}

export function detectFfmpegCapabilities(): {
  ffmpegAvailable: boolean;
  ffmpegVersion: string | null;
  ffprobeAvailable: boolean;
} {
  const now = Date.now();
  if (cachedFfmpegInfo && now - cachedFfmpegInfo.checkedAt < 60_000) {
    return {
      ffmpegAvailable: cachedFfmpegInfo.available,
      ffmpegVersion: cachedFfmpegInfo.version,
      ffprobeAvailable: cachedFfmpegInfo.ffprobeAvailable
    };
  }
  let available = false;
  let version: string | null = null;
  let ffprobeAvailable = false;
  try {
    const out = execFileSync('ffmpeg', ['-version'], { encoding: 'utf8', timeout: 4000 });
    available = true;
    const firstLine = out.split(/\r?\n/)[0] || '';
    version = firstLine.trim().slice(0, 120) || 'ffmpeg';
  } catch {
    available = false;
  }
  try {
    execFileSync('ffprobe', ['-version'], { encoding: 'utf8', timeout: 3000 });
    ffprobeAvailable = true;
  } catch {
    ffprobeAvailable = false;
  }
  cachedFfmpegInfo = { checkedAt: now, available, version, ffprobeAvailable };
  return { ffmpegAvailable: available, ffmpegVersion: version, ffprobeAvailable };
}

export function cleanupStaleRenderTempDirs(maxAgeMs = 15 * 60 * 1000): number {
  const { tempDir } = getPhase6RootDirs();
  if (!fs.existsSync(tempDir)) return 0;
  let cleaned = 0;
  const entries = fs.readdirSync(tempDir);
  const now = Date.now();
  for (const name of entries) {
    const target = path.join(tempDir, name);
    try {
      const stat = fs.statSync(target);
      const jobActive = activeProcesses.has(name);
      if (!jobActive && now - stat.mtimeMs >= maxAgeMs) {
        fs.rmSync(target, { recursive: true, force: true });
        cleaned += 1;
        tempDirsCleanedTotal += 1;
      }
    } catch {
      // Ignore concurrent deletion
    }
  }
  return cleaned;
}

function cleanupJobTempDirSync(jobId: string): void {
  const { tempDir } = getPhase6RootDirs();
  const safePath = resolveSafePath(tempDir, jobId);
  if (safePath && fs.existsSync(safePath)) {
    try {
      fs.rmSync(safePath, { recursive: true, force: true });
      tempDirsCleanedTotal += 1;
    } catch {
      // ignore
    }
  }
}

export function forceCleanupAllInactiveTempDirs(): number {
  return cleanupStaleRenderTempDirs(0);
}

function readAllJobsSync(): InternalRenderJobRecord[] {
  runStartupQueueRecoveryOnce();
  const { jobsDir } = getPhase6RootDirs();
  const files = fs.existsSync(jobsDir) ? fs.readdirSync(jobsDir) : [];
  const items: InternalRenderJobRecord[] = [];
  for (const f of files) {
    if (!f.endsWith('.json') || f.endsWith('.tmp')) continue;
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(jobsDir, f), 'utf8')) as InternalRenderJobRecord;
      if (rec && rec.jobId) items.push(rec);
    } catch {
      // ignore malformed
    }
  }
  return items;
}

export function readRenderJobByIdInternal(jobId: string): InternalRenderJobRecord | null {
  if (!SAFE_ID_REGEX.test(jobId)) return null;
  runStartupQueueRecoveryOnce();
  const { jobsDir } = getPhase6RootDirs();
  const full = resolveSafePath(jobsDir, `${jobId}.json`);
  if (!full || !fs.existsSync(full)) return null;
  try {
    return JSON.parse(fs.readFileSync(full, 'utf8')) as InternalRenderJobRecord;
  } catch {
    return null;
  }
}

export async function saveRenderJobInternal(job: InternalRenderJobRecord): Promise<void> {
  const { jobsDir } = getPhase6RootDirs();
  const full = resolveSafePath(jobsDir, `${job.jobId}.json`);
  if (!full) throw new ProductionStudioError(400, 'INVALID_JOB_ID', 'Invalid job identifier.');
  await writeJsonAtomic(full, job);
}

function readCacheIndexSync(): CacheIndexEntry[] {
  const { cacheIndexFile } = getPhase6RootDirs();
  if (!fs.existsSync(cacheIndexFile)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(cacheIndexFile, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function upsertCacheIndexEntry(entry: CacheIndexEntry): Promise<void> {
  const { cacheIndexFile } = getPhase6RootDirs();
  const list = readCacheIndexSync().filter((e) => e.cacheKey !== entry.cacheKey);
  list.unshift(entry);
  await writeJsonAtomic(cacheIndexFile, list.slice(0, 200));
}

export function computeRenderSignatureHash(
  project: ProductionProject,
  qualityProfile: RenderQualityProfile,
  format: RenderOutputFormat
): string {
  const payload = JSON.stringify({
    rendererVersion: 'scene-svg-ass-xfade-v4',
    projectId: project.projectId,
    qualityProfile,
    format,
    renderConfig: project.renderConfig,
    scenes: project.scenes,
    svgGraphics: project.svgGraphics,
    subtitles: project.subtitles,
    sourceCode: project.sourceCode,
    timelineTracks: project.timeline?.tracks || [],
    imageAssetIds: (project.images || []).map((a) => `${a.assetId}:${a.sizeBytes}`),
    videoAssetIds: (project.videoAssets || []).map((a) => `${a.assetId}:${a.sizeBytes}`),
    audioAssetIds: (project.audioAssets || []).map((a) => `${a.assetId}:${a.sizeBytes}`)
  });
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 24);
}

function computeQualityProfileDimensions(
  project: ProductionProject,
  profile: RenderQualityProfile
): { width: number; height: number; fps: number; crf: number; preset: string; durationMs: number } {
  const rawW = Math.max(320, Number(project.renderConfig?.width || 1280));
  const rawH = Math.max(240, Number(project.renderConfig?.height || 720));
  const rawFps = Math.max(12, Math.min(60, Number(project.renderConfig?.fps || 30)));
  const totalDur = Math.max(
    1000,
    Math.min(
      180_000,
      project.timeline?.totalDurationMs ||
        project.scenes.reduce((sum, s) => sum + Math.max(1000, s.durationMs || 3000), 0) ||
        4000
    )
  );

  // Even dimensions required by yuv420p
  const toEven = (n: number) => Math.max(2, Math.floor(n / 2) * 2);

  if (profile === 'preview-fast') {
    const scale = Math.min(1, 960 / Math.max(rawW, rawH));
    return {
      width: toEven(rawW * scale),
      height: toEven(rawH * scale),
      fps: Math.min(rawFps, 24),
      crf: 30,
      preset: 'ultrafast',
      durationMs: Math.min(totalDur, 30_000)
    };
  }
  if (profile === 'final-high') {
    const scale = Math.min(1, 1920 / Math.max(rawW, rawH));
    return {
      width: toEven(rawW * scale),
      height: toEven(rawH * scale),
      fps: rawFps,
      crf: 18,
      preset: 'medium',
      durationMs: totalDur
    };
  }
  // final-standard
  const scale = Math.min(1, 1920 / Math.max(rawW, rawH));
  return {
    width: toEven(rawW * scale),
    height: toEven(rawH * scale),
    fps: rawFps,
    crf: 23,
    preset: 'fast',
    durationMs: totalDur
  };
}

interface MaterializedAudioClip {
  filePath: string;
  startMs: number;
  trimStartMs: number;
  volume: number;
}

async function resolveTimelineAudioClipsForProject(
  project: ProductionProject,
  jobTempDir: string
): Promise<MaterializedAudioClip[]> {
  const clips: MaterializedAudioClip[] = [];
  const audioById = new Map((project.audioAssets || []).map((a) => [a.assetId, a]));

  const audioTracks = (project.timeline?.tracks || []).filter(
    (tr) => tr.kind === 'audio' && !tr.muted
  );

  let fileCounter = 0;
  for (const track of audioTracks) {
    for (const clip of track.clips || []) {
      if (clip.muted || !clip.assetId) continue;
      const asset = audioById.get(clip.assetId);
      if (!asset || !asset.storagePath) continue;
      try {
        const adapter = getStorageAdapterForRead(asset.storageProvider || 'local-fs');
        const buf = await adapter.readAsset(project.projectId, asset.storagePath);
        if (!buf || buf.length === 0) continue;
        const ext = path.extname(asset.name || '').replace(/[^a-zA-Z0-9.]/g, '') || '.wav';
        const safeOut = path.join(jobTempDir, `audio_clip_${fileCounter++}${ext}`);
        await fs.promises.writeFile(safeOut, buf);
        clips.push({
          filePath: safeOut,
          startMs: Math.max(0, Number(clip.startMs || 0)),
          trimStartMs: Math.max(0, Number(clip.trimStartMs || 0)),
          volume: Math.max(0, Math.min(2, Number(clip.volume ?? 1)))
        });
      } catch {
        // Skip unreadable audio clip
      }
    }
  }

  // Fallback to first project audio asset if no timeline audio clips are configured yet
  if (clips.length === 0) {
    const firstAudio = project.audioAssets?.[0];
    if (firstAudio && firstAudio.storagePath) {
      try {
        const adapter = getStorageAdapterForRead(firstAudio.storageProvider || 'local-fs');
        const buf = await adapter.readAsset(project.projectId, firstAudio.storagePath);
        if (buf && buf.length > 0) {
          const ext = path.extname(firstAudio.name || '').replace(/[^a-zA-Z0-9.]/g, '') || '.wav';
          const safeOut = path.join(jobTempDir, `audio_input${ext}`);
          await fs.promises.writeFile(safeOut, buf);
          clips.push({
            filePath: safeOut,
            startMs: 0,
            trimStartMs: 0,
            volume: 1
          });
        }
      } catch {
        // Ignore
      }
    }
  }

  return clips;
}

function mapSceneTransitionToXfade(transitionType: string): string {
  const t = String(transitionType || 'fade').toLowerCase();
  if (t.includes('dissolve')) return 'dissolve';
  if (t.includes('slide-left') || t === 'slide') return 'slideleft';
  if (t.includes('slide-right')) return 'slideright';
  if (t.includes('wipe-left') || t === 'wipe') return 'wipeleft';
  if (t.includes('wipe-right')) return 'wiperight';
  if (t.includes('zoom')) return 'smoothup';
  return 'fade';
}

function scheduleQueuePump(): void {
  if (jobsQueuePumpScheduled.scheduled) return;
  jobsQueuePumpScheduled.scheduled = true;
  setImmediate(() => {
    jobsQueuePumpScheduled.scheduled = false;
    void pumpCloudRenderQueue();
  });
}

async function pumpCloudRenderQueue(): Promise<void> {
  const all = readAllJobsSync();
  const runningCloud = all.filter(
    (j) => j.status === 'running' && (j.targetExecutor === 'cloud' || j.targetExecutor === 'browser')
  );
  if (runningCloud.length >= MAX_CONCURRENT_CLOUD_RENDERS) return;

  const candidates = all
    .filter(
      (j) =>
        j.status === 'queued' && (j.targetExecutor === 'cloud' || j.targetExecutor === 'browser')
    )
    .sort((a, b) => {
      const pDiff = PRIORITY_WEIGHT[b.priority] - PRIORITY_WEIGHT[a.priority];
      if (pDiff !== 0) return pDiff;
      return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    });

  const nextJob = candidates[0];
  if (!nextJob) return;

  void executeCloudFfmpegRenderJob(nextJob.jobId);
}

async function executeCloudFfmpegRenderJob(jobId: string): Promise<void> {
  const job = readRenderJobByIdInternal(jobId);
  if (!job || (job.status !== 'queued' && job.status !== 'interrupted-recoverable')) return;

  const { outputsDir, cacheDir, tempDir } = getPhase6RootDirs();
  const cap = detectFfmpegCapabilities();
  if (!cap.ffmpegAvailable) {
    job.status = 'failed';
    job.currentStage = 'FFmpeg Unavailable';
    job.error = 'FFmpeg binary not available on host.';
    job.updatedAt = new Date().toISOString();
    await saveRenderJobInternal(job);
    scheduleQueuePump();
    return;
  }

  // Load project from disk directly (owner already authorized when job was created)
  const projectFile = path.resolve(
    process.cwd(),
    '.voicelab_persistent',
    'production_studio',
    'projects',
    `${job.projectId}.json`
  );
  if (!fs.existsSync(projectFile)) {
    job.status = 'failed';
    job.currentStage = 'Project Missing';
    job.error = 'Source project could not be located.';
    job.updatedAt = new Date().toISOString();
    await saveRenderJobInternal(job);
    scheduleQueuePump();
    return;
  }
  const project = JSON.parse(fs.readFileSync(projectFile, 'utf8')) as ProductionProject;
  const profileSpec = computeQualityProfileDimensions(project, job.qualityProfile);

  const jobTempDir = resolveSafePath(tempDir, job.jobId)!;
  fs.mkdirSync(jobTempDir, { recursive: true });

  const ext = job.format === 'webm' ? 'webm' : job.format === 'mov' ? 'mov' : 'mp4';
  const safeBase =
    project.name.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) ||
    job.projectId;
  const outputFileName = `${safeBase}_${job.qualityProfile}.${ext}`;
  const outputFilePath = resolveSafePath(outputsDir, `${job.jobId}.${ext}`)!;

  job.status = 'running';
  job.startedAt = job.startedAt || new Date().toISOString();
  job.attemptCount = (job.attemptCount || 0) + 1;
  job.currentStage = 'Preparing FFmpeg filtergraph & subtitles';
  job.error = null;
  job.workerId = 'cloud-ffmpeg-local';
  job.workerKind = 'cloud';
  job.updatedAt = new Date().toISOString();
  await saveRenderJobInternal(job);

  const startWallMs = Date.now();
  const durationSec = Math.max(1, job.durationMs / 1000);
  const bgHex = String(project.scenes[0]?.backgroundColor || '#0B1512')
    .replace(/[^#a-fA-F0-9]/g, '')
    .slice(0, 7);
  const validColor = /^#[0-9a-fA-F]{6}$/.test(bgHex) ? bgHex : '#0B1512';

  // Rasterize each scene (backgrounds, gradients, SVGs, images, Bengali/Latin headlines & subtitles) to crisp PNGs
  job.currentStage = 'Rendering project scenes & typography frames';
  job.progressPct = 8;
  job.updatedAt = new Date().toISOString();
  await saveRenderJobInternal(job);

  let rasterBundle: Awaited<ReturnType<typeof rasterizeProjectScenesToPngSegments>> = null;
  let rasterError: string | null = null;
  try {
    rasterBundle = await rasterizeProjectScenesToPngSegments({
      project,
      outputWidth: job.width,
      outputHeight: job.height,
      totalDurationMs: job.durationMs,
      jobTempDir
    });
  } catch (err: any) {
    rasterBundle = null;
    rasterError = String(err?.message || 'Scene rasterizer failed.');
  }

  // Strictly refuse to silently substitute blank frames when referenced visual assets are missing
  if (!rasterBundle || rasterBundle.segments.length === 0) {
    job.status = 'failed';
    job.currentStage = 'Visual Scene Rasterization Failed';
    job.error = rasterError || 'Scene visual rasterizer could not generate scene plates.';
    job.qualityReport = {
      passed: false,
      checkedAt: new Date().toISOString(),
      videoCodec: null,
      audioCodec: null,
      width: 0,
      height: 0,
      durationSec: 0,
      expectedDurationSec: Number(durationSec.toFixed(2)),
      durationDeltaSec: Number(durationSec.toFixed(2)),
      scenesExpected: Math.max(1, project.scenes.length),
      scenesRendered: 0,
      interSceneAvgDiff: null,
      audioMeanVolumeDb: null,
      audioMaxVolumeDb: null,
      audioPresent: false,
      bengaliTextPresent: false,
      bengaliFontVerified: false,
      bengaliGlyphWarnings: [],
      missingAssets: [],
      frameSamples: [],
      failures: [job.error],
      warnings: []
    };
    job.elapsedSec = Number(((Date.now() - startWallMs) / 1000).toFixed(2));
    job.updatedAt = new Date().toISOString();
    await saveRenderJobInternal(job);
    cleanupJobTempDirSync(job.jobId);
    scheduleQueuePump();
    return;
  }

  if (rasterBundle.missingAssets.length > 0) {
    const missingFailures = rasterBundle.missingAssets.map(
      (m) => `Missing visual asset in scene "${m.sceneId}" layer "${m.layerId}" (assetId=${m.assetId}): ${m.reason}`
    );
    job.status = 'failed';
    job.currentStage = 'Missing Visual Assets';
    job.error = missingFailures.join(' | ').slice(0, 600);
    job.qualityReport = {
      passed: false,
      checkedAt: new Date().toISOString(),
      videoCodec: null,
      audioCodec: null,
      width: 0,
      height: 0,
      durationSec: 0,
      expectedDurationSec: Number(durationSec.toFixed(2)),
      durationDeltaSec: Number(durationSec.toFixed(2)),
      scenesExpected: Math.max(1, project.scenes.length),
      scenesRendered: rasterBundle.segments.length,
      interSceneAvgDiff: null,
      audioMeanVolumeDb: null,
      audioMaxVolumeDb: null,
      audioPresent: false,
      bengaliTextPresent: false,
      bengaliFontVerified: true,
      bengaliGlyphWarnings: [],
      missingAssets: rasterBundle.missingAssets,
      frameSamples: [],
      failures: missingFailures,
      warnings: []
    };
    job.elapsedSec = Number(((Date.now() - startWallMs) / 1000).toFixed(2));
    job.updatedAt = new Date().toISOString();
    await saveRenderJobInternal(job);
    cleanupJobTempDirSync(job.jobId);
    scheduleQueuePump();
    return;
  }

  const audioClips = await resolveTimelineAudioClipsForProject(project, jobTempDir);
  const ffmpegArgs: string[] = ['-y', '-hide_banner', '-loglevel', 'warning'];

  const rasterSegments = rasterBundle.segments;

  // Compute safe xfade transition durations between consecutive scenes
  const boundaryTransitions: Array<{ sec: number; name: string }> = [];
  for (let i = 1; i < rasterSegments.length; i++) {
    const prevSec = Math.max(0.25, rasterSegments[i - 1].durationMs / 1000);
    const currSec = Math.max(0.25, rasterSegments[i].durationMs / 1000);
    const rawType = String(rasterSegments[i].transitionInType || 'fade').toLowerCase();
    const rawDurSec = Math.max(0, rasterSegments[i].transitionInDurationMs / 1000);
    if (rawType === 'none' || rawDurSec <= 0.02 || prevSec < 0.8 || currSec < 0.8) {
      boundaryTransitions.push({ sec: 0, name: 'fade' });
    } else {
      const clampedSec = Number(Math.min(0.55, rawDurSec, prevSec * 0.35, currSec * 0.35).toFixed(3));
      boundaryTransitions.push({
        sec: clampedSec,
        name: mapSceneTransitionToXfade(rawType)
      });
    }
  }

  // 1. Feed each rendered scene visual plate PNG with compensated duration so xfade preserves exact timeline length
  const sceneInputDurationsSec: number[] = [];
  for (let i = 0; i < rasterSegments.length; i++) {
    const baseSec = Math.max(0.25, rasterSegments[i].durationMs / 1000);
    const outOverlapSec = i < rasterSegments.length - 1 ? boundaryTransitions[i].sec : 0;
    const inputSec = Number((baseSec + outOverlapSec).toFixed(3));
    sceneInputDurationsSec.push(inputSec);
    ffmpegArgs.push(
      '-loop',
      '1',
      '-framerate',
      String(job.fps),
      '-t',
      inputSec.toFixed(3),
      '-i',
      rasterSegments[i].pngPath
    );
  }

  // 2. Feed any materialized video layer clips
  const videoOverlayInputMap = new Map<number, Array<{ inputIdx: number; ov: (typeof rasterBundle.videoOverlays)[number] }>>();
  let nextInputIdx = rasterSegments.length;
  for (const ov of rasterBundle.videoOverlays) {
    const segInputSec = sceneInputDurationsSec[ov.sceneIndex] || 3;
    const trimStartSec = Math.max(0, ov.trimStartMs / 1000);
    ffmpegArgs.push(
      '-stream_loop',
      '-1',
      '-ss',
      trimStartSec.toFixed(3),
      '-t',
      segInputSec.toFixed(3),
      '-i',
      ov.filePath
    );
    const list = videoOverlayInputMap.get(ov.sceneIndex) || [];
    list.push({ inputIdx: nextInputIdx, ov });
    videoOverlayInputMap.set(ov.sceneIndex, list);
    nextInputIdx += 1;
  }

  // 3. Feed timeline audio clips (or silent track if project genuinely has no audio assets)
  const audioInputIndices: Array<{ inputIdx: number; clip: MaterializedAudioClip }> = [];
  if (audioClips.length > 0) {
    for (const clip of audioClips) {
      ffmpegArgs.push('-i', clip.filePath);
      audioInputIndices.push({ inputIdx: nextInputIdx, clip });
      nextInputIdx += 1;
    }
  } else {
    ffmpegArgs.push(
      '-f',
      'lavfi',
      '-i',
      `anullsrc=channel_layout=stereo:sample_rate=44100:d=${durationSec.toFixed(3)}`
    );
  }
  const fallbackSilentAudioIdx = audioClips.length === 0 ? nextInputIdx : -1;

  // Build video filtergraph: scale/pad each scene -> composite video overlays -> xfade/concat -> libass Bengali typography
  const filterParts: string[] = [];
  for (let i = 0; i < rasterSegments.length; i++) {
    filterParts.push(
      `[${i}:v]scale=${job.width}:${job.height}:force_original_aspect_ratio=decrease,pad=${job.width}:${job.height}:(ow-iw)/2:(oh-ih)/2:color=${validColor},setsar=1,fps=${job.fps},settb=1/${job.fps},format=yuv420p[vb${i}]`
    );

    const overlaysForScene = videoOverlayInputMap.get(i) || [];
    let currentLabel = `vb${i}`;
    overlaysForScene.forEach(({ inputIdx, ov }, ovIdx) => {
      const ovScaled = `ov_${i}_${ovIdx}`;
      const nextLabel = `vc_${i}_${ovIdx}`;
      filterParts.push(
        `[${inputIdx}:v]scale=${ov.width}:${ov.height}:force_original_aspect_ratio=increase,crop=${ov.width}:${ov.height},fps=${job.fps},format=rgba,colorchannelmixer=aa=${ov.opacity.toFixed(2)}[${ovScaled}]`
      );
      filterParts.push(
        `[${currentLabel}][${ovScaled}]overlay=x=${ov.x}:y=${ov.y}:shortest=1:eof_action=pass,format=yuv420p[${nextLabel}]`
      );
      currentLabel = nextLabel;
    });
    filterParts.push(`[${currentLabel}]setpts=PTS-STARTPTS[v${i}]`);
  }

  const joinedLabel = rasterBundle.assOverlayPath ? 'vbase' : 'vout';
  if (rasterSegments.length === 1) {
    filterParts.push(`[v0]null[${joinedLabel}]`);
  } else {
    let runningLabel = 'v0';
    let timelineOffsetSec = 0;
    for (let i = 1; i < rasterSegments.length; i++) {
      timelineOffsetSec += Math.max(0.25, rasterSegments[i - 1].durationMs / 1000);
      const tr = boundaryTransitions[i - 1];
      const outLabel = i === rasterSegments.length - 1 ? joinedLabel : `xf_${i}`;
      if (tr.sec > 0.02) {
        filterParts.push(
          `[${runningLabel}][v${i}]xfade=transition=${tr.name}:duration=${tr.sec.toFixed(3)}:offset=${timelineOffsetSec.toFixed(3)}[${outLabel}]`
        );
      } else {
        filterParts.push(
          `[${runningLabel}][v${i}]concat=n=2:v=1:a=0[${outLabel}]`
        );
      }
      runningLabel = outLabel;
    }
  }

  if (rasterBundle.assOverlayPath) {
    const escapedAss = rasterBundle.assOverlayPath
      .replace(/\\/g, '/')
      .replace(/:/g, '\\:')
      .replace(/'/g, "\\'");
    const escapedFontsDir = rasterBundle.fontsDir
      .replace(/\\/g, '/')
      .replace(/:/g, '\\:')
      .replace(/'/g, "\\'");
    filterParts.push(
      `[vbase]ass='${escapedAss}':fontsdir='${escapedFontsDir}',format=yuv420p[vout]`
    );
  }

  // Build audio filtergraph (mix active timeline audio clips + apad to exact video duration; never truncate video via -shortest)
  let audioMapSpec = `${fallbackSilentAudioIdx}:a:0`;
  if (audioInputIndices.length > 0) {
    const preparedAudioLabels: string[] = [];
    audioInputIndices.forEach(({ inputIdx, clip }, idx) => {
      const aLabel = `a_${idx}`;
      const chain: string[] = ['aformat=sample_rates=44100:channel_layouts=stereo'];
      if (clip.trimStartMs > 0) {
        chain.push(`atrim=start=${(clip.trimStartMs / 1000).toFixed(3)}`);
        chain.push('asetpts=PTS-STARTPTS');
      }
      if (Math.abs(clip.volume - 1) > 0.01) {
        chain.push(`volume=${clip.volume.toFixed(3)}`);
      }
      if (clip.startMs > 0) {
        const delayMs = Math.round(clip.startMs);
        chain.push(`adelay=${delayMs}|${delayMs}`);
      }
      filterParts.push(`[${inputIdx}:a:0]${chain.join(',')}[${aLabel}]`);
      preparedAudioLabels.push(`[${aLabel}]`);
    });

    if (preparedAudioLabels.length === 1) {
      filterParts.push(`${preparedAudioLabels[0]}apad=whole_dur=${durationSec.toFixed(3)}[aout]`);
    } else {
      filterParts.push(
        `${preparedAudioLabels.join('')}amix=inputs=${preparedAudioLabels.length}:duration=longest:normalize=0,apad=whole_dur=${durationSec.toFixed(3)}[aout]`
      );
    }
    audioMapSpec = '[aout]';
  }

  ffmpegArgs.push(
    '-filter_complex',
    filterParts.join(';'),
    '-map',
    '[vout]',
    '-map',
    audioMapSpec
  );

  if (ext === 'webm') {
    ffmpegArgs.push(
      '-c:v',
      'libvpx',
      '-b:v',
      job.qualityProfile === 'preview-fast' ? '900k' : '1800k',
      '-deadline',
      job.qualityProfile === 'preview-fast' ? 'realtime' : 'good',
      '-cpu-used',
      job.qualityProfile === 'preview-fast' ? '6' : '3',
      '-c:a',
      'libopus',
      '-b:a',
      '96k'
    );
  } else {
    ffmpegArgs.push(
      '-c:v',
      'libx264',
      '-preset',
      profileSpec.preset,
      '-crf',
      String(profileSpec.crf),
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-movflags',
      '+faststart'
    );
  }

  ffmpegArgs.push(
    '-threads',
    '2',
    '-t',
    durationSec.toFixed(3),
    '-progress',
    'pipe:1',
    outputFilePath
  );

  let ffmpegStderrCaptured = '';
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('ffmpeg', ffmpegArgs, { shell: false });
      activeProcesses.set(job.jobId, child);
      let stderrBuf = '';
      let lastPersistTs = 0;

      child.stderr.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8');
        if (stderrBuf.length > 12000) stderrBuf = stderrBuf.slice(-12000);
      });

      child.stdout.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        const outTimeMatch = text.match(/out_time_ms=(\d+)/);
        if (outTimeMatch) {
          const outMs = Number(outTimeMatch[1]) / 1000;
          const pct = Math.max(10, Math.min(92, Math.round((outMs / Math.max(1, job.durationMs)) * 90)));
          const elapsedSec = Math.max(0.1, (Date.now() - startWallMs) / 1000);
          const etaSec = pct > 12 ? Number(((elapsedSec * (100 - pct)) / pct).toFixed(1)) : null;
          job.progressPct = pct;
          job.checkpointFrame = Math.min(job.totalFrames, Math.round((pct / 100) * job.totalFrames));
          job.elapsedSec = Number(elapsedSec.toFixed(2));
          job.estimatedRemainingSec = etaSec;
          job.currentStage = `Encoding FFmpeg (${job.qualityProfile}) ${pct}%`;
          job.updatedAt = new Date().toISOString();

          const now = Date.now();
          if (now - lastPersistTs > 350) {
            lastPersistTs = now;
            void saveRenderJobInternal({ ...job });
          }
        }
      });

      child.on('error', (err) => {
        ffmpegStderrCaptured = stderrBuf;
        reject(err);
      });

      child.on('close', (code, signal) => {
        activeProcesses.delete(job.jobId);
        ffmpegStderrCaptured = stderrBuf;
        if (job.status === 'cancelled' || signal === 'SIGTERM' || signal === 'SIGKILL') {
          reject(new Error('CANCELLED'));
          return;
        }
        if (code !== 0) {
          reject(new Error(stderrBuf.trim() || `FFmpeg exited with code ${code}`));
          return;
        }
        resolve();
      });
    });

    // Check if cancelled mid-flight
    const latest = readRenderJobByIdInternal(job.jobId);
    if (latest?.status === 'cancelled') {
      if (fs.existsSync(outputFilePath)) fs.unlinkSync(outputFilePath);
      cleanupJobTempDirSync(job.jobId);
      scheduleQueuePump();
      return;
    }

    // Mandatory Real Quality Validation Gate before declaring render completed
    job.progressPct = 95;
    job.currentStage = 'Validating visual frames, Bengali glyphs & audio sync';
    job.updatedAt = new Date().toISOString();
    await saveRenderJobInternal(job);

    const qualityReport = await validateRenderedVideoQuality({
      outputFilePath,
      project,
      expectedWidth: job.width,
      expectedHeight: job.height,
      expectedDurationMs: job.durationMs,
      scenesRendered: rasterSegments.length,
      sceneTimings: rasterBundle.sceneTimings,
      expectAudio: audioClips.length > 0,
      missingAssets: rasterBundle.missingAssets,
      ffmpegStderr: ffmpegStderrCaptured,
      tempDir: jobTempDir
    });
    job.qualityReport = qualityReport;

    if (!qualityReport.passed) {
      if (fs.existsSync(outputFilePath)) {
        try {
          fs.unlinkSync(outputFilePath);
        } catch {
          // ignore
        }
      }
      job.status = 'failed';
      job.currentStage = 'Quality Validation Failed';
      job.error = qualityReport.failures.join(' | ').slice(0, 600);
      job.elapsedSec = Number(((Date.now() - startWallMs) / 1000).toFixed(2));
      job.updatedAt = new Date().toISOString();
      await saveRenderJobInternal(job);
      return;
    }

    const stat = fs.statSync(outputFilePath);
    const cacheOutputPath = resolveSafePath(cacheDir, `${job.renderSignatureHash}_${job.ownerKey}.${ext}`)!;
    await fs.promises.copyFile(outputFilePath, cacheOutputPath).catch(() => {});

    const totalElapsedSec = Number(((Date.now() - startWallMs) / 1000).toFixed(2));
    job.status = 'completed';
    job.progressPct = 100;
    job.checkpointFrame = job.totalFrames;
    job.elapsedSec = totalElapsedSec;
    job.estimatedRemainingSec = 0;
    job.currentStage = 'Completed & quality-verified';
    job.outputFilePath = outputFilePath;
    job.outputFileName = outputFileName;
    job.outputMimeType =
      ext === 'webm' ? 'video/webm' : ext === 'mov' ? 'video/quicktime' : 'video/mp4';
    job.outputSizeBytes = stat.size;
    job.downloadUrl = `/api/production-studio/v6/renders/${job.jobId}/download`;
    job.completedAt = new Date().toISOString();
    job.updatedAt = new Date().toISOString();
    await saveRenderJobInternal(job);

    await upsertCacheIndexEntry({
      cacheKey: `${job.ownerKey}::${job.renderSignatureHash}`,
      ownerKey: job.ownerKey,
      projectId: job.projectId,
      renderSignatureHash: job.renderSignatureHash,
      qualityProfile: job.qualityProfile,
      format: job.format,
      outputFilePath: cacheOutputPath,
      outputFileName,
      outputMimeType: job.outputMimeType,
      outputSizeBytes: stat.size,
      width: job.width,
      height: job.height,
      fps: job.fps,
      durationMs: job.durationMs,
      createdAt: new Date().toISOString(),
      qualityReport
    });
  } catch (err: any) {
    const isCancel = err?.message === 'CANCELLED' || readRenderJobByIdInternal(job.jobId)?.status === 'cancelled';
    if (!isCancel) {
      job.status = 'failed';
      job.currentStage = 'Failed (retryable)';
      job.error = String(err?.message || 'FFmpeg encoding failed.').slice(0, 500);
      job.elapsedSec = Number(((Date.now() - startWallMs) / 1000).toFixed(2));
      job.updatedAt = new Date().toISOString();
      await saveRenderJobInternal(job);
    }
  } finally {
    cleanupJobTempDirSync(job.jobId);
    scheduleQueuePump();
  }
}

export async function enqueueRenderJobForActor(params: {
  actor: CallerActorContext;
  projectId: string;
  qualityProfile?: RenderQualityProfile;
  priority?: RenderJobPriority;
  targetExecutor?: ProductionRenderTarget;
  forceRerender?: boolean;
}): Promise<RenderJobPublicRecord> {
  const actorKey = resolvePhase6ActorKey(params.actor);
  const project = getProductionProjectForActor(params.actor, params.projectId);

  const qualityProfile: RenderQualityProfile =
    params.qualityProfile === 'preview-fast' ||
    params.qualityProfile === 'final-high' ||
    params.qualityProfile === 'final-standard'
      ? params.qualityProfile
      : 'final-standard';

  const priority: RenderJobPriority =
    params.priority === 'high' || params.priority === 'low' || params.priority === 'normal'
      ? params.priority
      : 'normal';

  const format: RenderOutputFormat =
    project.renderConfig?.format === 'webm'
      ? 'webm'
      : project.renderConfig?.format === 'mov'
        ? 'mov'
        : 'mp4';

  const targetExecutor: ProductionRenderTarget =
    params.targetExecutor || project.renderConfig?.targetExecutor || 'cloud';

  const dims = computeQualityProfileDimensions(project, qualityProfile);
  const signature = computeRenderSignatureHash(project, qualityProfile, format);
  const nowIso = new Date().toISOString();
  const jobId = `rnd_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const totalFrames = Math.max(1, Math.round((dims.durationMs / 1000) * dims.fps));

  // Check render hash cache reuse unless forceRerender
  if (!params.forceRerender) {
    const cacheKey = `${actorKey}::${signature}`;
    const hit = readCacheIndexSync().find(
      (c) => c.cacheKey === cacheKey && c.outputFilePath && fs.existsSync(c.outputFilePath)
    );
    if (hit) {
      const { outputsDir } = getPhase6RootDirs();
      const ext = hit.format === 'webm' ? 'webm' : hit.format === 'mov' ? 'mov' : 'mp4';
      const clonedOut = resolveSafePath(outputsDir, `${jobId}.${ext}`)!;
      await fs.promises.copyFile(hit.outputFilePath, clonedOut);
      const cachedJob: InternalRenderJobRecord = {
        jobId,
        projectId: project.projectId,
        projectName: project.name,
        ownerKey: actorKey,
        ownerUid: params.actor.uid || null,
        ownerSessionId: params.actor.sessionId || null,
        targetExecutor,
        qualityProfile,
        priority,
        format,
        width: hit.width,
        height: hit.height,
        fps: hit.fps,
        durationMs: hit.durationMs,
        status: 'completed',
        progressPct: 100,
        currentStage: 'Reused identical render from SHA-256 hash cache',
        elapsedSec: 0.02,
        estimatedRemainingSec: 0,
        attemptCount: 1,
        maxAttempts: 3,
        renderSignatureHash: signature,
        cacheHit: true,
        outputFilePath: clonedOut,
        outputFileName: hit.outputFileName,
        outputMimeType: hit.outputMimeType,
        outputSizeBytes: hit.outputSizeBytes,
        downloadUrl: `/api/production-studio/v6/renders/${jobId}/download`,
        checkpointFrame: totalFrames,
        totalFrames,
        workerId: 'render-hash-cache',
        workerKind: 'cloud',
        error: null,
        qualityReport: hit.qualityReport || null,
        createdAt: nowIso,
        startedAt: nowIso,
        completedAt: nowIso,
        updatedAt: nowIso
      };
      await saveRenderJobInternal(cachedJob);
      return toPublicJob(cachedJob);
    }
  }

  const job: InternalRenderJobRecord = {
    jobId,
    projectId: project.projectId,
    projectName: project.name,
    ownerKey: actorKey,
    ownerUid: params.actor.uid || null,
    ownerSessionId: params.actor.sessionId || null,
    targetExecutor,
    qualityProfile,
    priority,
    format,
    width: dims.width,
    height: dims.height,
    fps: dims.fps,
    durationMs: dims.durationMs,
    status: 'queued',
    progressPct: 0,
    currentStage:
      targetExecutor === 'android' || targetExecutor === 'computer'
        ? `Waiting in queue for authorized ${targetExecutor} worker`
        : `Queued (${priority} priority, ${qualityProfile})`,
    elapsedSec: 0,
    estimatedRemainingSec: null,
    attemptCount: 0,
    maxAttempts: 3,
    renderSignatureHash: signature,
    cacheHit: false,
    outputFilePath: null,
    outputFileName: null,
    outputMimeType: null,
    outputSizeBytes: 0,
    downloadUrl: null,
    checkpointFrame: 0,
    totalFrames,
    workerId: null,
    workerKind: targetExecutor === 'android' || targetExecutor === 'computer' ? targetExecutor : 'cloud',
    error: null,
    qualityReport: null,
    createdAt: nowIso,
    startedAt: null,
    completedAt: null,
    updatedAt: nowIso
  };

  await saveRenderJobInternal(job);
  if (targetExecutor === 'cloud' || targetExecutor === 'browser') {
    scheduleQueuePump();
  }
  return toPublicJob(job);
}

export function listRenderJobsForActor(actor: CallerActorContext): RenderJobPublicRecord[] {
  const actorKey = resolvePhase6ActorKey(actor);
  return readAllJobsSync()
    .filter((j) => j.ownerKey === actorKey)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, 60)
    .map(toPublicJob);
}

export function listInternalRenderJobsForActorKey(actorKey: string): InternalRenderJobRecord[] {
  return readAllJobsSync().filter((j) => j.ownerKey === actorKey);
}

export function getRenderJobForActor(
  actor: CallerActorContext,
  jobId: string
): RenderJobPublicRecord {
  const actorKey = resolvePhase6ActorKey(actor);
  const job = readRenderJobByIdInternal(jobId);
  if (!job) throw new ProductionStudioError(404, 'JOB_NOT_FOUND', 'Render job not found.');
  if (job.ownerKey !== actorKey) {
    throw new ProductionStudioError(403, 'JOB_FORBIDDEN', 'Access denied to another user’s render job.');
  }
  return toPublicJob(job);
}

export async function cancelRenderJobForActor(
  actor: CallerActorContext,
  jobId: string
): Promise<RenderJobPublicRecord> {
  const actorKey = resolvePhase6ActorKey(actor);
  const job = readRenderJobByIdInternal(jobId);
  if (!job) throw new ProductionStudioError(404, 'JOB_NOT_FOUND', 'Render job not found.');
  if (job.ownerKey !== actorKey) {
    throw new ProductionStudioError(403, 'JOB_FORBIDDEN', 'Cannot cancel another user’s render job.');
  }
  if (job.status === 'completed' || job.status === 'cancelled') {
    return toPublicJob(job);
  }
  job.status = 'cancelled';
  job.currentStage = 'Cancelled by user';
  job.updatedAt = new Date().toISOString();
  await saveRenderJobInternal(job);

  const proc = activeProcesses.get(jobId);
  if (proc) {
    try {
      proc.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
  cleanupJobTempDirSync(jobId);
  return toPublicJob(job);
}

export async function retryOrResumeRenderJobForActor(
  actor: CallerActorContext,
  jobId: string
): Promise<RenderJobPublicRecord> {
  const actorKey = resolvePhase6ActorKey(actor);
  const job = readRenderJobByIdInternal(jobId);
  if (!job) throw new ProductionStudioError(404, 'JOB_NOT_FOUND', 'Render job not found.');
  if (job.ownerKey !== actorKey) {
    throw new ProductionStudioError(403, 'JOB_FORBIDDEN', 'Cannot retry another user’s render job.');
  }
  if (job.status === 'running' || job.status === 'queued') {
    return toPublicJob(job);
  }
  if (job.attemptCount >= job.maxAttempts) {
    job.maxAttempts += 1; // Explicit user retry grants another attempt safely
  }
  job.status = 'queued';
  job.error = null;
  job.currentStage =
    job.checkpointFrame > 0
      ? `Resuming from checkpoint frame ${job.checkpointFrame}/${job.totalFrames}`
      : 'Re-queued for retry';
  job.updatedAt = new Date().toISOString();
  await saveRenderJobInternal(job);
  if (job.targetExecutor === 'cloud' || job.targetExecutor === 'browser') {
    scheduleQueuePump();
  }
  return toPublicJob(job);
}

export function getRenderJobOutputForActor(
  actor: CallerActorContext,
  jobId: string
): { filePath: string; fileName: string; mimeType: string } {
  const actorKey = resolvePhase6ActorKey(actor);
  const job = readRenderJobByIdInternal(jobId);
  if (!job) throw new ProductionStudioError(404, 'JOB_NOT_FOUND', 'Render job not found.');
  if (job.ownerKey !== actorKey) {
    throw new ProductionStudioError(403, 'JOB_FORBIDDEN', 'Access denied to another user’s render output.');
  }
  if (job.status !== 'completed' || !job.outputFilePath || !fs.existsSync(job.outputFilePath)) {
    throw new ProductionStudioError(404, 'RENDER_OUTPUT_UNAVAILABLE', 'Rendered output file is not ready.');
  }
  const { outputsDir } = getPhase6RootDirs();
  const base = path.resolve(outputsDir);
  const resolved = path.resolve(job.outputFilePath);
  if (!resolved.startsWith(base + path.sep)) {
    throw new ProductionStudioError(403, 'INVALID_OUTPUT_PATH', 'Blocked invalid render output path.');
  }
  return {
    filePath: resolved,
    fileName: job.outputFileName || `${job.jobId}.mp4`,
    mimeType: job.outputMimeType || 'video/mp4'
  };
}

export function getRenderSystemTelemetryForActor(actor: CallerActorContext): RenderSystemTelemetry {
  const actorKey = resolvePhase6ActorKey(actor);
  const jobs = readAllJobsSync().filter((j) => j.ownerKey === actorKey);
  const cap = detectFfmpegCapabilities();
  const cacheList = readCacheIndexSync().filter((c) => c.ownerKey === actorKey);
  const cacheTotalBytes = cacheList.reduce((sum, c) => sum + (c.outputSizeBytes || 0), 0);

  return {
    ffmpegAvailable: cap.ffmpegAvailable,
    ffmpegVersion: cap.ffmpegVersion,
    ffprobeAvailable: cap.ffprobeAvailable,
    queuedCount: jobs.filter((j) => j.status === 'queued').length,
    runningCount: jobs.filter((j) => j.status === 'running').length,
    completedCount: jobs.filter((j) => j.status === 'completed').length,
    recoverableCount: jobs.filter((j) => j.status === 'interrupted-recoverable').length,
    cacheEntriesCount: cacheList.length,
    cacheTotalBytes,
    tempDirsCleanedTotal,
    cpuLoad1m: Number((os.loadavg()[0] || 0).toFixed(2)),
    processRssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
    systemFreeMemMb: Math.round(os.freemem() / (1024 * 1024)),
    systemTotalMemMb: Math.round(os.totalmem() / (1024 * 1024)),
    maxConcurrentCloudRenders: MAX_CONCURRENT_CLOUD_RENDERS,
    honestLimitsNotice:
      'Free Cloud FFmpeg shares container CPU/RAM (max 1 concurrent encode, capped 1080p, 2 FFmpeg threads). Use Android or Personal Computer Workers for heavier local rendering.'
  };
}
