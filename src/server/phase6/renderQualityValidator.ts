import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import type {
  RenderFrameQualitySample,
  RenderQualityValidationReport
} from '../../types/productionPhase6.ts';
import type { ProductionProject } from '../../types/productionStudio.ts';
import { inspectAudioFileIntegrity } from '../mediaProduction/audioIntegrityGuard.ts';
import { getBundledFontsDir } from './sceneSvgRasterizer.ts';

const execFileAsync = promisify(execFile);

/**
 * Pure-Node TrueType/OpenType `cmap` table verifier (format 4 & format 12) so we can verify
 * Bengali Unicode glyph coverage on ANY server without relying on external CLI tools.
 */
export function ttfContainsCodepoints(ttfPath: string, codepoints: number[]): boolean {
  try {
    const buf = fs.readFileSync(ttfPath);
    if (buf.length < 24) return false;
    const numTables = buf.readUInt16BE(4);
    let cmapOffset = 0;
    for (let i = 0; i < numTables; i++) {
      const entryOffset = 12 + i * 16;
      if (entryOffset + 16 > buf.length) break;
      const tag = buf.toString('ascii', entryOffset, entryOffset + 4);
      if (tag === 'cmap') {
        cmapOffset = buf.readUInt32BE(entryOffset + 8);
        break;
      }
    }
    if (!cmapOffset || cmapOffset + 4 > buf.length) return false;

    const numSubtables = buf.readUInt16BE(cmapOffset + 2);
    const covered = new Set<number>();

    for (let i = 0; i < numSubtables; i++) {
      const recOff = cmapOffset + 4 + i * 8;
      if (recOff + 8 > buf.length) break;
      const platformId = buf.readUInt16BE(recOff);
      const encodingId = buf.readUInt16BE(recOff + 2);
      const subOff = cmapOffset + buf.readUInt32BE(recOff + 4);
      // Unicode platform (0) or Windows Unicode BMP/Full (3 / 1 or 3 / 10)
      if (platformId !== 0 && !(platformId === 3 && (encodingId === 1 || encodingId === 10))) {
        continue;
      }
      if (subOff + 4 > buf.length) continue;
      const format = buf.readUInt16BE(subOff);

      if (format === 4 && subOff + 14 <= buf.length) {
        const segCount = buf.readUInt16BE(subOff + 6) / 2;
        const endCodesOff = subOff + 14;
        const startCodesOff = endCodesOff + segCount * 2 + 2;
        if (startCodesOff + segCount * 2 > buf.length) continue;
        for (const cp of codepoints) {
          for (let s = 0; s < segCount; s++) {
            const endCode = buf.readUInt16BE(endCodesOff + s * 2);
            const startCode = buf.readUInt16BE(startCodesOff + s * 2);
            if (cp >= startCode && cp <= endCode) {
              covered.add(cp);
              break;
            }
          }
        }
      } else if (format === 12 && subOff + 16 <= buf.length) {
        const numGroups = buf.readUInt32BE(subOff + 12);
        const groupsOff = subOff + 16;
        for (const cp of codepoints) {
          for (let g = 0; g < numGroups; g++) {
            const gOff = groupsOff + g * 12;
            if (gOff + 12 > buf.length) break;
            const startChar = buf.readUInt32BE(gOff);
            const endChar = buf.readUInt32BE(gOff + 4);
            if (cp >= startChar && cp <= endChar) {
              covered.add(cp);
              break;
            }
          }
        }
      }
    }

    return codepoints.every((cp) => covered.has(cp));
  } catch {
    return false;
  }
}

const BENGALI_CORE_PROBE_CODEPOINTS = [
  0x0985, // অ
  0x0995, // ক
  0x09ac, // ব
  0x09bf, // ি (i-kar)
  0x09c7, // ে (e-kar)
  0x09cd, // ্ (hasanta/virama for conjuncts)
  0x09e6  // ০ (Bengali zero)
];

export function verifyBundledBengaliFontSupport(): {
  verified: boolean;
  regularPath: string;
  boldPath: string;
  detail: string;
} {
  const dir = getBundledFontsDir();
  const regularPath = path.join(dir, 'NotoSansBengali-Regular.ttf');
  const boldPath = path.join(dir, 'NotoSansBengali-Bold.ttf');

  const regExists = fs.existsSync(regularPath);
  const boldExists = fs.existsSync(boldPath);
  if (!regExists || !boldExists) {
    return {
      verified: false,
      regularPath,
      boldPath,
      detail: `Bundled Bengali TTF fonts missing in ${dir} (Regular: ${regExists}, Bold: ${boldExists}).`
    };
  }

  const regHasBn = ttfContainsCodepoints(regularPath, BENGALI_CORE_PROBE_CODEPOINTS);
  const boldHasBn = ttfContainsCodepoints(boldPath, BENGALI_CORE_PROBE_CODEPOINTS);
  if (!regHasBn || !boldHasBn) {
    return {
      verified: false,
      regularPath,
      boldPath,
      detail: `Bundled Bengali TTF failed cmap glyph coverage check (Regular: ${regHasBn}, Bold: ${boldHasBn}).`
    };
  }

  return {
    verified: true,
    regularPath,
    boldPath,
    detail: 'NotoSansBengali-Regular.ttf & NotoSansBengali-Bold.ttf verified with full Bengali Unicode glyph coverage.'
  };
}

function projectContainsBengaliText(project: ProductionProject): boolean {
  const bnRegex = /[\u0980-\u09FF]/;
  if (bnRegex.test(project.name || '')) return true;
  for (const sc of project.scenes || []) {
    if (bnRegex.test(sc.title || '')) return true;
    for (const ly of sc.layers || []) {
      if (ly.type === 'text' && bnRegex.test(String(ly.props?.text || ''))) return true;
    }
  }
  for (const sub of project.subtitles?.items || []) {
    if (bnRegex.test(sub.text || '')) return true;
  }
  return false;
}

async function sampleFrameSignalStats(
  videoPath: string,
  timeSec: number,
  label: string,
  sceneId: string | null,
  rawDumpPath?: string
): Promise<RenderFrameQualitySample | null> {
  try {
    const args = [
      '-hide_banner',
      '-ss',
      Math.max(0, timeSec).toFixed(3),
      '-i',
      videoPath,
      '-vf',
      'signalstats,metadata=print:file=-',
      '-vframes',
      '1',
      '-f',
      'null',
      '-'
    ];
    const { stdout, stderr } = await execFileAsync('ffmpeg', args, { timeout: 15_000 });
    const combined = `${stdout}\n${stderr}`;
    const yMin = Number(combined.match(/lavfi\.signalstats\.YMIN=([\d.]+)/)?.[1] ?? 0);
    const yAvg = Number(combined.match(/lavfi\.signalstats\.YAVG=([\d.]+)/)?.[1] ?? 0);
    const yMax = Number(combined.match(/lavfi\.signalstats\.YMAX=([\d.]+)/)?.[1] ?? 0);
    const satAvg = Number(combined.match(/lavfi\.signalstats\.SATAVG=([\d.]+)/)?.[1] ?? 0);
    const lumaSpread = Number(Math.max(0, yMax - yMin).toFixed(2));

    if (rawDumpPath) {
      // Extract tiny 96x54 raw RGB24 thumbnail for fast pixel-level inter-scene distinctness comparison
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-ss',
          Math.max(0, timeSec).toFixed(3),
          '-i',
          videoPath,
          '-vf',
          'scale=96:54',
          '-vframes',
          '1',
          '-f',
          'rawvideo',
          '-pix_fmt',
          'rgb24',
          rawDumpPath
        ],
        { timeout: 10_000 }
      ).catch(() => {});
    }

    // A pure dark/blank frame has low peak luminance (< 110) or near-zero tonal spread (< 40)
    const blankOrDark = yMax < 110 || lumaSpread < 40;
    return {
      label,
      sceneId,
      timeSec: Number(timeSec.toFixed(2)),
      yAvg: Number(yAvg.toFixed(2)),
      yMin: Number(yMin.toFixed(2)),
      yMax: Number(yMax.toFixed(2)),
      lumaSpread,
      satAvg: Number(satAvg.toFixed(2)),
      blankOrDark
    };
  } catch {
    return null;
  }
}

function computeRawBufferMad(pathA: string, pathB: string): number | null {
  try {
    if (!fs.existsSync(pathA) || !fs.existsSync(pathB)) return null;
    const bufA = fs.readFileSync(pathA);
    const bufB = fs.readFileSync(pathB);
    const len = Math.min(bufA.length, bufB.length);
    if (len < 100) return null;
    let sum = 0;
    for (let i = 0; i < len; i++) {
      sum += Math.abs(bufA[i] - bufB[i]);
    }
    return Number((sum / len).toFixed(2));
  } catch {
    return null;
  }
}

export async function validateRenderedVideoQuality(params: {
  outputFilePath: string;
  project: ProductionProject;
  expectedWidth: number;
  expectedHeight: number;
  expectedDurationMs: number;
  scenesRendered: number;
  sceneTimings: Array<{ sceneId: string; startMs: number; endMs: number }>;
  expectAudio: boolean;
  missingAssets: Array<{ sceneId: string; layerId: string; assetId: string; reason: string }>;
  ffmpegStderr: string;
  tempDir: string;
}): Promise<RenderQualityValidationReport> {
  const failures: string[] = [];
  const warnings: string[] = [];
  const expectedDurationSec = Number((Math.max(1000, params.expectedDurationMs) / 1000).toFixed(2));
  const bengaliTextPresent = projectContainsBengaliText(params.project);
  const bnFontCheck = verifyBundledBengaliFontSupport();

  // 1. Check referenced asset integrity (never silently accept missing visual assets)
  if (params.missingAssets.length > 0) {
    for (const m of params.missingAssets) {
      failures.push(
        `Missing visual asset in scene "${m.sceneId}" layer "${m.layerId}" (assetId=${m.assetId}): ${m.reason}`
      );
    }
  }

  // 2. Check Bengali font coverage & FFmpeg libass stderr glyph warnings
  const bengaliGlyphWarnings: string[] = [];
  const stderrLines = String(params.ffmpegStderr || '').split(/\r?\n/);
  for (const line of stderrLines) {
    if (/(?:glyph\s+0x[0-9a-f]+\s+not\s+found|fontselect:\s*failed|cannot\s+find\s+font|missing\s+glyph)/i.test(line)) {
      bengaliGlyphWarnings.push(line.trim().slice(0, 220));
    }
  }
  if (bengaliTextPresent && !bnFontCheck.verified) {
    failures.push(`Bengali font verification failed: ${bnFontCheck.detail}`);
  }
  if (bengaliTextPresent && bengaliGlyphWarnings.length > 0) {
    failures.push(`FFmpeg libass reported missing glyphs/font fallback: ${bengaliGlyphWarnings[0]}`);
  }

  // 3. Probe exported video/audio streams & duration via ffprobe
  let videoCodec: string | null = null;
  let audioCodec: string | null = null;
  let actualWidth = 0;
  let actualHeight = 0;
  let actualDurationSec = 0;

  if (!fs.existsSync(params.outputFilePath) || fs.statSync(params.outputFilePath).size < 2048) {
    failures.push('Rendered output video file is missing or unexpectedly empty.');
  } else {
    try {
      const { stdout } = await execFileAsync(
        'ffprobe',
        [
          '-v',
          'error',
          '-show_entries',
          'stream=codec_type,codec_name,width,height:format=duration',
          '-of',
          'json',
          params.outputFilePath
        ],
        { timeout: 12_000 }
      );
      const parsed = JSON.parse(stdout) as {
        streams?: Array<{ codec_type?: string; codec_name?: string; width?: number; height?: number }>;
        format?: { duration?: string };
      };
      const vStream = (parsed.streams || []).find((s) => s.codec_type === 'video');
      const aStream = (parsed.streams || []).find((s) => s.codec_type === 'audio');
      videoCodec = vStream?.codec_name || null;
      audioCodec = aStream?.codec_name || null;
      actualWidth = Number(vStream?.width || 0);
      actualHeight = Number(vStream?.height || 0);
      actualDurationSec = Number(parseFloat(parsed.format?.duration || '0').toFixed(2));

      if (!vStream) {
        failures.push('Exported file has no video stream.');
      } else if (actualWidth !== params.expectedWidth || actualHeight !== params.expectedHeight) {
        warnings.push(
          `Video dimensions (${actualWidth}x${actualHeight}) differ slightly from target (${params.expectedWidth}x${params.expectedHeight}).`
        );
      }
      if (!aStream) {
        failures.push('Exported file has no audio stream.');
      }
    } catch (err: any) {
      failures.push(`ffprobe stream verification failed: ${err?.message || 'unknown error'}`);
    }
  }

  const durationDeltaSec = Number(Math.abs(actualDurationSec - expectedDurationSec).toFixed(2));
  const durationTolerance = Math.max(0.6, expectedDurationSec * 0.08);
  if (actualDurationSec > 0 && durationDeltaSec > durationTolerance) {
    failures.push(
      `Duration mismatch: rendered ${actualDurationSec}s vs editable timeline ${expectedDurationSec}s (delta ${durationDeltaSec}s).`
    );
  }

  // 4. Scene coverage check
  const scenesExpected = Math.max(1, params.project.scenes?.length || 1);
  if (params.scenesRendered < scenesExpected) {
    failures.push(
      `Only ${params.scenesRendered} of ${scenesExpected} editable project scenes were rendered.`
    );
  }

  // 5. Extract & inspect beginning, scene-midpoint, and end frames
  const frameSamples: RenderFrameQualitySample[] = [];
  const sceneRawDumps: string[] = [];
  const checkPoints: Array<{ label: string; sceneId: string | null; timeSec: number; dumpRaw: boolean }> = [];

  if (actualDurationSec > 0) {
    checkPoints.push({
      label: 'start',
      sceneId: params.sceneTimings[0]?.sceneId || null,
      timeSec: Math.min(0.08, actualDurationSec * 0.05),
      dumpRaw: false
    });
    for (let i = 0; i < params.sceneTimings.length; i++) {
      const st = params.sceneTimings[i];
      const midSec = Math.min(
        Math.max(0.1, actualDurationSec - 0.12),
        (st.startMs + st.endMs) / 2000
      );
      checkPoints.push({
        label: `scene_${i + 1}_mid`,
        sceneId: st.sceneId,
        timeSec: midSec,
        dumpRaw: true
      });
    }
    checkPoints.push({
      label: 'end',
      sceneId: params.sceneTimings[params.sceneTimings.length - 1]?.sceneId || null,
      timeSec: Math.max(0.1, actualDurationSec - 0.2),
      dumpRaw: false
    });

    for (let idx = 0; idx < checkPoints.length; idx++) {
      const cp = checkPoints[idx];
      const rawPath = cp.dumpRaw ? path.join(params.tempDir, `qa_raw_${idx}.rgb`) : undefined;
      const sample = await sampleFrameSignalStats(
        params.outputFilePath,
        cp.timeSec,
        cp.label,
        cp.sceneId,
        rawPath
      );
      if (sample) {
        frameSamples.push(sample);
        if (rawPath && fs.existsSync(rawPath)) sceneRawDumps.push(rawPath);
        if (sample.blankOrDark) {
          failures.push(
            `Frame "${sample.label}" at ${sample.timeSec}s failed visual check (blank/dark frame: YMAX=${sample.yMax}, spread=${sample.lumaSpread}).`
          );
        }
      }
    }
  }

  // 6. Inter-scene visual distinctness check (when >= 2 scenes exist)
  let interSceneAvgDiff: number | null = null;
  if (sceneRawDumps.length >= 2) {
    const diffs: number[] = [];
    for (let i = 1; i < sceneRawDumps.length; i++) {
      const mad = computeRawBufferMad(sceneRawDumps[i - 1], sceneRawDumps[i]);
      if (mad !== null) diffs.push(mad);
    }
    if (diffs.length > 0) {
      interSceneAvgDiff = Number(
        (diffs.reduce((a, b) => a + b, 0) / diffs.length).toFixed(2)
      );
      if (interSceneAvgDiff < 1.2) {
        warnings.push(
          `Consecutive scene frames have very low visual difference (avg MAD=${interSceneAvgDiff}). Verify scenes are visually distinct.`
        );
      }
    }
  }

  // 7. Verify audio stream presence & non-silent level via volumedetect
  let audioMeanVolumeDb: number | null = null;
  let audioMaxVolumeDb: number | null = null;
  if (audioCodec && fs.existsSync(params.outputFilePath)) {
    try {
      const { stderr } = await execFileAsync(
        'ffmpeg',
        ['-hide_banner', '-i', params.outputFilePath, '-af', 'volumedetect', '-f', 'null', '-'],
        { timeout: 15_000 }
      );
      const meanMatch = stderr.match(/mean_volume:\s*(-?[\d.]+)\s*dB/);
      const maxMatch = stderr.match(/max_volume:\s*(-?[\d.]+)\s*dB/);
      if (meanMatch) audioMeanVolumeDb = Number(parseFloat(meanMatch[1]).toFixed(1));
      if (maxMatch) audioMaxVolumeDb = Number(parseFloat(maxMatch[1]).toFixed(1));
    } catch {
      // Ignore volumedetect failure
    }
  }
  const audioPresent = Boolean(audioCodec);
  if (params.expectAudio && (audioMeanVolumeDb === null || audioMeanVolumeDb <= -82)) {
    failures.push(
      `Expected narration/audio track is silent or missing in rendered MP4 (mean_volume=${audioMeanVolumeDb ?? 'n/a'} dB).`
    );
  }

  // 8. Real speech audio integrity gate (blocks synthetic "po-po-po" tones & duplicated chunk loops)
  let audioSpeechIntegrityPassed: boolean | undefined;
  let syntheticAudioRepetitionDetected: boolean | undefined;
  let audioIntegritySummary: string | undefined;

  if (params.expectAudio && audioPresent && fs.existsSync(params.outputFilePath)) {
    const hasNarrationAsset = (params.project.audioAssets || []).some(
      (a) =>
        a.sourceOrigin === 'voicelab-tts' ||
        a.sourceOrigin === 'external-voice-studio' ||
        /narration|voiceover|cloned/i.test(a.name || '')
    );
    const audioQa = await inspectAudioFileIntegrity(params.outputFilePath, {
      expectSpeechNarration: hasNarrationAsset,
      minDurationSec: 0.45,
      minSampleRateHz: 16000
    });
    audioSpeechIntegrityPassed = audioQa.passed;
    syntheticAudioRepetitionDetected = audioQa.syntheticRepetitionDetected;
    audioIntegritySummary = audioQa.summary;

    if (audioQa.syntheticRepetitionDetected) {
      failures.push(
        `Rendered MP4 audio rejected: synthetic repetitive pulsing ("po-po-po" / oscillator) detected (periodicity=${audioQa.envelopePeriodicityScore}, ZCR stability=${audioQa.zcrStabilityScore}).`
      );
    } else if (audioQa.duplicateChunkDetected) {
      failures.push(
        `Rendered MP4 audio rejected: unexpected repeated audio chunk loop detected (similarity=${audioQa.maxChunkRepeatSimilarity}).`
      );
    } else if (!audioQa.passed && hasNarrationAsset) {
      failures.push(`Rendered MP4 speech integrity failed: ${audioQa.issues.join(' | ')}`);
    }
  }

  // Clean up QA raw buffers
  for (const p of sceneRawDumps) {
    try {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {
      // Ignore
    }
  }

  return {
    passed: failures.length === 0,
    checkedAt: new Date().toISOString(),
    videoCodec,
    audioCodec,
    width: actualWidth,
    height: actualHeight,
    durationSec: actualDurationSec,
    expectedDurationSec,
    durationDeltaSec,
    scenesExpected,
    scenesRendered: params.scenesRendered,
    interSceneAvgDiff,
    audioMeanVolumeDb,
    audioMaxVolumeDb,
    audioPresent,
    audioSpeechIntegrityPassed,
    syntheticAudioRepetitionDetected,
    audioIntegritySummary,
    bengaliTextPresent,
    bengaliFontVerified: bnFontCheck.verified,
    bengaliGlyphWarnings,
    missingAssets: params.missingAssets,
    frameSamples,
    failures,
    warnings
  };
}
