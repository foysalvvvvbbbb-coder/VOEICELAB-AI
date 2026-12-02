import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import type {
  ProductionAssetRef,
  ProductionProject,
  ProductionSubtitleCue
} from '../../types/productionStudio.ts';
import type { CallerActorContext } from '../externalStudioStore.ts';
import {
  executeMultilingualSrtPipeline,
  resolveRuntimeGeminiApiKey
} from '../aiPipelines.ts';
import {
  getProductionProjectForActor,
  importSrtIntoProjectForActor,
  ProductionStudioError,
  readProjectAssetForActor,
  updateProductionProject
} from '../productionStudioStore.ts';

const execFileAsync = promisify(execFile);

export interface SubtitleValidationReport {
  valid: boolean;
  cueCount: number;
  overlapCount: number;
  emptyCueCount: number;
  duplicateCueCount: number;
  wordCoverageRatio: number;
  missingKeyWords: string[];
  syncDriftSec: number;
  issues: string[];
  warnings: string[];
}

export interface SubtitleProductionResult {
  method: 'audio-to-srt-asr' | 'acoustic-aligned-script-srt';
  srtContent: string;
  cues: ProductionSubtitleCue[];
  asset: ProductionAssetRef;
  project: ProductionProject;
  validation: SubtitleValidationReport;
  preservedOriginalBackupVersion?: number;
}

export function formatMsToSrtTimestamp(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  const hours = Math.floor(safe / 3_600_000);
  const minutes = Math.floor((safe % 3_600_000) / 60_000);
  const seconds = Math.floor((safe % 60_000) / 1000);
  const millis = safe % 1000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')},${String(millis).padStart(3, '0')}`;
}

export function buildSrtStringFromCues(cues: ProductionSubtitleCue[]): string {
  return cues
    .map(
      (c, idx) =>
        `${idx + 1}\n${formatMsToSrtTimestamp(c.startTimeMs)} --> ${formatMsToSrtTimestamp(c.endTimeMs)}\n${c.text.trim()}\n`
    )
    .join('\n');
}

function cleanCaptionPunctuation(raw: string): string {
  return String(raw || '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s+([,।.!?;:])/g, '$1')
    .replace(/([,।.!?;:])([^\s\n0-9])/g, '$1 $2')
    .trim();
}

/**
 * Splits a scene's original display narration into clean, readable subtitle chunks (max ~54 chars per cue)
 * without altering original Bengali/Arabic/English spelling.
 */
function splitDisplayTextForCaptions(text: string, maxCharsPerCue = 54): string[] {
  const cleaned = cleanCaptionPunctuation(text);
  if (!cleaned) return [];
  if (cleaned.length <= maxCharsPerCue) return [cleaned];

  const clauses = cleaned
    .split(/(?<=[।.!?,;—])\s+/)
    .map((c) => c.trim())
    .filter(Boolean);

  const out: string[] = [];
  let current = '';

  for (const clause of clauses) {
    if (clause.length > maxCharsPerCue) {
      if (current) {
        out.push(current);
        current = '';
      }
      const words = clause.split(/\s+/);
      let line = '';
      for (const w of words) {
        if (!line) {
          line = w;
        } else if ((line + ' ' + w).length <= maxCharsPerCue) {
          line = `${line} ${w}`;
        } else {
          out.push(line);
          line = w;
        }
      }
      if (line) out.push(line);
      continue;
    }

    if (!current) {
      current = clause;
    } else if ((current + ' ' + clause).length <= maxCharsPerCue) {
      current = `${current} ${clause}`;
    } else {
      out.push(current);
      current = clause;
    }
  }
  if (current) out.push(current);
  return out.length > 0 ? out : [cleaned];
}

/**
 * Probes actual audio duration and voiced intervals via FFmpeg silencedetect so script-aligned subtitles
 * lock onto genuine speech cadence.
 */
async function probeAudioSpeechBoundsMs(
  audioBuffer: Buffer,
  ext = '.wav'
): Promise<{ durationMs: number; speechStartMs: number; speechEndMs: number }> {
  const tmpFile = path.join(
    os.tmpdir(),
    `voicelab_srt_probe_${Date.now()}_${crypto.randomBytes(3).toString('hex')}${ext}`
  );
  try {
    await fs.promises.writeFile(tmpFile, audioBuffer);
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', tmpFile],
      { timeout: 10_000 }
    );
    const durationSec = Math.max(0.5, parseFloat(String(stdout || '0').trim()) || 0);
    const durationMs = Math.round(durationSec * 1000);

    let speechStartMs = 80;
    let speechEndMs = Math.max(400, durationMs - 80);

    try {
      const { stderr } = await execFileAsync(
        'ffmpeg',
        ['-hide_banner', '-i', tmpFile, '-af', 'silencedetect=noise=-38dB:d=0.18', '-f', 'null', '-'],
        { timeout: 12_000 }
      );
      const firstSilStart = stderr.match(/silence_start:\s*([\d.]+)/);
      const firstSilEnd = stderr.match(/silence_end:\s*([\d.]+)/);
      if (firstSilStart && parseFloat(firstSilStart[1]) < 0.08 && firstSilEnd) {
        const startCandidate = Math.round(parseFloat(firstSilEnd[1]) * 1000);
        if (startCandidate > 0 && startCandidate < durationMs * 0.35) {
          speechStartMs = startCandidate;
        }
      }
      const allSilStarts = [...stderr.matchAll(/silence_start:\s*([\d.]+)/g)].map((m) =>
        parseFloat(m[1])
      );
      if (allSilStarts.length > 0) {
        const lastSilStart = allSilStarts[allSilStarts.length - 1];
        if (lastSilStart > durationSec * 0.65 && lastSilStart < durationSec) {
          speechEndMs = Math.max(speechStartMs + 500, Math.round(lastSilStart * 1000));
        }
      }
    } catch {
      // Fall back to full duration bounds
    }

    return { durationMs, speechStartMs, speechEndMs };
  } finally {
    await fs.promises.unlink(tmpFile).catch(() => {});
  }
}

function tokenizeWords(text: string): string[] {
  return String(text || '')
    .toLowerCase()
    .replace(/[.,!?;:'"()[\]{}—\-।॥]/g, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2);
}

/**
 * Validates subtitle cues against expected narration text and audio/timeline duration.
 */
export function validateSubtitlesAgainstNarration(params: {
  cues: ProductionSubtitleCue[];
  expectedNarrationText: string;
  targetDurationMs: number;
}): SubtitleValidationReport {
  const issues: string[] = [];
  const warnings: string[] = [];
  const cues = [...(params.cues || [])].sort((a, b) => a.startTimeMs - b.startTimeMs);

  let overlapCount = 0;
  let emptyCueCount = 0;
  let duplicateCueCount = 0;
  let prevText = '';

  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    const cleanText = String(c.text || '').trim();
    if (!cleanText) {
      emptyCueCount++;
      issues.push(`Subtitle cue #${i + 1} has empty text.`);
    }
    if (c.endTimeMs <= c.startTimeMs) {
      issues.push(`Subtitle cue #${i + 1} has invalid duration (${c.startTimeMs}ms -> ${c.endTimeMs}ms).`);
    }
    if (i > 0 && c.startTimeMs < cues[i - 1].endTimeMs) {
      overlapCount++;
      issues.push(`Subtitle cue #${i + 1} overlaps cue #${i}.`);
    }
    if (cleanText && cleanText === prevText) {
      duplicateCueCount++;
      warnings.push(`Subtitle cue #${i + 1} repeats the exact same text as cue #${i}.`);
    }
    prevText = cleanText;
  }

  const expectedWords = tokenizeWords(params.expectedNarrationText);
  const actualWordsSet = new Set(tokenizeWords(cues.map((c) => c.text).join(' ')));
  const missingKeyWords: string[] = [];
  let matchedCount = 0;
  for (const w of expectedWords) {
    if (actualWordsSet.has(w)) {
      matchedCount++;
    } else if (missingKeyWords.length < 12 && !missingKeyWords.includes(w)) {
      missingKeyWords.push(w);
    }
  }
  const wordCoverageRatio =
    expectedWords.length > 0 ? Number((matchedCount / expectedWords.length).toFixed(3)) : 1;

  if (expectedWords.length >= 4 && wordCoverageRatio < 0.72) {
    issues.push(
      `Subtitle narration coverage is too low (${Math.round(wordCoverageRatio * 100)}%). Missing words: ${missingKeyWords.slice(0, 6).join(', ')}`
    );
  }

  const lastCueEndMs = cues.length > 0 ? cues[cues.length - 1].endTimeMs : 0;
  const syncDriftSec = Number((Math.abs(lastCueEndMs - params.targetDurationMs) / 1000).toFixed(2));
  if (params.targetDurationMs > 1000 && lastCueEndMs > params.targetDurationMs + 1500) {
    warnings.push(
      `Last subtitle cue ends ${(lastCueEndMs / 1000).toFixed(1)}s, exceeding audio/timeline duration ${(params.targetDurationMs / 1000).toFixed(1)}s.`
    );
  }

  if (cues.length === 0) {
    issues.push('No subtitle cues were generated.');
  }

  return {
    valid: issues.length === 0,
    cueCount: cues.length,
    overlapCount,
    emptyCueCount,
    duplicateCueCount,
    wordCoverageRatio,
    missingKeyWords,
    syncDriftSec,
    issues,
    warnings
  };
}

/**
 * Generates synchronized SRT subtitles for a Production Studio project (Audio-to-SRT via ASR when configured,
 * or acoustic-aligned script-to-SRT preserving original spelling), verifies alignment against narration,
 * preserves a backup version when updating existing subtitles, and imports directly into Project Assets & Timeline.
 */
export async function generateProjectSubtitles(
  actor: CallerActorContext,
  params: {
    projectId: string;
    audioAssetId?: string;
    language?: string;
    preferAsr?: boolean;
    burnedInEnabled?: boolean;
    stylePreset?: ProductionProject['subtitles']['stylePreset'];
    position?: ProductionProject['subtitles']['position'];
    explicitSegments?: Array<{ text: string; startMs: number; endMs: number }>;
  }
): Promise<SubtitleProductionResult> {
  const project = getProductionProjectForActor(actor, params.projectId);
  const orderedScenes = [...(project.scenes || [])].sort((a, b) => a.order - b.order);

  const narrationAudioAsset = params.audioAssetId
    ? project.audioAssets.find((a) => a.assetId === params.audioAssetId)
    : project.audioAssets.find(
        (a) =>
          a.sourceOrigin === 'voicelab-tts' ||
          a.sourceOrigin === 'external-voice-studio' ||
          a.name.toLowerCase().includes('narration') ||
          a.name.toLowerCase().includes('voiceover')
      ) || project.audioAssets[0];

  const validSceneIds = new Set(orderedScenes.map((s) => s.sceneId));
  const expectedNarrationText =
    (project.script || [])
      .filter((s) => validSceneIds.has(s.sceneId))
      .map((s) => s.narrationText)
      .filter(Boolean)
      .join(' ')
      .trim();

  // Preserve backup version snapshot before modifying existing subtitles
  let preservedOriginalBackupVersion: number | undefined;
  if ((project.subtitles?.items?.length || 0) > 0) {
    const backup = await updateProductionProject(actor, project.projectId, {
      createVersionSnapshot: true,
      versionCategory: 'ai-revision',
      versionMessage: 'Backup before subtitle regeneration/sync'
    });
    preservedOriginalBackupVersion = backup.currentVersionNumber;
  }

  let method: 'audio-to-srt-asr' | 'acoustic-aligned-script-srt' = 'acoustic-aligned-script-srt';
  let cues: ProductionSubtitleCue[] = [];
  let targetDurationMs = Math.max(
    1000,
    project.timeline.totalDurationMs ||
      orderedScenes.reduce((acc, s) => acc + (s.durationMs || 4000), 0)
  );

  // Attempt Audio-to-SRT ASR if explicitly requested & GEMINI_API_KEY is available & audio asset exists
  const geminiKey = resolveRuntimeGeminiApiKey();
  const canUseAsr = Boolean(
    params.preferAsr &&
      narrationAudioAsset &&
      geminiKey &&
      geminiKey !== 'MY_GEMINI_API_KEY' &&
      geminiKey.length > 16
  );

  if (canUseAsr && narrationAudioAsset) {
    const tmpAudio = path.join(
      os.tmpdir(),
      `voicelab_asr_${Date.now()}_${crypto.randomBytes(3).toString('hex')}.wav`
    );
    try {
      const { buffer, filename } = await readProjectAssetForActor(
        actor,
        project.projectId,
        narrationAudioAsset.assetId
      );
      await fs.promises.writeFile(tmpAudio, buffer);
      const bounds = await probeAudioSpeechBoundsMs(buffer, path.extname(filename) || '.wav');
      targetDurationMs = bounds.durationMs;
      const asrRes = await executeMultilingualSrtPipeline({
        jobId: `prod_srt_${Date.now()}`,
        filePath: tmpAudio,
        originalFileName: filename,
        durationSeconds: bounds.durationMs / 1000,
        requestedLanguage: params.language || 'auto',
        audioPreviewUrl: ''
      });
      if (asrRes.segments && asrRes.segments.length > 0) {
        method = 'audio-to-srt-asr';
        cues = asrRes.segments.map((seg, i) => ({
          id: i + 1,
          startTimeMs: Math.round(seg.startTimeMs),
          endTimeMs: Math.round(seg.endTimeMs),
          text: cleanCaptionPunctuation(seg.text)
        }));
      }
    } catch {
      // Gracefully fall back to acoustic-aligned original script SRT
      cues = [];
    } finally {
      await fs.promises.unlink(tmpAudio).catch(() => {});
    }
  }

  // Acoustic-aligned script-to-SRT (preserves 100% original display spelling and aligns to real audio bounds)
  if (cues.length === 0) {
    method = 'acoustic-aligned-script-srt';
    let speechStartMs = 120;
    let speechEndMs = Math.max(800, targetDurationMs - 120);

    if (narrationAudioAsset) {
      try {
        const { buffer, filename } = await readProjectAssetForActor(
          actor,
          project.projectId,
          narrationAudioAsset.assetId
        );
        const bounds = await probeAudioSpeechBoundsMs(buffer, path.extname(filename) || '.wav');
        targetDurationMs = Math.max(bounds.durationMs, 1000);
        speechStartMs = bounds.speechStartMs;
        speechEndMs = bounds.speechEndMs;
      } catch {
        // Use timeline bounds
      }
    }

    if (params.explicitSegments && params.explicitSegments.length > 0) {
      let cueId = 1;
      for (const seg of params.explicitSegments) {
        const subLines = splitDisplayTextForCaptions(seg.text, 54);
        const totalChars = subLines.reduce((a, l) => a + Math.max(1, l.length), 0);
        let cursor = Math.max(0, Math.round(seg.startMs));
        const span = Math.max(450, Math.round(seg.endMs - seg.startMs));
        for (let j = 0; j < subLines.length; j++) {
          const share = Math.max(380, Math.round((Math.max(1, subLines[j].length) / totalChars) * span));
          const end = j === subLines.length - 1 ? Math.max(cursor + 350, seg.endMs) : cursor + share;
          cues.push({
            id: cueId++,
            startTimeMs: cursor,
            endTimeMs: end,
            text: subLines[j]
          });
          cursor = end + 20;
        }
      }
    } else {
      let sceneCursorMs = 0;
      const totalSceneMs = Math.max(
        1000,
        orderedScenes.reduce((acc, s) => acc + (s.durationMs || 4000), 0)
      );
      const scaleFactor =
        narrationAudioAsset && Math.abs(targetDurationMs - totalSceneMs) > 600
          ? (speechEndMs - speechStartMs) / totalSceneMs
          : 1;
      let cueId = 1;

      for (let i = 0; i < orderedScenes.length; i++) {
        const sc = orderedScenes[i];
        const scDur = Math.max(1000, sc.durationMs || 4000);
        const scriptSeg = (project.script || []).find((s) => s.sceneId === sc.sceneId);
        // Authoritative subtitle integrity: Only use genuine narration transcript, NEVER English stage notes or directions
        const originalText = String(scriptSeg?.narrationText || '').trim();
        if (!originalText) {
          sceneCursorMs += scDur;
          continue;
        }

        const rawStart =
          scaleFactor === 1 ? sceneCursorMs + 100 : Math.round(speechStartMs + sceneCursorMs * scaleFactor);
        const rawEnd =
          scaleFactor === 1
            ? sceneCursorMs + scDur - 120
            : Math.round(speechStartMs + (sceneCursorMs + scDur) * scaleFactor - 80);

        const subLines = splitDisplayTextForCaptions(originalText, 54);
        const totalChars = subLines.reduce((acc, l) => acc + Math.max(1, l.length), 0);
        const spanMs = Math.max(500, rawEnd - rawStart);
        let cStart = Math.max(0, rawStart);

        for (let j = 0; j < subLines.length; j++) {
          const proportion = Math.max(1, subLines[j].length) / Math.max(1, totalChars);
          const cDur = Math.max(450, Math.round(spanMs * proportion));
          const cEnd =
            j === subLines.length - 1
              ? Math.max(cStart + 400, rawEnd)
              : Math.min(rawEnd - 60, cStart + cDur);
          cues.push({
            id: cueId++,
            startTimeMs: cStart,
            endTimeMs: Math.max(cStart + 350, cEnd),
            text: subLines[j]
          });
          cStart = Math.max(cStart + 380, cEnd + 30);
        }

        sceneCursorMs += scDur;
      }
    }
  }

  // Enforce strict chronological non-overlapping invariant
  cues.sort((a, b) => a.startTimeMs - b.startTimeMs);
  for (let i = 1; i < cues.length; i++) {
    if (cues[i].startTimeMs <= cues[i - 1].endTimeMs) {
      cues[i].startTimeMs = cues[i - 1].endTimeMs + 20;
    }
    if (cues[i].endTimeMs <= cues[i].startTimeMs + 250) {
      cues[i].endTimeMs = cues[i].startTimeMs + 450;
    }
  }
  cues = cues.map((c, idx) => ({ ...c, id: idx + 1 }));

  const srtContent = buildSrtStringFromCues(cues);
  const validation = validateSubtitlesAgainstNarration({
    cues,
    expectedNarrationText,
    targetDurationMs
  });

  // Save directly into Project Subtitle Assets
  const imported = await importSrtIntoProjectForActor(actor, project.projectId, {
    rawSrt: srtContent,
    filename: `voicelab_subtitles_${project.projectId}_${Date.now()}.srt`
  });

  // Sync timeline subtitle track + burned-in subtitle config directly
  const latest = getProductionProjectForActor(actor, project.projectId);
  const nextTracks = latest.timeline.tracks.map((tr) => {
    if (tr.kind !== 'subtitle') return tr;
    return {
      ...tr,
      clips: cues.map((cue) => ({
        clipId: `clip_sub_${cue.id}`,
        assetId: imported.asset.assetId,
        label: cue.text.slice(0, 40),
        startMs: cue.startTimeMs,
        durationMs: Math.max(350, cue.endTimeMs - cue.startTimeMs)
      }))
    };
  });

  const updatedProject = await updateProductionProject(actor, project.projectId, {
    subtitles: {
      ...latest.subtitles,
      enabled: params.burnedInEnabled !== false,
      stylePreset: params.stylePreset || latest.subtitles.stylePreset || 'bengali-caption',
      position: params.position || latest.subtitles.position || 'bottom',
      sourceSrt: srtContent,
      items: cues
    },
    timeline: {
      ...latest.timeline,
      tracks: nextTracks
    }
  });

  return {
    method,
    srtContent,
    cues,
    asset: imported.asset,
    project: updatedProject,
    validation,
    preservedOriginalBackupVersion
  };
}
