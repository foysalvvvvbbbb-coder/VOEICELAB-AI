import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

export interface AudioIntegrityReport {
  passed: boolean;
  isLikelyRealSpeech: boolean;
  syntheticRepetitionDetected: boolean;
  duplicateChunkDetected: boolean;
  isSilentOrEmpty: boolean;
  formatName: string | null;
  codecName: string | null;
  sampleRateHz: number | null;
  channels: number | null;
  durationSec: number;
  meanVolumeDb: number | null;
  peakVolumeDb: number | null;
  voicedFraction: number;
  envelopePeriodicityScore: number; // 0..1 (> 0.72 strongly indicates periodic sine-wave pulsing like "po-po-po")
  zcrStabilityScore: number; // 0..1 (> 0.88 indicates monotone/pure-tone oscillator rather than natural human speech)
  maxChunkRepeatSimilarity: number; // 0..1 (> 0.96 indicates stuck repeated audio chunk)
  issues: string[];
  summary: string;
}

export interface AudioIntegrityOptions {
  /** Treat audio as speech narration (enforces strict anti-sine / anti-po-po-po / anti-duplicate checks) */
  expectSpeechNarration?: boolean;
  /** Minimum acceptable duration in seconds (default: 0.45) */
  minDurationSec?: number;
  /** Minimum acceptable sample rate in Hz (default: 16000) */
  minSampleRateHz?: number;
}

async function runFfprobeAudioMeta(filePath: string): Promise<{
  formatName: string | null;
  codecName: string | null;
  sampleRateHz: number | null;
  channels: number | null;
  durationSec: number;
}> {
  const { stdout } = await execFileAsync(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'a:0',
      '-show_entries',
      'stream=codec_name,sample_rate,channels,duration:format=format_name,duration',
      '-of',
      'json',
      filePath
    ],
    { timeout: 15_000, maxBuffer: 2 * 1024 * 1024 }
  );
  const parsed = JSON.parse(stdout || '{}');
  const stream = Array.isArray(parsed.streams) ? parsed.streams[0] : null;
  const fmt = parsed.format || {};
  const durationSec = Number(stream?.duration || fmt?.duration || 0);
  const sampleRateHz = stream?.sample_rate ? Number(stream.sample_rate) : null;
  const channels = stream?.channels ? Number(stream.channels) : null;
  return {
    formatName: typeof fmt?.format_name === 'string' ? fmt.format_name : null,
    codecName: typeof stream?.codec_name === 'string' ? stream.codec_name : null,
    sampleRateHz: Number.isFinite(sampleRateHz) ? sampleRateHz : null,
    channels: Number.isFinite(channels) ? channels : null,
    durationSec: Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0
  };
}

async function decodeToMono16kPcm16(filePath: string): Promise<Int16Array> {
  const { stdout } = await execFileAsync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      filePath,
      '-ac',
      '1',
      '-ar',
      '16000',
      '-f',
      's16le',
      'pipe:1'
    ],
    {
      timeout: 25_000,
      maxBuffer: 64 * 1024 * 1024,
      encoding: 'buffer' as any
    }
  );
  const raw = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout as any);
  const sampleCount = Math.floor(raw.length / 2);
  const pcm = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    pcm[i] = raw.readInt16LE(i * 2);
  }
  return pcm;
}

/**
 * Computes normalized autocorrelation of the short-time RMS energy envelope
 * across lags corresponding to 1.5 Hz .. 6.5 Hz (period 150ms .. 660ms).
 * Synthetic "po-po-po" gated sine tones produce extremely strong periodic peaks (> 0.72),
 * whereas real human speech has irregular syllabic cadence (< 0.55).
 */
function computeEnvelopePeriodicity(rmsFrames: number[], frameRateHz: number): number {
  const n = rmsFrames.length;
  if (n < 24) return 0;

  let mean = 0;
  for (let i = 0; i < n; i++) mean += rmsFrames[i];
  mean /= n;

  const centered = new Float64Array(n);
  let energy = 0;
  for (let i = 0; i < n; i++) {
    const v = rmsFrames[i] - mean;
    centered[i] = v;
    energy += v * v;
  }
  if (energy <= 1e-9) return 0;

  // Lag window: 0.16s to 0.65s (covers 1.5 Hz - 6.25 Hz pulsing cadence including 3.2 Hz "po-po-po")
  const minLag = Math.max(3, Math.floor(0.16 * frameRateHz));
  const maxLag = Math.min(Math.floor(n / 2), Math.ceil(0.65 * frameRateHz));
  if (maxLag <= minLag) return 0;

  let peakCorr = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let dot = 0;
    let e1 = 0;
    let e2 = 0;
    const limit = n - lag;
    for (let i = 0; i < limit; i++) {
      const a = centered[i];
      const b = centered[i + lag];
      dot += a * b;
      e1 += a * a;
      e2 += b * b;
    }
    const denom = Math.sqrt(e1 * e2);
    if (denom > 1e-9) {
      const r = dot / denom;
      if (r > peakCorr) peakCorr = r;
    }
  }
  return Number(Math.max(0, Math.min(1, peakCorr)).toFixed(4));
}

/**
 * Measures how unnaturally constant the zero-crossing rate (spectral center proxy) is across voiced frames.
 * Pure or harmonic sine-wave generators have virtually constant ZCR (stability > 0.90),
 * whereas real speech alternates continuously between vowels (low ZCR) and fricatives/plosives (high ZCR).
 */
function computeZcrStability(zcrValues: number[]): number {
  if (zcrValues.length < 10) return 0;
  let mean = 0;
  for (const v of zcrValues) mean += v;
  mean /= zcrValues.length;
  if (mean <= 1e-6) return 1;

  let variance = 0;
  for (const v of zcrValues) {
    const d = v - mean;
    variance += d * d;
  }
  const std = Math.sqrt(variance / zcrValues.length);
  const cv = std / mean; // coefficient of variation: real speech typically > 0.35, sine wave < 0.06
  const stability = Math.max(0, Math.min(1, 1 - cv));
  return Number(stability.toFixed(4));
}

/**
 * Detects unexpectedly duplicated audio chunks (e.g., broken concatenation or stuck TTS decoding loop)
 * by comparing non-overlapping 0.6s normalized RMS+ZCR feature windows across the clip.
 */
function detectDuplicateChunkSimilarity(pcm: Int16Array, sampleRate: number): number {
  const winSamples = Math.floor(sampleRate * 0.6);
  const subBins = 24;
  const binLen = Math.floor(winSamples / subBins);
  if (pcm.length < winSamples * 3 || binLen < 16) return 0;

  const numWindows = Math.min(40, Math.floor(pcm.length / winSamples));
  const signatures: Float64Array[] = [];

  for (let w = 0; w < numWindows; w++) {
    const base = w * winSamples;
    const vec = new Float64Array(subBins * 2);
    let totalEnergy = 0;
    for (let b = 0; b < subBins; b++) {
      const start = base + b * binLen;
      let sumSq = 0;
      let zc = 0;
      for (let i = 1; i < binLen; i++) {
        const cur = pcm[start + i];
        const prev = pcm[start + i - 1];
        sumSq += cur * cur;
        if ((cur >= 0 && prev < 0) || (cur < 0 && prev >= 0)) zc++;
      }
      const rms = Math.sqrt(sumSq / binLen) / 32768;
      vec[b] = rms;
      vec[subBins + b] = zc / binLen;
      totalEnergy += rms;
    }
    // Skip silent windows
    if (totalEnergy / subBins < 0.008) continue;
    signatures.push(vec);
  }

  if (signatures.length < 3) return 0;

  let maxSim = 0;
  let identicalPairCount = 0;
  for (let i = 0; i < signatures.length; i++) {
    for (let j = i + 1; j < signatures.length; j++) {
      const a = signatures[i];
      const b = signatures[j];
      let dot = 0;
      let na = 0;
      let nb = 0;
      for (let k = 0; k < a.length; k++) {
        dot += a[k] * b[k];
        na += a[k] * a[k];
        nb += b[k] * b[k];
      }
      const denom = Math.sqrt(na * nb);
      if (denom > 1e-9) {
        const sim = dot / denom;
        if (sim > maxSim) maxSim = sim;
        if (sim > 0.992) identicalPairCount++;
      }
    }
  }

  // Require either near-exact raw copy or repeated identical signature pairs
  if (identicalPairCount >= 2) {
    return Number(Math.max(maxSim, 0.985).toFixed(4));
  }
  return Number(maxSim.toFixed(4));
}

/**
 * Inspects an audio file on disk for structural validity, sample rate, duration,
 * volume, synthetic periodic pulsing ("po-po-po" defect), monotone oscillator tones,
 * and unexpected repeated audio chunks.
 */
export async function inspectAudioFileIntegrity(
  filePath: string,
  options: AudioIntegrityOptions = {}
): Promise<AudioIntegrityReport> {
  const expectSpeech = options.expectSpeechNarration !== false;
  const minDurationSec = options.minDurationSec ?? 0.45;
  const minSampleRateHz = options.minSampleRateHz ?? 16000;
  const issues: string[] = [];

  if (!filePath || !fs.existsSync(filePath)) {
    return {
      passed: false,
      isLikelyRealSpeech: false,
      syntheticRepetitionDetected: false,
      duplicateChunkDetected: false,
      isSilentOrEmpty: true,
      formatName: null,
      codecName: null,
      sampleRateHz: null,
      channels: null,
      durationSec: 0,
      meanVolumeDb: null,
      peakVolumeDb: null,
      voicedFraction: 0,
      envelopePeriodicityScore: 0,
      zcrStabilityScore: 0,
      maxChunkRepeatSimilarity: 0,
      issues: ['Audio file does not exist on disk.'],
      summary: 'Audio integrity failed: file missing.'
    };
  }

  const stat = fs.statSync(filePath);
  if (stat.size < 512) {
    return {
      passed: false,
      isLikelyRealSpeech: false,
      syntheticRepetitionDetected: false,
      duplicateChunkDetected: false,
      isSilentOrEmpty: true,
      formatName: null,
      codecName: null,
      sampleRateHz: null,
      channels: null,
      durationSec: 0,
      meanVolumeDb: null,
      peakVolumeDb: null,
      voicedFraction: 0,
      envelopePeriodicityScore: 0,
      zcrStabilityScore: 0,
      maxChunkRepeatSimilarity: 0,
      issues: [`Audio file is too small (${stat.size} bytes) to contain valid audio.`],
      summary: 'Audio integrity failed: file truncated or empty.'
    };
  }

  let meta: Awaited<ReturnType<typeof runFfprobeAudioMeta>>;
  try {
    meta = await runFfprobeAudioMeta(filePath);
  } catch (err: any) {
    return {
      passed: false,
      isLikelyRealSpeech: false,
      syntheticRepetitionDetected: false,
      duplicateChunkDetected: false,
      isSilentOrEmpty: true,
      formatName: null,
      codecName: null,
      sampleRateHz: null,
      channels: null,
      durationSec: 0,
      meanVolumeDb: null,
      peakVolumeDb: null,
      voicedFraction: 0,
      envelopePeriodicityScore: 0,
      zcrStabilityScore: 0,
      maxChunkRepeatSimilarity: 0,
      issues: [`FFprobe failed to decode audio stream: ${err?.message || 'corrupted header'}`],
      summary: 'Audio integrity failed: unreadable audio stream.'
    };
  }

  if (!meta.codecName) {
    issues.push('No decodable audio stream found.');
  }
  if (!meta.sampleRateHz || meta.sampleRateHz < minSampleRateHz) {
    issues.push(
      `Sample rate (${meta.sampleRateHz || 0} Hz) is below minimum threshold (${minSampleRateHz} Hz).`
    );
  }
  if (!meta.channels || meta.channels < 1 || meta.channels > 2) {
    issues.push(`Unsupported channel count: ${meta.channels || 0}.`);
  }
  if (meta.durationSec < minDurationSec) {
    issues.push(
      `Audio duration (${meta.durationSec.toFixed(2)}s) is shorter than minimum (${minDurationSec}s).`
    );
  }

  let pcm: Int16Array;
  try {
    pcm = await decodeToMono16kPcm16(filePath);
  } catch (err: any) {
    return {
      passed: false,
      isLikelyRealSpeech: false,
      syntheticRepetitionDetected: false,
      duplicateChunkDetected: false,
      isSilentOrEmpty: true,
      ...meta,
      meanVolumeDb: null,
      peakVolumeDb: null,
      voicedFraction: 0,
      envelopePeriodicityScore: 0,
      zcrStabilityScore: 0,
      maxChunkRepeatSimilarity: 0,
      issues: [...issues, `FFmpeg PCM decode failed: ${err?.message || 'invalid audio payload'}`],
      summary: 'Audio integrity failed: PCM decoding error.'
    };
  }

  if (pcm.length < 1600) {
    issues.push('Decoded PCM audio contains too few samples.');
  }

  // Compute global RMS/Peak dB and 25ms frame RMS + ZCR
  const sampleRate = 16000;
  const frameLen = 400; // 25ms -> 40 frames/sec
  const frameRateHz = sampleRate / frameLen;
  let globalSumSq = 0;
  let globalPeak = 0;

  for (let i = 0; i < pcm.length; i++) {
    const norm = pcm[i] / 32768;
    const abs = Math.abs(norm);
    if (abs > globalPeak) globalPeak = abs;
    globalSumSq += norm * norm;
  }

  const globalRms = Math.sqrt(globalSumSq / Math.max(1, pcm.length));
  const meanVolumeDb = globalRms > 1e-8 ? Number((20 * Math.log10(globalRms)).toFixed(1)) : -96;
  const peakVolumeDb = globalPeak > 1e-8 ? Number((20 * Math.log10(globalPeak)).toFixed(1)) : -96;

  const rmsFrames: number[] = [];
  const voicedZcrValues: number[] = [];
  let voicedCount = 0;
  const totalFrames = Math.floor(pcm.length / frameLen);

  for (let f = 0; f < totalFrames; f++) {
    const start = f * frameLen;
    let sumSq = 0;
    let zc = 0;
    for (let i = 1; i < frameLen; i++) {
      const cur = pcm[start + i];
      const prev = pcm[start + i - 1];
      const norm = cur / 32768;
      sumSq += norm * norm;
      if ((cur >= 0 && prev < 0) || (cur < 0 && prev >= 0)) zc++;
    }
    const rms = Math.sqrt(sumSq / frameLen);
    rmsFrames.push(rms);
    if (rms > 0.012) {
      voicedCount++;
      voicedZcrValues.push(zc / frameLen);
    }
  }

  const voicedFraction =
    totalFrames > 0 ? Number((voicedCount / totalFrames).toFixed(3)) : 0;
  const isSilentOrEmpty = meanVolumeDb < -50 || peakVolumeDb < -36 || voicedFraction < 0.05;
  if (isSilentOrEmpty) {
    issues.push(
      `Audio is silent or nearly empty (mean ${meanVolumeDb} dB, peak ${peakVolumeDb} dB, voiced ${Math.round(voicedFraction * 100)}%).`
    );
  }

  const envelopePeriodicityScore = computeEnvelopePeriodicity(rmsFrames, frameRateHz);
  const zcrStabilityScore = computeZcrStability(voicedZcrValues);
  const maxChunkRepeatSimilarity = detectDuplicateChunkSimilarity(pcm, sampleRate);

  // Detect synthetic "po-po-po" gated oscillator tones:
  // Either very high periodic envelope (> 0.72) combined with unnatural ZCR stability (> 0.78),
  // OR extreme pure-tone ZCR stability (> 0.91) across a long speech clip.
  const syntheticRepetitionDetected =
    expectSpeech &&
    !isSilentOrEmpty &&
    ((envelopePeriodicityScore >= 0.68 && zcrStabilityScore >= 0.76) ||
      (zcrStabilityScore >= 0.91 && meta.durationSec >= 1.2) ||
      (envelopePeriodicityScore >= 0.84 && meta.durationSec >= 1.5));

  if (syntheticRepetitionDetected) {
    issues.push(
      `Synthetic repetitive audio pattern detected ("po-po-po" / monotone oscillator: envelope periodicity ${envelopePeriodicityScore}, ZCR stability ${zcrStabilityScore}). Rejected as non-speech placeholder.`
    );
  }

  // Detect stuck repeated chunk loops in speech narration
  const duplicateChunkDetected =
    expectSpeech &&
    !isSilentOrEmpty &&
    !syntheticRepetitionDetected &&
    meta.durationSec >= 2.4 &&
    maxChunkRepeatSimilarity >= 0.985;

  if (duplicateChunkDetected) {
    issues.push(
      `Unexpected repeated audio chunk loop detected (max chunk similarity ${maxChunkRepeatSimilarity}).`
    );
  }

  const isLikelyRealSpeech =
    !isSilentOrEmpty &&
    !syntheticRepetitionDetected &&
    !duplicateChunkDetected &&
    voicedFraction >= 0.12 &&
    meta.durationSec >= minDurationSec;

  const passed = issues.length === 0 && (!expectSpeech || isLikelyRealSpeech);

  return {
    passed,
    isLikelyRealSpeech,
    syntheticRepetitionDetected,
    duplicateChunkDetected,
    isSilentOrEmpty,
    formatName: meta.formatName,
    codecName: meta.codecName,
    sampleRateHz: meta.sampleRateHz,
    channels: meta.channels,
    durationSec: Number(meta.durationSec.toFixed(2)),
    meanVolumeDb,
    peakVolumeDb,
    voicedFraction,
    envelopePeriodicityScore,
    zcrStabilityScore,
    maxChunkRepeatSimilarity,
    issues,
    summary: passed
      ? `Verified audio integrity (${meta.codecName}, ${meta.sampleRateHz}Hz, ${meta.durationSec.toFixed(2)}s, ${meanVolumeDb} dB, real speech confirmed).`
      : `Audio integrity check FAILED: ${issues.join(' | ')}`
  };
}

/**
 * Convenience wrapper to inspect an in-memory audio buffer by writing to a secure temp file.
 */
export async function inspectAudioBufferIntegrity(
  buffer: Buffer,
  ext: '.wav' | '.mp3' | '.ogg' | '.flac' | '.m4a' = '.wav',
  options: AudioIntegrityOptions = {}
): Promise<AudioIntegrityReport> {
  const tmpFile = path.join(
    os.tmpdir(),
    `voicelab_audio_qa_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`
  );
  try {
    await fs.promises.writeFile(tmpFile, buffer);
    return await inspectAudioFileIntegrity(tmpFile, options);
  } finally {
    await fs.promises.unlink(tmpFile).catch(() => {});
  }
}
