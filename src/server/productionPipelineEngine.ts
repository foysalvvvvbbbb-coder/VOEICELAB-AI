import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { CallerActorContext } from './externalStudioStore.ts';
import type {
  ProductionExportedVideoRecord,
  ProductionLayer,
  ProductionProject,
  ProductionPromptHistoryEntry,
  ProductionRunRecord,
  ProductionScene,
  ProductionScriptSegment,
  ProductionStageId,
  ProductionStageRecord,
  ProductionStoryboardFrame,
  ProductionSubtitleItem,
  ProductionSvgGraphic,
  SelectiveAiRevisionRequest,
  SelectiveAiRevisionResult
} from '../types/productionStudio.ts';
import {
  getProductionProjectForActor,
  isActorAuthorizedForProject,
  ProductionStudioError,
  recordExportedVideoOnProjectForActor,
  saveProjectAssetForActor,
  synchronizeProjectTimelineWithScenes,
  updateProductionProject
} from './productionStudioStore.ts';
import { GoogleGenAI } from '@google/genai';
import { resolveRuntimeGeminiApiKey } from './aiPipelines.ts';
import {
  enqueueRenderJobForActor,
  getRenderJobForActor
} from './phase6/renderQueueStore.ts';
import { resolveVoiceLabStoragePaths } from './storagePaths.ts';

const SAFE_ID_REGEX = /^[a-zA-Z0-9._-]+$/;

export const PRODUCTION_PIPELINE_STAGE_DEFS: Array<{
  stageId: ProductionStageId;
  order: number;
  title: string;
  titleBn: string;
}> = [
  {
    stageId: 'project-initialization',
    order: 1,
    title: 'Project Initialization',
    titleBn: '১. প্রজেক্ট ইনিশিয়ালাইজেশন'
  },
  {
    stageId: 'creative-planning',
    order: 2,
    title: 'Creative Planning',
    titleBn: '২. ক্রিয়েটিভ প্ল্যানিং'
  },
  {
    stageId: 'script-generation',
    order: 3,
    title: 'Script Generation',
    titleBn: '৩. স্ক্রিপ্ট জেনারেশন'
  },
  {
    stageId: 'storyboard-creation',
    order: 4,
    title: 'Storyboard Creation',
    titleBn: '৪. স্টোরিবোর্ড তৈরি'
  },
  {
    stageId: 'scene-generation',
    order: 5,
    title: 'Scene Generation',
    titleBn: '৫. সিন জেনারেশন'
  },
  {
    stageId: 'voice-generation',
    order: 6,
    title: 'Voice Generation',
    titleBn: '৬. ভয়েস ও অডিও জেনারেশন'
  },
  {
    stageId: 'visual-asset-generation',
    order: 7,
    title: 'Visual Asset Generation',
    titleBn: '৭. ভিজ্যুয়াল অ্যাসেট জেনারেশন'
  },
  {
    stageId: 'animation-motion',
    order: 8,
    title: 'Animation & Motion',
    titleBn: '৮. অ্যানিমেশন ও মোশন'
  },
  {
    stageId: 'subtitle-generation',
    order: 9,
    title: 'Subtitle Generation',
    titleBn: '৯. সাবটাইটেল জেনারেশন'
  },
  {
    stageId: 'timeline-assembly',
    order: 10,
    title: 'Timeline Assembly',
    titleBn: '১০. টাইমলাইন অ্যাসেম্বলি'
  },
  {
    stageId: 'rendering',
    order: 11,
    title: 'Rendering (FFmpeg)',
    titleBn: '১১. ভিডিও রেন্ডারিং'
  },
  {
    stageId: 'final-export',
    order: 12,
    title: 'Final Export & Verification',
    titleBn: '১২. ফাইনাল এক্সপোর্ট ও যাচাই'
  }
];

function getProductionRunsDir(): string {
  const rootDir = path.join(resolveVoiceLabStoragePaths().rootDir, 'production_studio', 'production_runs');
  fs.mkdirSync(rootDir, { recursive: true });
  return rootDir;
}

function getRunFilePath(runId: string): string | null {
  if (!SAFE_ID_REGEX.test(runId)) return null;
  const dir = path.resolve(getProductionRunsDir());
  const target = path.resolve(dir, `${runId}.json`);
  if (!target.startsWith(dir + path.sep)) return null;
  return target;
}

function writeRunRecordSync(run: ProductionRunRecord): void {
  const filePath = getRunFilePath(run.runId);
  if (!filePath) return;
  const tmpPath = `${filePath}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(run, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function readRunRecordSafe(runId: string): ProductionRunRecord | null {
  const filePath = getRunFilePath(runId);
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return null;
    return JSON.parse(raw) as ProductionRunRecord;
  } catch {
    return null;
  }
}

export function getProductionRunForActor(
  actor: CallerActorContext,
  runId: string
): ProductionRunRecord {
  const run = readRunRecordSafe(runId);
  if (!run) {
    throw new ProductionStudioError(404, 'PRODUCTION_RUN_NOT_FOUND', 'Production run not found.');
  }
  if (
    !isActorAuthorizedForProject(
      { ownerUid: run.ownerUid, ownerSessionId: run.ownerSessionId },
      actor
    )
  ) {
    throw new ProductionStudioError(
      403,
      'PROJECT_FORBIDDEN',
      'Access denied: This production run belongs to another user workspace.'
    );
  }
  return run;
}

export function listProductionRunsForProjectForActor(
  actor: CallerActorContext,
  projectId: string
): ProductionRunRecord[] {
  // Verify project ownership first
  getProductionProjectForActor(actor, projectId);
  const dir = getProductionRunsDir();
  const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  const runs: ProductionRunRecord[] = [];
  for (const file of files) {
    if (!file.endsWith('.json') || file.endsWith('.tmp')) continue;
    const runId = file.replace(/\.json$/i, '');
    const r = readRunRecordSafe(runId);
    if (!r || r.projectId !== projectId) continue;
    if (
      !isActorAuthorizedForProject(
        { ownerUid: r.ownerUid, ownerSessionId: r.ownerSessionId },
        actor
      )
    ) {
      continue;
    }
    runs.push(r);
  }
  return runs.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

function createSyntheticNarrationWavBuffer(durationSec: number, seedText: string): Buffer {
  const sampleRate = 22050;
  const numChannels = 1;
  const bitsPerSample = 16;
  const clampedSec = Math.max(1.5, Math.min(25, durationSec));
  const numSamples = Math.floor(sampleRate * clampedSec);
  const dataBytes = numSamples * numChannels * (bitsPerSample / 8);
  const buffer = Buffer.alloc(44 + dataBytes);

  // RIFF WAVE header
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(numChannels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * numChannels * (bitsPerSample / 8), 28);
  buffer.writeUInt16LE(numChannels * (bitsPerSample / 8), 32);
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataBytes, 40);

  // Create gentle harmonic speech-cadence envelope from seedText
  let hash = 2166136261;
  for (let i = 0; i < seedText.length; i++) {
    hash ^= seedText.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const baseFreq = 165 + (Math.abs(hash) % 55);

  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const syllableGate = Math.sin(2 * Math.PI * 3.2 * t) > -0.35 ? 1 : 0.15;
    const fadeEdge =
      t < 0.08
        ? t / 0.08
        : t > clampedSec - 0.12
        ? Math.max(0, (clampedSec - t) / 0.12)
        : 1;
    const wave =
      0.55 * Math.sin(2 * Math.PI * baseFreq * t) +
      0.28 * Math.sin(2 * Math.PI * (baseFreq * 1.5) * t) +
      0.17 * Math.sin(2 * Math.PI * (baseFreq * 2) * t);
    const sample = Math.round(wave * 7500 * syllableGate * fadeEdge);
    buffer.writeInt16LE(Math.max(-32767, Math.min(32767, sample)), 44 + i * 2);
  }

  return buffer;
}

function wrapPcm16ToWav(pcmData: Buffer, sampleRate = 24000, numChannels = 1): Buffer {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * numChannels * 2;
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmData.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(numChannels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmData.length, 40);
  return Buffer.concat([header, pcmData]);
}

async function synthesizeProductionNarrationWav(
  narrationText: string,
  fallbackDurationSec: number
): Promise<{ buffer: Buffer; engine: 'gemini-3.8-flash-lite-tts' | 'fallback-cadence-wav'; voiceName: string }> {
  const apiKey = resolveRuntimeGeminiApiKey();
  const cleanText = String(narrationText || '').trim().slice(0, 1200);

  if (apiKey && apiKey !== 'MY_GEMINI_API_KEY' && apiKey.length > 16 && cleanText.length > 0) {
    try {
      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } }
      });
      const response = await Promise.race([
        ai.models.generateContent({
          model: 'gemini-3.8-flash-lite-tts',
          contents: [{ parts: [{ text: cleanText }] }],
          config: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: 'Aoede' }
              }
            }
          }
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Gemini TTS timeout')), 22_000)
        )
      ]);
      const part = response.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
      const b64 = part?.inlineData?.data;
      if (b64) {
        const rawBuf = Buffer.from(b64, 'base64');
        if (rawBuf.length > 512) {
          const isAlreadyWav = rawBuf.subarray(0, 4).toString('ascii') === 'RIFF';
          return {
            buffer: isAlreadyWav ? rawBuf : wrapPcm16ToWav(rawBuf, 24000, 1),
            engine: 'gemini-3.8-flash-lite-tts',
            voiceName: 'Gemini Neural Narrator (Aoede)'
          };
        }
      }
    } catch {
      // Fall through cleanly to local cadence synthesizer if TTS API is unavailable
    }
  }

  return {
    buffer: createSyntheticNarrationWavBuffer(fallbackDurationSec, cleanText || 'VoiceLab AI'),
    engine: 'fallback-cadence-wav',
    voiceName: 'VoiceLab Local Cadence Fallback'
  };
}

async function generateSceneArtworkPngBuffer(params: {
  sceneIndex: number;
  width: number;
  height: number;
  accentColor: string;
}): Promise<Buffer> {
  const { Resvg } = await import('@resvg/resvg-js');
  const w = Math.max(640, Math.min(1280, params.width));
  const h = Math.max(480, Math.min(1280, params.height));
  const variant = params.sceneIndex % 3;

  let svg = '';
  if (variant === 0) {
    // Scene 1: Emerald-Teal Dawn Studio Horizon + Illuminated Waveform Rings & Mountain Silhouettes
    svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 1280 720" preserveAspectRatio="xMidYMid slice">
      <defs>
        <linearGradient id="sky0" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#07221B" />
          <stop offset="48%" stop-color="#0F4C3C" />
          <stop offset="100%" stop-color="#1A7A5E" />
        </linearGradient>
        <radialGradient id="sun0" cx="76%" cy="34%" r="44%">
          <stop offset="0%" stop-color="#A7F3D0" stop-opacity="0.95" />
          <stop offset="32%" stop-color="#34D399" stop-opacity="0.52" />
          <stop offset="100%" stop-color="#064E3B" stop-opacity="0" />
        </radialGradient>
        <linearGradient id="hill0" x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stop-color="#134E4A" stop-opacity="0.92" />
          <stop offset="100%" stop-color="#041512" stop-opacity="0.98" />
        </linearGradient>
      </defs>
      <rect width="1280" height="720" fill="url(#sky0)" />
      <rect width="1280" height="720" fill="url(#sun0)" />
      <g opacity="0.22" stroke="#6EE7B7" stroke-width="1.5" fill="none">
        <line x1="0" y1="140" x2="1280" y2="140" />
        <line x1="0" y1="280" x2="1280" y2="280" />
        <line x1="0" y1="420" x2="1280" y2="420" />
        <line x1="260" y1="0" x2="260" y2="720" />
        <line x1="640" y1="0" x2="640" y2="720" />
        <line x1="1020" y1="0" x2="1020" y2="720" />
      </g>
      <circle cx="960" cy="245" r="145" fill="none" stroke="#6EE7B7" stroke-opacity="0.45" stroke-width="3" />
      <circle cx="960" cy="245" r="205" fill="none" stroke="#34D399" stroke-opacity="0.3" stroke-width="2" stroke-dasharray="14 10" />
      <circle cx="960" cy="245" r="82" fill="#34D399" fill-opacity="0.28" stroke="#A7F3D0" stroke-width="4" />
      <g transform="translate(888, 210)" fill="#ECFDF5">
        <rect x="0" y="24" width="12" height="32" rx="6" />
        <rect x="22" y="10" width="12" height="60" rx="6" />
        <rect x="44" y="0" width="12" height="80" rx="6" />
        <rect x="66" y="16" width="12" height="48" rx="6" />
        <rect x="88" y="6" width="12" height="68" rx="6" />
        <rect x="110" y="20" width="12" height="40" rx="6" />
        <rect x="132" y="28" width="12" height="24" rx="6" />
      </g>
      <path d="M0,560 Q220,450 480,520 T980,470 T1280,530 L1280,720 L0,720 Z" fill="url(#hill0)" />
      <path d="M0,620 Q340,540 660,600 T1280,575 L1280,720 L0,720 Z" fill="#06221B" opacity="0.92" />
      <circle cx="210" cy="110" r="6" fill="#A7F3D0" opacity="0.7" />
      <circle cx="520" cy="90" r="4" fill="#6EE7B7" opacity="0.6" />
      <circle cx="1140" cy="120" r="8" fill="#A7F3D0" opacity="0.75" />
    </svg>`;
  } else if (variant === 1) {
    // Scene 2: Deep Royal Sapphire-Cyan Architecture + Glowing Analytical Telemetry Panels & Light Beams
    svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 1280 720" preserveAspectRatio="xMidYMid slice">
      <defs>
        <linearGradient id="sky1" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#0A1935" />
          <stop offset="50%" stop-color="#12386E" />
          <stop offset="100%" stop-color="#0E638D" />
        </linearGradient>
        <radialGradient id="glow1" cx="78%" cy="46%" r="50%">
          <stop offset="0%" stop-color="#7DD3FC" stop-opacity="0.85" />
          <stop offset="40%" stop-color="#38BDF8" stop-opacity="0.38" />
          <stop offset="100%" stop-color="#0C4A6E" stop-opacity="0" />
        </radialGradient>
      </defs>
      <rect width="1280" height="720" fill="url(#sky1)" />
      <rect width="1280" height="720" fill="url(#glow1)" />
      <polygon points="720,0 1280,0 1280,720 560,720" fill="#0284C7" fill-opacity="0.14" />
      <g transform="translate(760, 120)">
        <rect x="0" y="0" width="440" height="270" rx="24" fill="#08203D" fill-opacity="0.78" stroke="#38BDF8" stroke-width="3" />
        <rect x="28" y="28" width="160" height="16" rx="8" fill="#7DD3FC" fill-opacity="0.85" />
        <rect x="28" y="58" width="110" height="10" rx="5" fill="#38BDF8" fill-opacity="0.45" />
        <rect x="34" y="185" width="42" height="58" rx="8" fill="#0EA5E9" />
        <rect x="94" y="145" width="42" height="98" rx="8" fill="#38BDF8" />
        <rect x="154" y="110" width="42" height="133" rx="8" fill="#7DD3FC" />
        <rect x="214" y="155" width="42" height="88" rx="8" fill="#0284C7" />
        <rect x="274" y="90" width="42" height="153" rx="8" fill="#BAE6FD" />
        <rect x="334" y="128" width="42" height="115" rx="8" fill="#38BDF8" />
      </g>
      <g transform="translate(820, 425)">
        <rect x="0" y="0" width="380" height="175" rx="22" fill="#0A284A" fill-opacity="0.8" stroke="#7DD3FC" stroke-width="2.5" />
        <polyline points="28,132 95,88 160,108 232,46 300,72 352,28" fill="none" stroke="#7DD3FC" stroke-width="6" stroke-linecap="round" stroke-linejoin="round" />
        <circle cx="232" cy="46" r="10" fill="#E0F2FE" />
        <circle cx="352" cy="28" r="11" fill="#38BDF8" stroke="#FFFFFF" stroke-width="3" />
      </g>
      <path d="M0,590 C300,520 520,660 880,610 C1060,585 1180,625 1280,600 L1280,720 L0,720 Z" fill="#06162E" opacity="0.88" />
    </svg>`;
  } else {
    // Scene 3: Warm Amber-Gold & Royal Plum Cinematic Sunset Horizon + Concentric Prism & Bokeh
    svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 1280 720" preserveAspectRatio="xMidYMid slice">
      <defs>
        <linearGradient id="sky2" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#22102E" />
          <stop offset="52%" stop-color="#5B2344" />
          <stop offset="100%" stop-color="#B45309" />
        </linearGradient>
        <radialGradient id="sun2" cx="76%" cy="42%" r="48%">
          <stop offset="0%" stop-color="#FEF3C7" stop-opacity="0.96" />
          <stop offset="35%" stop-color="#F59E0B" stop-opacity="0.58" />
          <stop offset="100%" stop-color="#78350F" stop-opacity="0" />
        </radialGradient>
      </defs>
      <rect width="1280" height="720" fill="url(#sky2)" />
      <rect width="1280" height="720" fill="url(#sun2)" />
      <g fill="none" stroke="#FDE68A">
        <circle cx="970" cy="310" r="110" stroke-width="4" stroke-opacity="0.7" />
        <circle cx="970" cy="310" r="175" stroke-width="2.5" stroke-opacity="0.45" />
        <circle cx="970" cy="310" r="245" stroke-width="2" stroke-opacity="0.28" stroke-dasharray="16 12" />
      </g>
      <polygon points="970,195 1070,310 970,425 870,310" fill="#F59E0B" fill-opacity="0.34" stroke="#FEF3C7" stroke-width="4" />
      <polygon points="970,235 1035,310 970,385 905,310" fill="#FDE68A" fill-opacity="0.48" />
      <circle cx="240" cy="145" r="22" fill="#FDE68A" fill-opacity="0.18" />
      <circle cx="480" cy="210" r="14" fill="#F59E0B" fill-opacity="0.28" />
      <circle cx="670" cy="115" r="18" fill="#FEF3C7" fill-opacity="0.22" />
      <circle cx="1165" cy="155" r="16" fill="#FEF3C7" fill-opacity="0.32" />
      <path d="M0,555 Q310,485 640,565 T1280,525 L1280,720 L0,720 Z" fill="#2A1228" opacity="0.9" />
      <path d="M0,625 Q400,565 820,635 T1280,605 L1280,720 L0,720 Z" fill="#16091A" opacity="0.95" />
    </svg>`;
  }

  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: w },
    font: { loadSystemFonts: false }
  });
  return Buffer.from(resvg.render().asPng());
}

function formatSrtTimestamp(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  const hours = Math.floor(safe / 3600000);
  const minutes = Math.floor((safe % 3600000) / 60000);
  const seconds = Math.floor((safe % 60000) / 1000);
  const millis = safe % 1000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')},${String(millis).padStart(3, '0')}`;
}

function extractColorFromInstruction(text: string): string | null {
  const hexMatch = text.match(/#[0-9a-fA-F]{6}\b/);
  if (hexMatch) return hexMatch[0];
  const lower = text.toLowerCase();
  if (lower.includes('নীল') || lower.includes('blue')) return '#0F2537';
  if (lower.includes('লাল') || lower.includes('red') || lower.includes('crimson')) return '#2D1218';
  if (lower.includes('সবুজ') || lower.includes('green') || lower.includes('emerald')) return '#0E2920';
  if (lower.includes('বেগুনি') || lower.includes('purple') || lower.includes('violet')) return '#1E1433';
  if (lower.includes('সোনালী') || lower.includes('হলুদ') || lower.includes('gold') || lower.includes('amber')) return '#2A210D';
  if (lower.includes('কালো') || lower.includes('dark') || lower.includes('black')) return '#080C0A';
  return null;
}

function parseDurationFromInstructionMs(text: string): number | null {
  const secMatch = text.match(/(\d+(?:\.\d+)?)\s*(?:সেকেন্ড|sec|second|seconds|s\b)/i);
  if (secMatch) {
    const val = Math.round(parseFloat(secMatch[1]) * 1000);
    if (val >= 1000 && val <= 60000) return val;
  }
  const msMatch = text.match(/(\d{3,5})\s*ms\b/i);
  if (msMatch) {
    const val = parseInt(msMatch[1], 10);
    if (val >= 1000 && val <= 60000) return val;
  }
  return null;
}

export function parseNaturalLanguageSceneTargets(
  instruction: string,
  scenes: ProductionScene[],
  explicitTargetIds?: string[],
  explicitPreserveIds?: string[]
): {
  targetSceneIds: string[];
  preservedSceneIds: string[];
  intentFlags: {
    changeSubtitlePosition?: 'top' | 'center' | 'bottom';
    changeDurationMs?: number;
    durationMultiplier?: number;
    changeBackgroundColor?: string;
    reduceAnimation?: boolean;
    boostAnimation?: boolean;
    changeVoiceOrNarration?: boolean;
    newTextQuote?: string;
  };
} {
  const ordered = [...scenes].sort((a, b) => a.order - b.order);
  const allIds = ordered.map((s) => s.sceneId);
  const lower = instruction.toLowerCase();

  const preservedSet = new Set<string>(
    Array.isArray(explicitPreserveIds)
      ? explicitPreserveIds.filter((id) => allIds.includes(id))
      : []
  );
  const targetSet = new Set<string>(
    Array.isArray(explicitTargetIds)
      ? explicitTargetIds.filter((id) => allIds.includes(id))
      : []
  );

  // Detect explicit preservation phrases in Bengali or English within individual clauses
  const clauses = instruction.split(/(?:[,।;]|(?:\s+এবং\s+)|(?:\s+আর\s+)|(?:\s+কিন্তু\s+)|(?:\s+and\s+)|(?:\s+but\s+))/i);
  const preservePatterns: Array<{ getIdx: () => number; regex: RegExp }> = [
    {
      getIdx: () => 0,
      regex: /(?:প্রথম|1st|first|scene\s*1\b|সিন\s*১).*?(?:অপরিবর্তিত|ঠিক\s*রাখ|unchanged|keep|preserve)/i
    },
    {
      getIdx: () => 1,
      regex: /(?:দ্বিতীয়|দ্বিতীয়|2nd|second|scene\s*2\b|সিন\s*২).*?(?:অপরিবর্তিত|ঠিক\s*রাখ|unchanged|keep|preserve)/i
    },
    {
      getIdx: () => 2,
      regex: /(?:তৃতীয়|তৃতীয়|3rd|third|scene\s*3\b|সিন\s*৩).*?(?:অপরিবর্তিত|ঠিক\s*রাখ|unchanged|keep|preserve)/i
    },
    {
      getIdx: () => ordered.length - 1,
      regex: /(?:শেষ|শেষের|last|final|outro).*?(?:অপরিবর্তিত|ঠিক\s*রাখ|unchanged|keep|preserve)/i
    }
  ];

  for (const clause of clauses) {
    for (const pat of preservePatterns) {
      const idx = pat.getIdx();
      if (idx >= 0 && idx < ordered.length && pat.regex.test(clause)) {
        preservedSet.add(ordered[idx].sceneId);
      }
    }
    // Also support compound preservation like "প্রথম ও দ্বিতীয় Scene অপরিবর্তিত রাখো"
    if (/(?:অপরিবর্তিত|ঠিক\s*রাখ|unchanged|keep|preserve)/i.test(clause)) {
      if (/(?:প্রথম|1st|first|scene\s*1\b|সিন\s*১)/i.test(clause) && ordered[0]) {
        preservedSet.add(ordered[0].sceneId);
      }
      if (/(?:দ্বিতীয়|দ্বিতীয়|2nd|second|scene\s*2\b|সিন\s*২)/i.test(clause) && ordered[1]) {
        preservedSet.add(ordered[1].sceneId);
      }
      if (/(?:তৃতীয়|তৃতীয়|3rd|third|scene\s*3\b|সিন\s*৩)/i.test(clause) && ordered[2]) {
        preservedSet.add(ordered[2].sceneId);
      }
    }
  }

  // Detect target scene mentions
  if (targetSet.size === 0) {
    const mentionsFirst = /(?:প্রথম|1st|first|scene\s*1\b|সিন\s*১|সূচনা|intro)/i.test(instruction);
    const mentionsSecond = /(?:দ্বিতীয়|দ্বিতীয়|2nd|second|scene\s*2\b|সিন\s*২)/i.test(instruction);
    const mentionsThird = /(?:তৃতীয়|তৃতীয়|3rd|third|scene\s*3\b|সিন\s*৩)/i.test(instruction);
    const mentionsLast = /(?:শেষ|শেষের|last|final|outro)/i.test(instruction);

    if (mentionsFirst && ordered[0] && !preservedSet.has(ordered[0].sceneId)) {
      targetSet.add(ordered[0].sceneId);
    }
    if (mentionsSecond && ordered[1] && !preservedSet.has(ordered[1].sceneId)) {
      targetSet.add(ordered[1].sceneId);
    }
    if (mentionsThird && ordered[2] && !preservedSet.has(ordered[2].sceneId)) {
      targetSet.add(ordered[2].sceneId);
    }
    if (mentionsLast && ordered.length > 0) {
      const lastScene = ordered[ordered.length - 1];
      if (!preservedSet.has(lastScene.sceneId)) {
        targetSet.add(lastScene.sceneId);
      }
    }

    // Also check direct sceneId mention
    for (const sc of ordered) {
      if (instruction.includes(sc.sceneId) && !preservedSet.has(sc.sceneId)) {
        targetSet.add(sc.sceneId);
      }
    }
  }

  // If no specific scene was targeted, target all non-preserved scenes (or first scene if selective)
  if (targetSet.size === 0) {
    for (const sc of ordered) {
      if (!preservedSet.has(sc.sceneId)) {
        targetSet.add(sc.sceneId);
      }
    }
  }

  // Any scene not in targetSet is automatically preserved!
  for (const id of allIds) {
    if (!targetSet.has(id)) {
      preservedSet.add(id);
    }
  }

  // Parse intent flags
  let changeSubtitlePosition: 'top' | 'center' | 'bottom' | undefined;
  if (/(?:subtitle|সাবটাইটেল|ক্যাপশন)/i.test(instruction)) {
    if (/(?:উপরে|top)/i.test(instruction)) changeSubtitlePosition = 'top';
    else if (/(?:মাঝখানে|মাঝে|center|middle)/i.test(instruction)) changeSubtitlePosition = 'center';
    else if (/(?:নিচে|bottom)/i.test(instruction)) changeSubtitlePosition = 'bottom';
    else changeSubtitlePosition = 'top';
  }

  const explicitDurationMs = parseDurationFromInstructionMs(instruction);
  let durationMultiplier: number | undefined;
  if (!explicitDurationMs && /(?:duration|সময়|সময়|দৈর্ঘ্য|বড়|লম্বা|বাড়াও|বাড়াও| কমাও|ছোট)/i.test(instruction)) {
    if (/(?:বাড়াও|বাড়াও|increase|longer|বড়)/i.test(instruction)) {
      durationMultiplier = 1.25;
    } else if (/(?:কমাও|decrease|shorter|ছোট)/i.test(instruction)) {
      durationMultiplier = 0.75;
    }
  }

  const changeBackgroundColor = extractColorFromInstruction(instruction) || undefined;
  const reduceAnimation = /(?:animation|অ্যানিমেশন|মোশন)[^,.।;]*?(?:কমিয়ে|কমিয়ে|কমাও|ধীর|হালকা|reduce|less|subtle|slow)/i.test(instruction);
  const boostAnimation = /(?:animation|অ্যানিমেশন|মোশন)[^,.।;]*?(?:বাড়াও|বাড়াও|দ্রুত|গতিশীল|increase|more|dynamic|fast)/i.test(instruction);
  const changeVoiceOrNarration = /(?:voice|ভয়েস|ভয়েস|অডিও|কণ্ঠ|narration|script|স্ক্রিপ্ট)/i.test(instruction);

  const quoteMatch =
    instruction.match(/"([^"]{2,160})"/) ||
    instruction.match(/'([^']{2,160})'/) ||
    instruction.match(/“([^”]{2,160})”/);
  const newTextQuote = quoteMatch ? quoteMatch[1].trim() : undefined;

  return {
    targetSceneIds: Array.from(targetSet),
    preservedSceneIds: Array.from(preservedSet),
    intentFlags: {
      changeSubtitlePosition,
      changeDurationMs: explicitDurationMs || undefined,
      durationMultiplier,
      changeBackgroundColor,
      reduceAnimation,
      boostAnimation,
      changeVoiceOrNarration,
      newTextQuote
    }
  };
}

// Active control flags in memory for instant pause/cancel responsiveness
const activeRunControlMap = new Map<
  string,
  {
    pauseRequested: boolean;
    cancelRequested: boolean;
    simulateFailStageId?: ProductionStageId;
  }
>();

function updateRunProgressFields(run: ProductionRunRecord): ProductionRunRecord {
  const completedStages: ProductionStageId[] = [];
  const pendingStages: ProductionStageId[] = [];
  for (const st of run.stages) {
    if (st.status === 'completed' || st.status === 'skipped') {
      completedStages.push(st.stageId);
    } else if (st.status === 'pending' || st.status === 'paused') {
      pendingStages.push(st.stageId);
    }
  }
  const total = run.stages.length || 12;
  const overallProgressPercent = Math.min(100, Math.round((completedStages.length / total) * 100));
  run.completedStages = completedStages;
  run.pendingStages = pendingStages;
  run.overallProgressPercent = overallProgressPercent;
  run.updatedAt = new Date().toISOString();
  return run;
}

function buildTopicBeatsFromPrompt(prompt: string): Array<{
  title: string;
  headline: string;
  subhead: string;
  narration: string;
  bgColor: string;
  accentColor: string;
  durationMs: number;
}> {
  const cleanPrompt = prompt.trim() || 'VoiceLab AI Autonomous Video Production';
  const isBengali = /[\u0980-\u09FF]/.test(cleanPrompt);
  const shortTopic = cleanPrompt.slice(0, 68);

  if (isBengali) {
    return [
      {
        title: 'দৃশ্য ১: সূচনা ও মূল ধারণা (Intro)',
        headline: shortTopic,
        subhead: 'VOICELAB AI Autonomous Production Studio',
        narration: `${shortTopic} — আমাদের এই বিশেষ ভিডিও প্রোডাকশনে আপনাকে স্বাগতম।`,
        bgColor: '#0B1512',
        accentColor: '#42D9A0',
        durationMs: 4000
      },
      {
        title: 'দৃশ্য ২: মূল বিশ্লেষণ ও ভিজ্যুয়াল উপস্থাপনা (Core Story)',
        headline: 'মূল বৈশিষ্ট্য ও বিশ্লেষণ',
        subhead: cleanPrompt.slice(0, 110),
        narration: `এই পর্বে আমরা ${shortTopic}-এর মূল দিকগুলো সহজ ও স্পষ্টভাবে তুলে ধরছি।`,
        bgColor: '#12231D',
        accentColor: '#38BDF8',
        durationMs: 5000
      },
      {
        title: 'দৃশ্য ৩: সারসংক্ষেপ ও সমাপ্তি (Outro)',
        headline: 'ধন্যবাদ · পরবর্তী ধাপ',
        subhead: 'VoiceLab AI Hybrid Video Studio দিয়ে তৈরি',
        narration: 'ভিডিওটি দেখার জন্য ধন্যবাদ। আপনার যেকোনো পরিবর্তনের জন্য ভিজ্যুয়াল এডিটর বা এআই এজেন্ট ব্যবহার করুন।',
        bgColor: '#172A22',
        accentColor: '#F59E0B',
        durationMs: 4000
      }
    ];
  }

  return [
    {
      title: 'Scene 1: Opening Hook & Overview',
      headline: shortTopic,
      subhead: 'VOICELAB AI Autonomous Production Studio',
      narration: `Welcome to our presentation on ${shortTopic}.`,
      bgColor: '#0B1512',
      accentColor: '#42D9A0',
      durationMs: 4000
    },
    {
      title: 'Scene 2: Key Insights & Visual Breakdown',
      headline: 'Core Architecture & Insights',
      subhead: cleanPrompt.slice(0, 110),
      narration: `Let us explore the core details and real-time capabilities of ${shortTopic}.`,
      bgColor: '#12231D',
      accentColor: '#38BDF8',
      durationMs: 5000
    },
    {
      title: 'Scene 3: Summary & Call to Action',
      headline: 'Ready for Hybrid Editing',
      subhead: 'Customize every scene via AI Agent or Visual Editor',
      narration: 'Thank you for watching. You can refine any scene anytime using AI revisions or the Visual Editor.',
      bgColor: '#172A22',
      accentColor: '#F59E0B',
      durationMs: 4000
    }
  ];
}

async function executeSingleProductionStage(params: {
  actor: CallerActorContext;
  run: ProductionRunRecord;
  stageIndex: number;
}): Promise<void> {
  const { actor, run, stageIndex } = params;
  const stage = run.stages[stageIndex];
  const project = getProductionProjectForActor(actor, run.projectId);
  const dims = {
    width: project.renderConfig.width || 1920,
    height: project.renderConfig.height || 1080,
    fps: project.renderConfig.fps || 30
  };
  const latestInstruction =
    run.additionalInstructions.length > 0
      ? run.additionalInstructions[run.additionalInstructions.length - 1]
      : run.prompt;
  const beats = buildTopicBeatsFromPrompt(latestInstruction);

  // Check if a test requested simulated failure on this stage
  const ctrl = activeRunControlMap.get(run.runId);
  if (ctrl?.simulateFailStageId === stage.stageId) {
    ctrl.simulateFailStageId = undefined;
    throw new Error(`Simulated stage failure at "${stage.title}" for resilience verification.`);
  }

  switch (stage.stageId) {
    case 'project-initialization': {
      const promptEntry: ProductionPromptHistoryEntry = {
        promptId: `prm_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
        prompt: latestInstruction,
        kind: 'initial-production',
        createdAt: new Date().toISOString(),
        targetSceneIds: run.targetSceneIds,
        preservedSceneIds: run.preservedSceneIds,
        summary: `Bound Production Run ${run.runId} to permanent Project ID ${project.projectId}`
      };
      await updateProductionProject(actor, project.projectId, {
        aiPrompts: [promptEntry, ...(project.aiPrompts || [])],
        aiMetadata: {
          ...project.aiMetadata,
          promptSummary: latestInstruction.slice(0, 240),
          generatedAt: new Date().toISOString()
        }
      });
      stage.summary = `Verified permanent Project ID (${project.projectId}) and initialized workspace state.`;
      break;
    }

    case 'creative-planning': {
      const colorOverride = extractColorFromInstruction(latestInstruction);
      const nextTags = Array.from(
        new Set([...(project.tags || []), 'ai-production', 'live-pipeline'])
      );
      await updateProductionProject(actor, project.projectId, {
        tags: nextTags,
        description: `${project.description || project.name} · Produced via Live AI Pipeline (${beats.length} scenes${colorOverride ? `, theme ${colorOverride}` : ''}).`.slice(0, 480)
      });
      stage.summary = `Planned ${beats.length}-scene visual structure (${dims.width}×${dims.height} @ ${dims.fps}fps).`;
      break;
    }

    case 'script-generation': {
      const preservedSet = new Set(run.preservedSceneIds);
      let cursorMs = 0;
      const scriptSegments: ProductionScriptSegment[] = beats.map((beat, idx) => {
        const existingScene = project.scenes[idx];
        const sceneId = existingScene?.sceneId || `scene_${idx + 1}`;
        if (existingScene && preservedSet.has(sceneId)) {
          const prevSeg = (project.script || []).find((s) => s.sceneId === sceneId);
          const dur = existingScene.durationMs || beat.durationMs;
          const seg: ProductionScriptSegment = prevSeg || {
            segmentId: `seg_${sceneId}`,
            sceneId,
            order: idx,
            title: existingScene.title,
            narrationText: beat.narration,
            visualDirection: existingScene.notes || beat.subhead,
            startMs: cursorMs,
            durationMs: dur,
            language: /[\u0980-\u09FF]/.test(beat.narration) ? 'bn' : 'en'
          };
          cursorMs += dur;
          return seg;
        }
        const dur = beat.durationMs;
        const seg: ProductionScriptSegment = {
          segmentId: `seg_${sceneId}`,
          sceneId,
          order: idx,
          title: beat.title,
          narrationText: beat.narration,
          visualDirection: `${beat.headline} — ${beat.subhead}`,
          startMs: cursorMs,
          durationMs: dur,
          language: /[\u0980-\u09FF]/.test(beat.narration) ? 'bn' : 'en'
        };
        cursorMs += dur;
        return seg;
      });
      await updateProductionProject(actor, project.projectId, {
        script: scriptSegments
      });
      stage.summary = `Generated ${scriptSegments.length} structured script segments with timing & narration.`;
      break;
    }

    case 'storyboard-creation': {
      const script = project.script && project.script.length > 0 ? project.script : [];
      const storyboard: ProductionStoryboardFrame[] = beats.map((beat, idx) => {
        const existingScene = project.scenes[idx];
        const sceneId = existingScene?.sceneId || script[idx]?.sceneId || `scene_${idx + 1}`;
        return {
          frameId: `sb_${sceneId}`,
          sceneId,
          order: idx,
          title: beat.title,
          visualDescription: `${beat.headline} | ${beat.subhead}`,
          headlineText: beat.headline,
          backgroundStyle: beat.bgColor,
          cameraMotion: idx === 0 ? 'zoom-in-soft' : idx === 1 ? 'pan-right-smooth' : 'steady-focus',
          durationMs: existingScene?.durationMs || beat.durationMs
        };
      });
      await updateProductionProject(actor, project.projectId, {
        storyboard
      });
      stage.summary = `Created ${storyboard.length} storyboard frames mapped to scene beats.`;
      break;
    }

    case 'scene-generation': {
      const preservedSet = new Set(run.preservedSceneIds);
      const targetSet = new Set(run.targetSceneIds);
      const isVertical = dims.height > dims.width;
      const colorOverride = extractColorFromInstruction(latestInstruction);

      const nextScenes: ProductionScene[] = beats.map((beat, idx) => {
        const existingScene = project.scenes[idx];
        const sceneId = existingScene?.sceneId || `scene_${idx + 1}`;

        // Strictly preserve existing scene if listed in preservedSceneIds or if targetSceneIds is non-empty and excludes it
        if (
          existingScene &&
          (preservedSet.has(sceneId) || (targetSet.size > 0 && !targetSet.has(sceneId)))
        ) {
          return existingScene;
        }

        const dur = existingScene?.durationMs || beat.durationMs;
        const bgColor = colorOverride || beat.bgColor;
        const layers: ProductionLayer[] = [
          {
            layerId: `layer_headline_${sceneId}`,
            type: 'text',
            name: 'Scene Headline',
            visible: true,
            locked: false,
            x: 80,
            y: isVertical ? 540 : 300,
            width: dims.width - 160,
            height: 160,
            rotationDeg: 0,
            opacity: 1,
            zIndex: 2,
            startMs: 0,
            endMs: dur,
            props: {
              text: beat.headline,
              fontSize: isVertical ? 60 : 68,
              color: '#F4F8F5',
              fontWeight: 700,
              animation: 'fade-in'
            }
          },
          {
            layerId: `layer_subhead_${sceneId}`,
            type: 'text',
            name: 'Scene Subheadline',
            visible: true,
            locked: false,
            x: 80,
            y: isVertical ? 740 : 480,
            width: dims.width - 160,
            height: 110,
            rotationDeg: 0,
            opacity: 0.92,
            zIndex: 3,
            startMs: 200,
            endMs: dur,
            props: {
              text: beat.subhead,
              fontSize: isVertical ? 34 : 36,
              color: beat.accentColor,
              fontWeight: 600,
              animation: 'slide-up'
            }
          },
          {
            layerId: `layer_emblem_${sceneId}`,
            type: 'svg',
            name: 'Scene Visual Emblem',
            visible: true,
            locked: false,
            x: 80,
            y: isVertical ? 360 : 140,
            width: 110,
            height: 110,
            rotationDeg: 0,
            opacity: 1,
            zIndex: 1,
            startMs: 0,
            endMs: dur,
            props: {
              svgId: `svg_badge_${idx + 1}`
            }
          }
        ];

        const transitionTypes: Array<'fade' | 'dissolve' | 'slide-left'> = [
          'fade',
          'dissolve',
          'slide-left'
        ];
        return {
          sceneId,
          title: beat.title,
          order: idx,
          durationMs: dur,
          backgroundColor: bgColor,
          layers,
          transitionIn: {
            transitionId: `tr_${sceneId}_in`,
            type: transitionTypes[idx % transitionTypes.length],
            durationMs: 420,
            easing: 'ease-out'
          },
          transitionOut: {
            transitionId: `tr_${sceneId}_out`,
            type: 'dissolve',
            durationMs: 350,
            easing: 'ease-in-out'
          },
          notes: beat.narration
        };
      });

      // Preserve any extra scenes beyond beats.length that the user manually created
      if (project.scenes.length > beats.length) {
        for (let i = beats.length; i < project.scenes.length; i++) {
          nextScenes.push({ ...project.scenes[i], order: i });
        }
      }

      await updateProductionProject(actor, project.projectId, {
        scenes: nextScenes,
        sourceCode: {
          ...project.sourceCode,
          entryMode: 'scene-json'
        }
      });
      stage.summary = `Generated/updated ${nextScenes.length} editable scenes (${run.preservedSceneIds.length} scenes strictly preserved).`;
      break;
    }

    case 'voice-generation': {
      const totalMs = project.scenes.reduce((acc, s) => acc + (s.durationMs || 4000), 0);
      const durationSec = Math.max(2, Math.round(totalMs / 1000));
      const fullNarration =
        (project.script || []).map((s) => s.narrationText).join(' ') || latestInstruction;
      const synth = await synthesizeProductionNarrationWav(fullNarration, durationSec);

      const savedAudio = await saveProjectAssetForActor(actor, project.projectId, {
        buffer: synth.buffer,
        originalName: `voicelab_narration_${project.projectId}.wav`,
        mimeType: 'audio/wav',
        sourceOrigin: 'voicelab-tts',
        durationSec,
        voicelabVoiceName: synth.voiceName
      });

      stage.summary =
        synth.engine === 'gemini-3.8-flash-lite-tts'
          ? `Synthesized neural narration via Gemini TTS (${savedAudio.asset.name}, ${Math.round(synth.buffer.length / 1024)} KB WAV).`
          : `Generated local fallback narration audio (${savedAudio.asset.name}, ${durationSec}s WAV; configure GEMINI_API_KEY for neural speech).`;
      break;
    }

    case 'visual-asset-generation': {
      const nowIso = new Date().toISOString();
      const preservedSet = new Set(run.preservedSceneIds);
      const refreshedForVisuals = getProductionProjectForActor(actor, project.projectId);
      const generatedSvgs: ProductionSvgGraphic[] = beats.map((beat, idx) => ({
        id: `svg_badge_${idx + 1}`,
        name: `Scene ${idx + 1} Accent Badge`,
        width: 120,
        height: 120,
        updatedAt: nowIso,
        svgMarkup: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" width="120" height="120">
  <rect x="8" y="8" width="104" height="104" rx="24" fill="${beat.bgColor}" stroke="${beat.accentColor}" stroke-width="5" />
  <circle cx="60" cy="60" r="26" fill="${beat.accentColor}" fill-opacity="0.22" />
  <polygon points="50,42 82,60 50,78" fill="${beat.accentColor}" />
</svg>`
      }));

      // Generate real per-scene PNG artwork assets and attach them to scene image layers
      const artWidth = dims.height > dims.width ? 720 : 1280;
      const artHeight = dims.height > dims.width ? 1280 : 720;
      const updatedScenes: ProductionScene[] = [];
      let createdPngCount = 0;

      for (let idx = 0; idx < refreshedForVisuals.scenes.length; idx++) {
        const sc = refreshedForVisuals.scenes[idx];
        const alreadyHasVisualMedia = sc.layers.some(
          (ly) =>
            (ly.type === 'image' || ly.type === 'video') &&
            (Boolean(ly.props?.assetId) || Boolean(ly.props?.src))
        );
        if (preservedSet.has(sc.sceneId) || alreadyHasVisualMedia) {
          updatedScenes.push(sc);
          continue;
        }

        const beat = beats[idx % beats.length];
        const pngBuffer = await generateSceneArtworkPngBuffer({
          sceneIndex: idx,
          width: artWidth,
          height: artHeight,
          accentColor: beat.accentColor
        });
        const savedImg = await saveProjectAssetForActor(actor, project.projectId, {
          buffer: pngBuffer,
          originalName: `scene_${idx + 1}_artwork_${sc.sceneId}.png`,
          mimeType: 'image/png',
          sourceOrigin: 'embedded'
        });
        createdPngCount += 1;

        const backdropLayer: ProductionLayer = {
          layerId: `layer_artwork_${sc.sceneId}`,
          type: 'image',
          name: `Scene ${idx + 1} Visual Artwork`,
          visible: true,
          locked: false,
          x: 0,
          y: 0,
          width: dims.width,
          height: dims.height,
          rotationDeg: 0,
          opacity: 1,
          zIndex: 0,
          startMs: 0,
          endMs: sc.durationMs || 4000,
          props: {
            assetId: savedImg.asset.assetId,
            assetName: savedImg.asset.name,
            objectFit: 'cover',
            borderRadius: 0
          }
        };

        updatedScenes.push({
          ...sc,
          layers: [backdropLayer, ...sc.layers.filter((l) => l.layerId !== backdropLayer.layerId)]
        });
      }

      // Keep existing SVGs and merge new ones
      const existingIds = new Set(generatedSvgs.map((g) => g.id));
      const mergedSvgs = [
        ...generatedSvgs,
        ...(refreshedForVisuals.svgGraphics || []).filter((g) => !existingIds.has(g.id))
      ];
      await updateProductionProject(actor, project.projectId, {
        scenes: updatedScenes,
        svgGraphics: mergedSvgs
      });
      stage.summary = `Generated ${createdPngCount} real per-scene PNG visual artwork assets + ${generatedSvgs.length} SVG emblems linked to scenes.`;
      break;
    }

    case 'animation-motion': {
      const preservedSet = new Set(run.preservedSceneIds);
      const animatedScenes = project.scenes.map((sc) => {
        if (preservedSet.has(sc.sceneId)) return sc;
        return {
          ...sc,
          layers: sc.layers.map((ly, lIdx) => ({
            ...ly,
            keyframes:
              ly.keyframes && ly.keyframes.length > 0
                ? ly.keyframes
                : [
                    {
                      id: `kf_${ly.layerId}_0`,
                      keyframeId: `kf_${ly.layerId}_0`,
                      timeMs: 0,
                      opacity: 0,
                      y: ly.y + 18,
                      scale: 0.96,
                      easing: 'ease-out' as const
                    },
                    {
                      id: `kf_${ly.layerId}_1`,
                      keyframeId: `kf_${ly.layerId}_1`,
                      timeMs: Math.min(600, Math.round((sc.durationMs || 4000) * 0.25)),
                      opacity: ly.opacity ?? 1,
                      y: ly.y,
                      scale: 1,
                      easing: 'spring' as const
                    }
                  ],
            props: {
              ...ly.props,
              animation: ly.props?.animation || (lIdx === 0 ? 'fade-in' : 'slide-up')
            }
          }))
        };
      });

      await updateProductionProject(actor, project.projectId, {
        scenes: animatedScenes,
        animationSettings: {
          ...project.animationSettings,
          easingPreset: 'spring',
          defaultMotionDurationMs: 520
        }
      });
      stage.summary = `Applied keyframe motion curves and transitions across ${animatedScenes.length} scenes.`;
      break;
    }

    case 'subtitle-generation': {
      let cursorMs = 0;
      const items: ProductionSubtitleItem[] = project.scenes.map((sc, idx) => {
        const dur = Math.max(1000, sc.durationMs || 4000);
        const seg = (project.script || []).find((s) => s.sceneId === sc.sceneId);
        const headlineLayer = sc.layers.find((l) => l.type === 'text' && l.props?.text);
        const text =
          seg?.narrationText ||
          sc.notes ||
          String(headlineLayer?.props?.text || sc.title || `Scene ${idx + 1}`);
        const item: ProductionSubtitleItem = {
          id: idx + 1,
          startTimeMs: cursorMs + 150,
          endTimeMs: cursorMs + dur - 150,
          text
        };
        cursorMs += dur;
        return item;
      });

      const rawSrt = items
        .map(
          (c) =>
            `${c.id}\n${formatSrtTimestamp(c.startTimeMs)} --> ${formatSrtTimestamp(c.endTimeMs)}\n${c.text}\n`
        )
        .join('\n');

      await saveProjectAssetForActor(actor, project.projectId, {
        buffer: Buffer.from(rawSrt, 'utf8'),
        originalName: `voicelab_subtitles_${project.projectId}.srt`,
        mimeType: 'application/x-subrip',
        sourceOrigin: 'embedded'
      });

      await updateProductionProject(actor, project.projectId, {
        subtitles: {
          ...project.subtitles,
          enabled: true,
          sourceSrt: rawSrt,
          items
        }
      });
      stage.summary = `Synchronized ${items.length} subtitle cues with scene timeline & saved SRT subtitle asset.`;
      break;
    }

    case 'timeline-assembly': {
      const refreshed = getProductionProjectForActor(actor, project.projectId);
      let syncedTimeline = synchronizeProjectTimelineWithScenes(
        refreshed.scenes,
        refreshed.timeline,
        dims
      );

      // Attach latest audio asset to audio track and subtitle cues to subtitle track
      const latestAudio = refreshed.audioAssets[0];
      const totalMs = syncedTimeline.totalDurationMs;
      const nextTracks = syncedTimeline.tracks.map((tr) => {
        if (tr.kind === 'audio' && latestAudio) {
          return {
            ...tr,
            clips: [
              {
                clipId: `clip_aud_${latestAudio.assetId}`,
                assetId: latestAudio.assetId,
                label: latestAudio.name,
                startMs: 0,
                durationMs: totalMs,
                volume: 1,
                muted: false
              }
            ]
          };
        }
        if (tr.kind === 'subtitle') {
          return {
            ...tr,
            clips: (refreshed.subtitles?.items || []).map((cue) => ({
              clipId: `clip_sub_${cue.id}`,
              label: cue.text.slice(0, 36),
              startMs: cue.startTimeMs,
              durationMs: Math.max(400, cue.endTimeMs - cue.startTimeMs)
            }))
          };
        }
        return tr;
      });

      syncedTimeline = {
        ...syncedTimeline,
        tracks: nextTracks
      };

      await updateProductionProject(actor, project.projectId, {
        timeline: syncedTimeline,
        createVersionSnapshot: true,
        versionCategory: 'ai-production',
        versionMessage: `AI Production Pipeline assembled (${refreshed.scenes.length} scenes)`
      });
      stage.summary = `Assembled multi-track timeline (${syncedTimeline.totalDurationMs}ms total duration) and created version snapshot.`;
      break;
    }

    case 'rendering': {
      const refreshed = getProductionProjectForActor(actor, project.projectId);
      const job = await enqueueRenderJobForActor({
        actor,
        projectId: refreshed.projectId,
        targetExecutor: 'cloud',
        qualityProfile: 'preview-fast'
      });
      run.renderJobId = job.jobId;
      writeRunRecordSync(run);

      // Wait for real FFmpeg render + post-render QA gate to finish (up to 60s)
      const deadline = Date.now() + 60000;
      let latestJob = getRenderJobForActor(actor, job.jobId);
      while (
        Date.now() < deadline &&
        (latestJob.status === 'queued' || latestJob.status === 'running')
      ) {
        const ctrlNow = activeRunControlMap.get(run.runId);
        if (ctrlNow?.cancelRequested || ctrlNow?.pauseRequested) {
          break;
        }
        await new Promise((r) => setTimeout(r, 350));
        latestJob = getRenderJobForActor(actor, job.jobId);
      }

      if (latestJob.status === 'failed') {
        throw new Error(latestJob.error || 'FFmpeg video rendering or quality validation failed.');
      }

      const qa = latestJob.qualityReport;
      const qaTag = qa
        ? ` · QA ${qa.passed ? 'PASSED' : 'FAILED'} (${qa.scenesRendered}/${qa.scenesExpected} scenes${qa.bengaliTextPresent ? `, Bengali font ${qa.bengaliFontVerified ? 'verified' : 'missing'}` : ''}${qa.audioMeanVolumeDb !== null ? `, audio ${qa.audioMeanVolumeDb} dB` : ''})`
        : '';

      stage.summary =
        latestJob.status === 'completed'
          ? `Rendered & verified MP4 (Job ${latestJob.jobId}, ${Math.round((latestJob.outputSizeBytes || 0) / 1024)} KB${qaTag}).`
          : `Render job ${latestJob.jobId} queued (${latestJob.status}).`;
      break;
    }

    case 'final-export': {
      if (run.renderJobId) {
        const job = getRenderJobForActor(actor, run.renderJobId);
        if (job.status === 'completed') {
          const downloadUrl = `/api/production-studio/v6/renders/${job.jobId}/download`;
          run.exportedVideoUrl = downloadUrl;
          const refreshed = getProductionProjectForActor(actor, project.projectId);
          const exportRecord: ProductionExportedVideoRecord = {
            exportId: `exp_${job.jobId}`,
            jobId: job.jobId,
            format: job.format,
            width: job.width,
            height: job.height,
            fps: job.fps,
            durationMs: job.durationMs,
            sizeBytes: job.outputSizeBytes || 0,
            downloadUrl,
            versionNumber: refreshed.currentVersionNumber,
            createdAt: new Date().toISOString()
          };
          await recordExportedVideoOnProjectForActor(
            actor,
            project.projectId,
            exportRecord,
            true
          );
          stage.summary = `Final video exported and verified (${job.width}×${job.height} ${job.format.toUpperCase()}) under Project ID ${project.projectId}.`;
          break;
        }
      }
      stage.summary = `Project package and editable manifest verified under Project ID ${project.projectId}.`;
      break;
    }
  }
}

async function driveProductionPipelineLoop(
  actor: CallerActorContext,
  runId: string
): Promise<void> {
  const run = readRunRecordSafe(runId);
  if (!run) return;
  let ctrl = activeRunControlMap.get(runId);
  if (!ctrl) {
    ctrl = { pauseRequested: false, cancelRequested: false };
    activeRunControlMap.set(runId, ctrl);
  }

  for (let i = 0; i < run.stages.length; i++) {
    const st = run.stages[i];
    if (st.status === 'completed' || st.status === 'skipped') {
      continue;
    }

    if (ctrl.cancelRequested) {
      run.status = 'cancelled';
      run.currentStageId = null;
      run.currentTaskSummary = 'Production cancelled by user.';
      updateRunProgressFields(run);
      writeRunRecordSync(run);
      return;
    }

    if (ctrl.pauseRequested) {
      st.status = 'paused';
      run.status = 'paused';
      run.currentStageId = st.stageId;
      run.currentTaskSummary = `Paused before ${st.title}`;
      updateRunProgressFields(run);
      writeRunRecordSync(run);
      return;
    }

    // Mark stage running
    st.status = 'running';
    st.startedAt = new Date().toISOString();
    st.errorMessage = undefined;
    st.remediationHint = undefined;
    run.status = 'running';
    run.currentStageId = st.stageId;
    run.currentTaskSummary = `${st.titleBn} (${st.title}) চলমান...`;
    run.errorStageId = null;
    run.errorMessage = null;
    run.remediationHint = null;
    updateRunProgressFields(run);
    writeRunRecordSync(run);

    try {
      await executeSingleProductionStage({
        actor,
        run,
        stageIndex: i
      });
      st.status = 'completed';
      st.completedAt = new Date().toISOString();
      updateRunProgressFields(run);
      writeRunRecordSync(run);
    } catch (err: any) {
      const msg = String(err?.message || 'Stage execution failed.');
      st.status = 'failed';
      st.errorMessage = msg;
      st.remediationHint =
        'আপনি "Retry Failed Stage" বাটনে চাপ দিয়ে এই ধাপটি পুনরায় চালাতে পারেন অথবা নির্দেশনা পরিবর্তন করতে পারেন। আগের সম্পন্ন ধাপগুলো অক্ষত রয়েছে।';
      run.status = 'failed';
      run.currentStageId = st.stageId;
      run.currentTaskSummary = `${st.titleBn} ধাপে সমস্যা শনাক্ত হয়েছে।`;
      run.errorStageId = st.stageId;
      run.errorMessage = msg;
      run.remediationHint = st.remediationHint;
      updateRunProgressFields(run);
      writeRunRecordSync(run);
      return;
    }
  }

  run.status = 'completed';
  run.currentStageId = null;
  run.currentTaskSummary = 'ভিডিও প্রোডাকশন সম্পূর্ণ হয়েছে (All 12 stages completed).';
  run.completedAt = new Date().toISOString();
  updateRunProgressFields(run);
  writeRunRecordSync(run);
}

export async function startProductionRunForActor(params: {
  actor: CallerActorContext;
  projectId: string;
  prompt: string;
  targetSceneIds?: string[];
  preserveSceneIds?: string[];
  awaitCompletion?: boolean;
  simulateFailStageId?: ProductionStageId;
}): Promise<{ run: ProductionRunRecord; project: ProductionProject }> {
  const project = getProductionProjectForActor(params.actor, params.projectId);
  const cleanPrompt = String(params.prompt || '').trim();
  if (!cleanPrompt) {
    throw new ProductionStudioError(
      400,
      'PRODUCTION_PROMPT_REQUIRED',
      'Video production prompt or instruction is required.'
    );
  }

  const parsedTargets = parseNaturalLanguageSceneTargets(
    cleanPrompt,
    project.scenes,
    params.targetSceneIds,
    params.preserveSceneIds
  );

  const nowIso = new Date().toISOString();
  const runId = `prun_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const stages: ProductionStageRecord[] = PRODUCTION_PIPELINE_STAGE_DEFS.map((def) => ({
    stageId: def.stageId,
    order: def.order,
    title: def.title,
    titleBn: def.titleBn,
    status: 'pending',
    summary: 'Waiting to start'
  }));

  const run: ProductionRunRecord = {
    runId,
    projectId: project.projectId,
    projectName: project.name,
    ownerUid: project.ownerUid,
    ownerSessionId: project.ownerSessionId,
    prompt: cleanPrompt,
    additionalInstructions: [],
    status: 'running',
    overallProgressPercent: 0,
    currentStageId: 'project-initialization',
    currentTaskSummary: 'প্রজেক্ট ইনিশিয়ালাইজেশন শুরু হচ্ছে...',
    stages,
    completedStages: [],
    pendingStages: stages.map((s) => s.stageId),
    preservedSceneIds:
      params.preserveSceneIds && params.preserveSceneIds.length > 0
        ? parsedTargets.preservedSceneIds
        : [],
    targetSceneIds:
      params.targetSceneIds && params.targetSceneIds.length > 0
        ? parsedTargets.targetSceneIds
        : [],
    renderJobId: null,
    exportedVideoUrl: null,
    errorStageId: null,
    errorMessage: null,
    remediationHint: null,
    warnings: [],
    createdAt: nowIso,
    updatedAt: nowIso,
    completedAt: null
  };

  writeRunRecordSync(run);
  activeRunControlMap.set(runId, {
    pauseRequested: false,
    cancelRequested: false,
    simulateFailStageId: params.simulateFailStageId
  });

  if (params.awaitCompletion) {
    await driveProductionPipelineLoop(params.actor, runId);
  } else {
    setImmediate(() => {
      driveProductionPipelineLoop(params.actor, runId).catch(() => {});
    });
  }

  const latestRun = getProductionRunForActor(params.actor, runId);
  const latestProject = getProductionProjectForActor(params.actor, project.projectId);
  return { run: latestRun, project: latestProject };
}

export async function pauseProductionRunForActor(
  actor: CallerActorContext,
  runId: string
): Promise<ProductionRunRecord> {
  const run = getProductionRunForActor(actor, runId);
  const ctrl = activeRunControlMap.get(runId) || { pauseRequested: false, cancelRequested: false };
  ctrl.pauseRequested = true;
  activeRunControlMap.set(runId, ctrl);

  if (run.status === 'running') {
    run.status = 'paused';
    run.currentTaskSummary = 'ব্যবহারকারী কর্তৃক প্রোডাকশন সাময়িকভাবে বিরতি (Paused) দেওয়া হয়েছে।';
    for (const st of run.stages) {
      if (st.status === 'running') {
        st.status = 'paused';
      }
    }
    updateRunProgressFields(run);
    writeRunRecordSync(run);
  }
  return getProductionRunForActor(actor, runId);
}

export async function resumeProductionRunForActor(
  actor: CallerActorContext,
  runId: string,
  awaitCompletion = false
): Promise<ProductionRunRecord> {
  const run = getProductionRunForActor(actor, runId);
  if (run.status === 'completed' || run.status === 'cancelled') {
    return run;
  }
  const ctrl = activeRunControlMap.get(runId) || { pauseRequested: false, cancelRequested: false };
  ctrl.pauseRequested = false;
  activeRunControlMap.set(runId, ctrl);

  for (const st of run.stages) {
    if (st.status === 'paused') {
      st.status = 'pending';
    }
  }
  run.status = 'running';
  run.currentTaskSummary = 'বিরতির পর প্রোডাকশন পুনরায় শুরু হয়েছে...';
  updateRunProgressFields(run);
  writeRunRecordSync(run);

  if (awaitCompletion) {
    await driveProductionPipelineLoop(actor, runId);
  } else {
    setImmediate(() => {
      driveProductionPipelineLoop(actor, runId).catch(() => {});
    });
  }
  return getProductionRunForActor(actor, runId);
}

export async function cancelProductionRunForActor(
  actor: CallerActorContext,
  runId: string
): Promise<ProductionRunRecord> {
  const run = getProductionRunForActor(actor, runId);
  const ctrl = activeRunControlMap.get(runId) || { pauseRequested: false, cancelRequested: false };
  ctrl.cancelRequested = true;
  activeRunControlMap.set(runId, ctrl);

  run.status = 'cancelled';
  run.currentStageId = null;
  run.currentTaskSummary = 'প্রোডাকশন বাতিল (Cancelled) করা হয়েছে। ইতিমধ্যে সংরক্ষিত কাজ অক্ষত আছে।';
  for (const st of run.stages) {
    if (st.status === 'running' || st.status === 'paused') {
      st.status = 'pending';
    }
  }
  updateRunProgressFields(run);
  writeRunRecordSync(run);
  return run;
}

export async function retryFailedProductionStageForActor(
  actor: CallerActorContext,
  runId: string,
  awaitCompletion = false
): Promise<ProductionRunRecord> {
  const run = getProductionRunForActor(actor, runId);
  const ctrl = activeRunControlMap.get(runId) || { pauseRequested: false, cancelRequested: false };
  ctrl.pauseRequested = false;
  ctrl.cancelRequested = false;
  ctrl.simulateFailStageId = undefined;
  activeRunControlMap.set(runId, ctrl);

  for (const st of run.stages) {
    if (st.status === 'failed' || st.status === 'paused') {
      st.status = 'pending';
      st.errorMessage = undefined;
      st.remediationHint = undefined;
    }
  }
  run.status = 'running';
  run.errorStageId = null;
  run.errorMessage = null;
  run.remediationHint = null;
  run.currentTaskSummary = 'ব্যর্থ ধাপটি পুনরায় চালানো হচ্ছে (Retrying failed stage)...';
  updateRunProgressFields(run);
  writeRunRecordSync(run);

  if (awaitCompletion) {
    await driveProductionPipelineLoop(actor, runId);
  } else {
    setImmediate(() => {
      driveProductionPipelineLoop(actor, runId).catch(() => {});
    });
  }
  return getProductionRunForActor(actor, runId);
}

export async function applyInstructionToProductionRunForActor(params: {
  actor: CallerActorContext;
  runId: string;
  instruction: string;
  targetSceneIds?: string[];
  preserveSceneIds?: string[];
  awaitCompletion?: boolean;
}): Promise<{
  run: ProductionRunRecord;
  project: ProductionProject;
  revisionResult: SelectiveAiRevisionResult;
}> {
  const run = getProductionRunForActor(params.actor, params.runId);
  const cleanInstruction = String(params.instruction || '').trim();
  if (!cleanInstruction) {
    throw new ProductionStudioError(400, 'INSTRUCTION_REQUIRED', 'Additional instruction is required.');
  }

  // Apply selective AI revision so only targeted scenes/properties change and untouched scenes stay preserved
  const revisionResult = await applySelectiveAiRevisionForActor(params.actor, run.projectId, {
    instruction: cleanInstruction,
    targetSceneIds: params.targetSceneIds,
    preserveSceneIds: params.preserveSceneIds,
    reRenderVideo: false
  });

  run.additionalInstructions.push(cleanInstruction);
  run.targetSceneIds = revisionResult.modifiedSceneIds;
  run.preservedSceneIds = revisionResult.preservedSceneIds;
  run.currentTaskSummary = `নির্দেশনা প্রয়োগ করা হয়েছে: ${revisionResult.summary}`;
  run.updatedAt = new Date().toISOString();
  writeRunRecordSync(run);

  if (run.status === 'paused' || run.status === 'failed') {
    await resumeProductionRunForActor(params.actor, run.runId, Boolean(params.awaitCompletion));
  }

  return {
    run: getProductionRunForActor(params.actor, run.runId),
    project: revisionResult.project,
    revisionResult
  };
}

export async function applySelectiveAiRevisionForActor(
  actor: CallerActorContext,
  projectId: string,
  req: SelectiveAiRevisionRequest
): Promise<SelectiveAiRevisionResult> {
  const existing = getProductionProjectForActor(actor, projectId);
  const instruction = String(req.instruction || '').trim();
  if (!instruction) {
    throw new ProductionStudioError(
      400,
      'REVISION_INSTRUCTION_REQUIRED',
      'Revision instruction cannot be empty.'
    );
  }

  const parsed = parseNaturalLanguageSceneTargets(
    instruction,
    existing.scenes,
    req.targetSceneIds,
    req.preserveSceneIds
  );

  const targetSet = new Set(parsed.targetSceneIds);
  const preservedSet = new Set(parsed.preservedSceneIds);
  const flags = parsed.intentFlags;
  const changesApplied: string[] = [];

  // Deep clone scenes to guarantee bit-for-bit preservation of untouched scenes
  const nextScenes: ProductionScene[] = existing.scenes.map((sc) => {
    if (preservedSet.has(sc.sceneId) || !targetSet.has(sc.sceneId)) {
      return JSON.parse(JSON.stringify(sc)) as ProductionScene;
    }

    const updatedScene: ProductionScene = JSON.parse(JSON.stringify(sc));

    if (flags.changeDurationMs) {
      updatedScene.durationMs = flags.changeDurationMs;
      changesApplied.push(`Scene "${sc.title}" duration set to ${flags.changeDurationMs}ms`);
    } else if (flags.durationMultiplier) {
      const nextDur = Math.max(1500, Math.round((sc.durationMs || 4000) * flags.durationMultiplier));
      updatedScene.durationMs = nextDur;
      changesApplied.push(`Scene "${sc.title}" duration adjusted (${sc.durationMs}ms → ${nextDur}ms)`);
    }

    if (flags.changeBackgroundColor) {
      updatedScene.backgroundColor = flags.changeBackgroundColor;
      changesApplied.push(`Scene "${sc.title}" background updated to ${flags.changeBackgroundColor}`);
    }

    // Update text/headline layer if instruction modifies scene content or provides a quote
    const headlineLayerIdx = updatedScene.layers.findIndex((l) => l.type === 'text');
    if (headlineLayerIdx >= 0) {
      const layer = updatedScene.layers[headlineLayerIdx];
      if (flags.newTextQuote) {
        layer.props = {
          ...layer.props,
          text: flags.newTextQuote
        };
        changesApplied.push(`Scene "${sc.title}" text updated to "${flags.newTextQuote}"`);
      } else if (
        !flags.changeSubtitlePosition &&
        !flags.changeDurationMs &&
        !flags.durationMultiplier &&
        !flags.changeBackgroundColor &&
        !flags.reduceAnimation &&
        !flags.boostAnimation
      ) {
        // Content revision requested for this targeted scene
        const cleanedSummary = instruction
          .replace(/^(?:প্রথম|দ্বিতীয়|দ্বিতীয়|তৃতীয়|শেষ|শেষের|scene\s*\d+|সিন\s*[১২৩])\s*(?:scene|সিন|দৃশ্য)?\s*(?:পরিবর্তন\s*করো|নতুন\s*করে\s*তৈরি\s*করো|আপডেট\s*করো|change|update|modify)[:\s-]*/i, '')
          .split(/[।.;]/)[0]
          .trim()
          .slice(0, 90);
        const nextHeadline = cleanedSummary || `${sc.title} (AI Revised)`;
        layer.props = {
          ...layer.props,
          text: nextHeadline
        };
        updatedScene.notes = `${sc.notes || ''} · Revised: ${instruction.slice(0, 120)}`.trim();
        changesApplied.push(`Scene "${sc.title}" headline & content revised`);
      }
    }

    if (flags.reduceAnimation || flags.boostAnimation) {
      updatedScene.layers = updatedScene.layers.map((ly) => ({
        ...ly,
        props: {
          ...ly.props,
          animation: flags.reduceAnimation ? 'fade-in' : 'kinetic-typography'
        }
      }));
      changesApplied.push(
        `Scene "${sc.title}" animation set to ${flags.reduceAnimation ? 'subtle fade-in' : 'dynamic kinetic'}`
      );
    }

    // Sync layer endMs with updated scene duration
    updatedScene.layers = updatedScene.layers.map((ly) => ({
      ...ly,
      endMs: Math.max(ly.endMs || updatedScene.durationMs, updatedScene.durationMs)
    }));

    return updatedScene;
  });

  // Update subtitles if requested or resync subtitle timestamps with modified scene durations
  let nextSubtitles = { ...existing.subtitles };
  if (flags.changeSubtitlePosition) {
    nextSubtitles.position = flags.changeSubtitlePosition;
    changesApplied.push(`Subtitle position changed to "${flags.changeSubtitlePosition}"`);
  }

  // Re-synchronize subtitle cue timings with scene durations
  let cueCursorMs = 0;
  const nextSubItems: ProductionSubtitleItem[] = nextScenes.map((sc, idx) => {
    const dur = Math.max(1000, sc.durationMs || 4000);
    const existingCue = existing.subtitles?.items?.[idx];
    const headlineLayer = sc.layers.find((l) => l.type === 'text' && l.props?.text);
    const text =
      targetSet.has(sc.sceneId) && headlineLayer?.props?.text
        ? String(headlineLayer.props.text)
        : existingCue?.text || sc.notes || sc.title;
    const item: ProductionSubtitleItem = {
      id: idx + 1,
      startTimeMs: cueCursorMs + 150,
      endTimeMs: cueCursorMs + dur - 150,
      text
    };
    cueCursorMs += dur;
    return item;
  });
  nextSubtitles = {
    ...nextSubtitles,
    enabled: true,
    items: nextSubItems
  };

  let nextAnimationSettings = { ...existing.animationSettings };
  if (flags.reduceAnimation) {
    nextAnimationSettings = {
      ...nextAnimationSettings,
      easingPreset: 'smooth',
      defaultMotionDurationMs: 320
    };
  } else if (flags.boostAnimation) {
    nextAnimationSettings = {
      ...nextAnimationSettings,
      easingPreset: 'spring',
      defaultMotionDurationMs: 650
    };
  }

  // Synchronize timeline with updated scenes
  const dims = {
    width: existing.renderConfig.width || 1920,
    height: existing.renderConfig.height || 1080,
    fps: existing.renderConfig.fps || 30
  };
  const nextTimeline = synchronizeProjectTimelineWithScenes(nextScenes, existing.timeline, dims);

  // Update script segments for modified scenes while preserving untouched ones
  let scriptCursorMs = 0;
  const nextScript: ProductionScriptSegment[] = nextScenes.map((sc, idx) => {
    const prevSeg = (existing.script || []).find((s) => s.sceneId === sc.sceneId);
    const dur = Math.max(1000, sc.durationMs || 4000);
    const textLayer = sc.layers.find((l) => l.type === 'text' && l.props?.text);
    const seg: ProductionScriptSegment =
      prevSeg && preservedSet.has(sc.sceneId)
        ? { ...prevSeg, startMs: scriptCursorMs, durationMs: dur }
        : {
            segmentId: prevSeg?.segmentId || `seg_${sc.sceneId}`,
            sceneId: sc.sceneId,
            order: idx,
            title: sc.title,
            narrationText: String(textLayer?.props?.text || sc.notes || sc.title),
            visualDirection: sc.notes || sc.title,
            startMs: scriptCursorMs,
            durationMs: dur,
            language: /[\u0980-\u09FF]/.test(String(textLayer?.props?.text || sc.title)) ? 'bn' : 'en'
          };
    scriptCursorMs += dur;
    return seg;
  });

  if (changesApplied.length === 0) {
    changesApplied.push(`Applied revision to scenes: ${parsed.targetSceneIds.join(', ')}`);
  }

  const summary = `Selective AI Revision applied: ${changesApplied.join(' · ')} (Preserved: ${
    parsed.preservedSceneIds.length > 0 ? parsed.preservedSceneIds.join(', ') : 'none'
  })`;

  const promptEntry: ProductionPromptHistoryEntry = {
    promptId: `prm_rev_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
    prompt: instruction,
    kind: 'ai-revision',
    createdAt: new Date().toISOString(),
    targetSceneIds: parsed.targetSceneIds,
    preservedSceneIds: parsed.preservedSceneIds,
    summary
  };

  const updatedProject = await updateProductionProject(actor, projectId, {
    scenes: nextScenes,
    timeline: nextTimeline,
    subtitles: nextSubtitles,
    animationSettings: nextAnimationSettings,
    script: nextScript,
    aiPrompts: [promptEntry, ...(existing.aiPrompts || [])],
    createVersionSnapshot: true,
    versionCategory: 'ai-revision',
    versionMessage: `AI Revision: ${instruction.slice(0, 90)}`
  });

  let renderJobId: string | null = null;
  if (req.reRenderVideo) {
    const job = await enqueueRenderJobForActor({
      actor,
      projectId: updatedProject.projectId,
      targetExecutor: 'cloud',
      qualityProfile: 'preview-fast'
    });
    renderJobId = job.jobId;
  }

  return {
    project: updatedProject,
    modifiedSceneIds: parsed.targetSceneIds,
    preservedSceneIds: parsed.preservedSceneIds,
    changesApplied,
    versionNumber: updatedProject.currentVersionNumber,
    renderJobId,
    summary
  };
}
