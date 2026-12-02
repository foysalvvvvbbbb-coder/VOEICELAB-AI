import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import type {
  ProductionAssetRef,
  ProductionProject
} from '../../types/productionStudio.ts';
import type { CallerActorContext } from '../externalStudioStore.ts';
import {
  getProductionProjectForActor,
  ProductionStudioError,
  readProjectAssetForActor,
  saveProjectAssetForActor
} from '../productionStudioStore.ts';
import {
  type AudioIntegrityReport,
  inspectAudioFileIntegrity
} from './audioIntegrityGuard.ts';
import { attachAudioAssetToProjectTimeline } from './voiceProductionService.ts';

const execFileAsync = promisify(execFile);

export type SoundEffectPresetId =
  | 'whoosh-transition'
  | 'soft-chime-reveal'
  | 'ui-pop-click'
  | 'cinematic-riser'
  | 'gentle-bell-ding'
  | 'ambient-nature-wind'
  | 'page-turn'
  | 'sub-bass-impact';

export type BackgroundMusicPresetId =
  | 'islamic-calm-ambient'
  | 'cinematic-documentary-pad'
  | 'uplifting-tech-pulse'
  | 'soft-storytelling-bed'
  | 'warm-acoustic-drone';

export interface SoundPresetDescriptor {
  presetId: string;
  role: 'sfx' | 'transition' | 'ambient' | 'background-music';
  title: string;
  mood: string;
  description: string;
  defaultDurationSec: number;
  license: string;
  source: string;
}

export const SOUND_EFFECT_PRESETS: SoundPresetDescriptor[] = [
  {
    presetId: 'whoosh-transition',
    role: 'transition',
    title: 'Airy Whoosh Transition',
    mood: 'smooth-transition',
    description: 'Band-passed filtered air sweep for smooth scene transitions.',
    defaultDurationSec: 0.75,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    source: 'VoiceLab FFmpeg Acoustic Synth Engine'
  },
  {
    presetId: 'soft-chime-reveal',
    role: 'sfx',
    title: 'Soft Harmonic Chime Reveal',
    mood: 'bright-clean',
    description: 'Warm C-major harmonic shimmer for title or stat card reveals.',
    defaultDurationSec: 1.4,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    source: 'VoiceLab FFmpeg Acoustic Synth Engine'
  },
  {
    presetId: 'ui-pop-click',
    role: 'sfx',
    title: 'Crisp UI Pop Click',
    mood: 'modern-ui',
    description: 'Short percussive pop for callouts, icons, and lower-third entrances.',
    defaultDurationSec: 0.35,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    source: 'VoiceLab FFmpeg Acoustic Synth Engine'
  },
  {
    presetId: 'cinematic-riser',
    role: 'transition',
    title: 'Cinematic Swell Riser',
    mood: 'dramatic-build',
    description: 'Smooth harmonic pitch-and-volume swell building into a headline reveal.',
    defaultDurationSec: 1.8,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    source: 'VoiceLab FFmpeg Acoustic Synth Engine'
  },
  {
    presetId: 'gentle-bell-ding',
    role: 'sfx',
    title: 'Gentle Meditation Bell',
    mood: 'calm-spiritual',
    description: 'Soft resonant metallic bell accent suitable for Islamic/educational storytelling.',
    defaultDurationSec: 2.0,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    source: 'VoiceLab FFmpeg Acoustic Synth Engine'
  },
  {
    presetId: 'ambient-nature-wind',
    role: 'ambient',
    title: 'Soft Breeze Ambience',
    mood: 'organic-calm',
    description: 'Gentle low-passed pink breeze texture for calm background atmosphere.',
    defaultDurationSec: 6.0,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    source: 'VoiceLab FFmpeg Acoustic Synth Engine'
  },
  {
    presetId: 'page-turn',
    role: 'transition',
    title: 'Soft Paper Brush Transition',
    mood: 'editorial-clean',
    description: 'Delicate filtered burst mimicking a chapter or card turn.',
    defaultDurationSec: 0.55,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    source: 'VoiceLab FFmpeg Acoustic Synth Engine'
  },
  {
    presetId: 'sub-bass-impact',
    role: 'sfx',
    title: 'Deep Sub-Bass Hit',
    mood: 'cinematic-impact',
    description: 'Controlled low-frequency thump for dramatic title slams.',
    defaultDurationSec: 1.1,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    source: 'VoiceLab FFmpeg Acoustic Synth Engine'
  }
];

export const BACKGROUND_MUSIC_PRESETS: SoundPresetDescriptor[] = [
  {
    presetId: 'islamic-calm-ambient',
    role: 'background-music',
    title: 'Serene Vocal-Style Ambient Pad (No Percussion)',
    mood: 'spiritual-calm',
    description: 'Gentle D-minor open-fifth ethereal drone pad designed to sit quietly beneath Bengali/Arabic narration.',
    defaultDurationSec: 15,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    source: 'VoiceLab FFmpeg Harmonic Bed Generator'
  },
  {
    presetId: 'cinematic-documentary-pad',
    role: 'background-music',
    title: 'Cinematic Documentary Atmospheric Pad',
    mood: 'documentary-warm',
    description: 'Slow-breathing C-minor cinematic stereo pad with warm low-passed overtones.',
    defaultDurationSec: 15,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    source: 'VoiceLab FFmpeg Harmonic Bed Generator'
  },
  {
    presetId: 'uplifting-tech-pulse',
    role: 'background-music',
    title: 'Uplifting Explainer Ambient Bed',
    mood: 'modern-explainer',
    description: 'Clean major-9th harmonic texture for product demos and tech tutorials.',
    defaultDurationSec: 15,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    source: 'VoiceLab FFmpeg Harmonic Bed Generator'
  },
  {
    presetId: 'soft-storytelling-bed',
    role: 'background-music',
    title: 'Warm Storytelling Background Bed',
    mood: 'warm-narrative',
    description: 'Gentle F-major chordal wash with subtle stereo movement that never competes with speech.',
    defaultDurationSec: 15,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    source: 'VoiceLab FFmpeg Harmonic Bed Generator'
  },
  {
    presetId: 'warm-acoustic-drone',
    role: 'ambient',
    title: 'Minimal Studio Room Tone & Warm Drone',
    mood: 'minimal-neutral',
    description: 'Subtle grounding stereo harmonic room bed for clean voice-first videos.',
    defaultDurationSec: 15,
    license: 'VoiceLab Studio Original (Royalty-Free / CC0)',
    source: 'VoiceLab FFmpeg Harmonic Bed Generator'
  }
];

export function listSoundAndMusicPresets(): {
  soundEffects: SoundPresetDescriptor[];
  backgroundMusic: SoundPresetDescriptor[];
} {
  return {
    soundEffects: SOUND_EFFECT_PRESETS,
    backgroundMusic: BACKGROUND_MUSIC_PRESETS
  };
}

function buildSfxFfmpegSpec(presetId: SoundEffectPresetId, durationSec: number): {
  inputFilter: string;
  afChain: string;
} {
  const d = Math.max(0.25, Math.min(12, durationSec));
  const fadeOutStart = Math.max(0.05, d - Math.min(0.4, d * 0.45));

  switch (presetId) {
    case 'whoosh-transition':
      return {
        inputFilter: `anoisesrc=color=pink:r=44100:d=${d.toFixed(2)}:a=0.85`,
        afChain: `bandpass=f=700:t=h:w=900,volume=5.5,afade=t=in:st=0:d=${(d * 0.42).toFixed(2)},afade=t=out:st=${(d * 0.48).toFixed(2)}:d=${(d * 0.52).toFixed(2)},alimiter=limit=0.85,aformat=channel_layouts=stereo`
      };
    case 'soft-chime-reveal':
      return {
        inputFilter: `aevalsrc='0.34*exp(-2.6*t)*sin(2*PI*523.25*t)+0.26*exp(-2.9*t)*sin(2*PI*659.25*t)+0.20*exp(-3.4*t)*sin(2*PI*783.99*t)+0.14*exp(-3.8*t)*sin(2*PI*1046.5*t)':s=44100:d=${d.toFixed(2)}:c=stereo`,
        afChain: `lowpass=f=4800,afade=t=in:st=0:d=0.03,afade=t=out:st=${fadeOutStart.toFixed(2)}:d=${(d - fadeOutStart).toFixed(2)},alimiter=limit=0.85`
      };
    case 'ui-pop-click':
      return {
        inputFilter: `aevalsrc='0.55*exp(-14*t)*sin(2*PI*(620-340*t)*t)':s=44100:d=${d.toFixed(2)}:c=stereo`,
        afChain: `highpass=f=120,lowpass=f=3200,afade=t=in:st=0:d=0.008,alimiter=limit=0.85`
      };
    case 'cinematic-riser':
      return {
        inputFilter: `aevalsrc='0.34*(t/${d.toFixed(2)})*(sin(2*PI*(110+190*t/${d.toFixed(2)})*t)+0.5*sin(2*PI*(220+380*t/${d.toFixed(2)})*t))':s=44100:d=${d.toFixed(2)}:c=stereo`,
        afChain: `lowpass=f=2400,afade=t=in:st=0:d=${(d * 0.7).toFixed(2)},afade=t=out:st=${Math.max(0.1, d - 0.16).toFixed(2)}:d=0.16,alimiter=limit=0.85`
      };
    case 'gentle-bell-ding':
      return {
        inputFilter: `aevalsrc='0.36*exp(-1.8*t)*sin(2*PI*440*t)+0.18*exp(-2.6*t)*sin(2*PI*880*t)+0.10*exp(-3.6*t)*sin(2*PI*1320*t)':s=44100:d=${d.toFixed(2)}:c=stereo`,
        afChain: `lowpass=f=3800,afade=t=in:st=0:d=0.02,afade=t=out:st=${fadeOutStart.toFixed(2)}:d=${(d - fadeOutStart).toFixed(2)},alimiter=limit=0.85`
      };
    case 'ambient-nature-wind':
      return {
        inputFilter: `anoisesrc=color=pink:r=44100:d=${d.toFixed(2)}:a=0.65`,
        afChain: `lowpass=f=650,highpass=f=60,volume=3.5,afade=t=in:st=0:d=0.9,afade=t=out:st=${Math.max(0.5, d - 1.1).toFixed(2)}:d=1.1,alimiter=limit=0.82,aformat=channel_layouts=stereo`
      };
    case 'page-turn':
      return {
        inputFilter: `anoisesrc=color=white:r=44100:d=${d.toFixed(2)}:a=0.72`,
        afChain: `bandpass=f=1800:t=h:w=1400,volume=3.5,afade=t=in:st=0:d=0.12,afade=t=out:st=${Math.max(0.15, d - 0.25).toFixed(2)}:d=0.25,alimiter=limit=0.85,aformat=channel_layouts=stereo`
      };
    case 'sub-bass-impact':
      return {
        inputFilter: `aevalsrc='0.60*exp(-3.8*t)*sin(2*PI*(92-36*min(t,0.4))*t)':s=44100:d=${d.toFixed(2)}:c=stereo`,
        afChain: `lowpass=f=220,afade=t=in:st=0:d=0.015,afade=t=out:st=${fadeOutStart.toFixed(2)}:d=${(d - fadeOutStart).toFixed(2)},alimiter=limit=0.88`
      };
  }
}

function buildBgmFfmpegSpec(presetId: BackgroundMusicPresetId, durationSec: number): {
  inputFilter: string;
  afChain: string;
} {
  const d = Math.max(3, Math.min(180, durationSec));
  const fadeIn = Math.min(1.6, d * 0.2);
  const fadeOut = Math.min(1.8, d * 0.22);
  const fadeOutStart = Math.max(fadeIn, d - fadeOut);

  let exprL = '';
  let exprR = '';

  switch (presetId) {
    case 'islamic-calm-ambient':
      // D2 (73.42), A2 (110), D3 (146.83), A3 (220), F3 (174.61) slow breathing pad
      exprL =
        '0.16*(0.75+0.25*sin(2*PI*0.14*t))*(sin(2*PI*146.83*t)+0.7*sin(2*PI*220.0*t)+0.45*sin(2*PI*293.66*t)+0.25*sin(2*PI*174.61*t))';
      exprR =
        '0.16*(0.75+0.25*cos(2*PI*0.13*t))*(sin(2*PI*147.2*t)+0.7*sin(2*PI*219.6*t)+0.45*sin(2*PI*294.1*t)+0.25*sin(2*PI*174.9*t))';
      break;
    case 'cinematic-documentary-pad':
      // C3 (130.81), G3 (196), Eb3 (155.56), Bb3 (233.08)
      exprL =
        '0.15*(0.72+0.28*sin(2*PI*0.18*t))*(sin(2*PI*130.81*t)+0.65*sin(2*PI*196.0*t)+0.42*sin(2*PI*155.56*t)+0.28*sin(2*PI*261.63*t))';
      exprR =
        '0.15*(0.72+0.28*cos(2*PI*0.16*t))*(sin(2*PI*131.1*t)+0.65*sin(2*PI*195.6*t)+0.42*sin(2*PI*155.9*t)+0.28*sin(2*PI*262.1*t))';
      break;
    case 'uplifting-tech-pulse':
      // C major 9th warm chord with subtle gentle pulse
      exprL =
        '0.14*(0.78+0.22*sin(2*PI*0.35*t))*(sin(2*PI*130.81*t)+0.55*sin(2*PI*196.0*t)+0.45*sin(2*PI*246.94*t)+0.35*sin(2*PI*293.66*t))';
      exprR =
        '0.14*(0.78+0.22*cos(2*PI*0.33*t))*(sin(2*PI*131.0*t)+0.55*sin(2*PI*196.3*t)+0.45*sin(2*PI*246.6*t)+0.35*sin(2*PI*294.0*t))';
      break;
    case 'soft-storytelling-bed':
      // F major warm storytelling bed
      exprL =
        '0.15*(0.76+0.24*sin(2*PI*0.15*t))*(sin(2*PI*174.61*t)+0.62*sin(2*PI*220.0*t)+0.50*sin(2*PI*261.63*t)+0.25*sin(2*PI*349.23*t))';
      exprR =
        '0.15*(0.76+0.24*cos(2*PI*0.14*t))*(sin(2*PI*174.9*t)+0.62*sin(2*PI*219.7*t)+0.50*sin(2*PI*262.0*t)+0.25*sin(2*PI*348.8*t))';
      break;
    case 'warm-acoustic-drone':
    default:
      exprL =
        '0.12*(0.82+0.18*sin(2*PI*0.11*t))*(sin(2*PI*110.0*t)+0.55*sin(2*PI*164.81*t)+0.32*sin(2*PI*220.0*t))';
      exprR =
        '0.12*(0.82+0.18*cos(2*PI*0.10*t))*(sin(2*PI*110.3*t)+0.55*sin(2*PI*165.1*t)+0.32*sin(2*PI*219.7*t))';
      break;
  }

  return {
    inputFilter: `aevalsrc=${exprL}|${exprR}:s=44100:d=${d.toFixed(2)}`,
    afChain: `lowpass=f=1150,highpass=f=55,afade=t=in:st=0:d=${fadeIn.toFixed(2)},afade=t=out:st=${fadeOutStart.toFixed(2)}:d=${fadeOut.toFixed(2)}`
  };
}

/**
 * Generates a royalty-free Sound Effect or Transition audio asset, validates it, saves to Project Assets,
 * and attaches it to the dedicated Sound Effects timeline track.
 */
export async function generateProjectSoundEffect(
  actor: CallerActorContext,
  params: {
    projectId: string;
    presetId: SoundEffectPresetId;
    startMs?: number;
    durationSec?: number;
    volume?: number;
    attachToTimeline?: boolean;
  }
): Promise<{
  preset: SoundPresetDescriptor;
  asset: ProductionAssetRef;
  integrity: AudioIntegrityReport;
  project: ProductionProject;
}> {
  const preset =
    SOUND_EFFECT_PRESETS.find((p) => p.presetId === params.presetId) || SOUND_EFFECT_PRESETS[0];
  const durationSec = Number(params.durationSec || preset.defaultDurationSec);
  const spec = buildSfxFfmpegSpec(preset.presetId as SoundEffectPresetId, durationSec);

  const tmpWav = path.join(
    os.tmpdir(),
    `voicelab_sfx_${preset.presetId}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}.wav`
  );

  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        spec.inputFilter,
        '-af',
        spec.afChain,
        '-ar',
        '44100',
        '-ac',
        '2',
        '-sample_fmt',
        's16',
        '-f',
        'wav',
        tmpWav
      ],
      { timeout: 15_000 }
    );

    const integrity = await inspectAudioFileIntegrity(tmpWav, {
      expectSpeechNarration: false,
      minDurationSec: 0.2,
      minSampleRateHz: 22050
    });
    if (!integrity.passed) {
      throw new ProductionStudioError(
        500,
        'SFX_GENERATION_INVALID',
        `Generated SFX failed integrity validation: ${integrity.summary}`
      );
    }

    const buffer = await fs.promises.readFile(tmpWav);
    const saved = await saveProjectAssetForActor(actor, params.projectId, {
      buffer,
      originalName: `sfx_${preset.presetId}_${Date.now()}.wav`,
      mimeType: 'audio/wav',
      sourceOrigin: 'embedded',
      durationSec: integrity.durationSec,
      voicelabVoiceName: `${preset.title} [${preset.role} · ${preset.license}]`
    });

    let project = saved.project;
    if (params.attachToTimeline !== false) {
      project = await attachAudioAssetToProjectTimeline({
        actor,
        projectId: params.projectId,
        asset: saved.asset,
        role: preset.role === 'ambient' ? 'ambient' : preset.role === 'transition' ? 'transition' : 'sfx',
        startMs: params.startMs ?? 0,
        durationMs: Math.round(integrity.durationSec * 1000),
        volume: params.volume ?? (preset.role === 'ambient' ? 0.16 : 0.42),
        replaceRoleTrackClips: false
      });
    }

    return { preset, asset: saved.asset, integrity, project };
  } finally {
    await fs.promises.unlink(tmpWav).catch(() => {});
  }
}

/**
 * Generates a royalty-free Background Music / Ambient Bed matching the project duration, validates it,
 * saves into Project Assets, and attaches it to the dedicated Background Music timeline track (never overwriting narration).
 */
export async function generateProjectBackgroundMusic(
  actor: CallerActorContext,
  params: {
    projectId: string;
    presetId?: BackgroundMusicPresetId;
    durationSec?: number;
    volume?: number;
    attachToTimeline?: boolean;
  }
): Promise<{
  preset: SoundPresetDescriptor;
  asset: ProductionAssetRef;
  integrity: AudioIntegrityReport;
  project: ProductionProject;
}> {
  const existing = getProductionProjectForActor(actor, params.projectId);
  const preset =
    BACKGROUND_MUSIC_PRESETS.find((p) => p.presetId === params.presetId) ||
    BACKGROUND_MUSIC_PRESETS[0];

  const defaultDurSec = Math.max(
    4,
    Math.min(180, Math.ceil((existing.timeline?.totalDurationMs || 12000) / 1000))
  );
  const durationSec = Number(params.durationSec || defaultDurSec);
  const spec = buildBgmFfmpegSpec(preset.presetId as BackgroundMusicPresetId, durationSec);

  const tmpWav = path.join(
    os.tmpdir(),
    `voicelab_bgm_${preset.presetId}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}.wav`
  );

  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        spec.inputFilter,
        '-af',
        spec.afChain,
        '-ar',
        '44100',
        '-ac',
        '2',
        '-sample_fmt',
        's16',
        '-f',
        'wav',
        tmpWav
      ],
      { timeout: 20_000 }
    );

    const integrity = await inspectAudioFileIntegrity(tmpWav, {
      expectSpeechNarration: false,
      minDurationSec: 1.5,
      minSampleRateHz: 22050
    });
    if (!integrity.passed) {
      throw new ProductionStudioError(
        500,
        'BGM_GENERATION_INVALID',
        `Generated background music failed integrity check: ${integrity.summary}`
      );
    }

    const buffer = await fs.promises.readFile(tmpWav);
    const saved = await saveProjectAssetForActor(actor, params.projectId, {
      buffer,
      originalName: `bgm_${preset.presetId}_${Date.now()}.wav`,
      mimeType: 'audio/wav',
      sourceOrigin: 'embedded',
      durationSec: integrity.durationSec,
      voicelabVoiceName: `${preset.title} [${preset.role} · ${preset.license}]`
    });

    let project = saved.project;
    if (params.attachToTimeline !== false) {
      project = await attachAudioAssetToProjectTimeline({
        actor,
        projectId: params.projectId,
        asset: saved.asset,
        role: preset.role === 'ambient' ? 'ambient' : 'background-music',
        startMs: 0,
        durationMs: Math.round(integrity.durationSec * 1000),
        volume: params.volume ?? 0.16,
        replaceRoleTrackClips: true
      });
    }

    return { preset, asset: saved.asset, integrity, project };
  } finally {
    await fs.promises.unlink(tmpWav).catch(() => {});
  }
}

/**
 * Mixes all active timeline audio tracks (Narration + Background Music with automatic voice ducking + SFX)
 * via real FFmpeg sidechain ducking & loudness normalization, validates the resulting mix, and saves
 * a mastered audio asset into Project Assets (preserving all individual editable tracks).
 */
export async function mixAndSynchronizeProjectAudio(
  actor: CallerActorContext,
  params: {
    projectId: string;
    narrationVolume?: number;
    musicVolume?: number;
    sfxVolume?: number;
    duckMusicUnderNarration?: boolean;
    fadeOutEndingSec?: number;
  }
): Promise<{
  mixedAsset: ProductionAssetRef;
  integrity: AudioIntegrityReport;
  tracksMixed: { narrationClips: number; musicClips: number; sfxClips: number };
  duckingApplied: boolean;
  project: ProductionProject;
}> {
  const project = getProductionProjectForActor(actor, params.projectId);
  const totalDurSec = Math.max(2, (project.timeline?.totalDurationMs || 10000) / 1000);
  const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'voicelab_audiomix_'));

  try {
    const narrationFiles: Array<{ path: string; startMs: number; volume: number }> = [];
    const musicFiles: Array<{ path: string; startMs: number; volume: number }> = [];
    const sfxFiles: Array<{ path: string; startMs: number; volume: number }> = [];

    const audioTracks = (project.timeline?.tracks || []).filter((t) => t.kind === 'audio' && !t.muted);
    let fileIdx = 0;

    for (const tr of audioTracks) {
      const tid = String(tr.trackId || '').toLowerCase();
      const tname = String(tr.name || '').toLowerCase();
      const trackIsNarration =
        tid.includes('narration') || tid === 'track_audio_main' || tname.includes('narration') || tname.includes('voice');
      const trackIsBgm =
        tid.includes('bgm') ||
        tid.includes('ambient') ||
        (!trackIsNarration && (tname.includes('music') || tname.includes('ambient')));
      const trackIsSfx =
        tid.includes('sfx') ||
        tid.includes('transition') ||
        (!trackIsNarration && (tname.includes('sfx') || tname.includes('sound effect')));

      for (const clip of tr.clips || []) {
        if (clip.muted || !clip.assetId) continue;
        const cid = String(clip.clipId || '').toLowerCase();
        const isNarrationClip = cid.startsWith('clip_narration_');
        const isBgmClip =
          !isNarrationClip &&
          (cid.startsWith('clip_background-music_') || cid.startsWith('clip_ambient_') || trackIsBgm);
        const isSfxClip =
          !isNarrationClip &&
          !isBgmClip &&
          (cid.startsWith('clip_sfx_') || cid.startsWith('clip_transition_') || trackIsSfx);
        try {
          const { buffer, filename } = await readProjectAssetForActor(
            actor,
            project.projectId,
            clip.assetId
          );
          const ext = path.extname(filename) || '.wav';
          const localPath = path.join(workDir, `in_${fileIdx++}${ext}`);
          await fs.promises.writeFile(localPath, buffer);
          const entry = {
            path: localPath,
            startMs: Math.max(0, Math.round(clip.startMs || 0)),
            volume: typeof clip.volume === 'number' ? clip.volume : isBgmClip ? 0.16 : isSfxClip ? 0.45 : 1.0
          };
          if (isBgmClip) musicFiles.push(entry);
          else if (isSfxClip) sfxFiles.push(entry);
          else narrationFiles.push(entry);
        } catch {
          // Skip missing clip
        }
      }
    }

    const totalClips = narrationFiles.length + musicFiles.length + sfxFiles.length;
    if (totalClips === 0) {
      throw new ProductionStudioError(
        400,
        'NO_AUDIO_CLIPS_TO_MIX',
        'No active audio clips found on project timeline to mix.'
      );
    }

    const ffmpegArgs: string[] = ['-y', '-v', 'error'];
    const filterParts: string[] = [];
    let inputCursor = 0;

    const addGroup = (
      items: Array<{ path: string; startMs: number; volume: number }>,
      groupLabel: string,
      gainMult: number
    ): string | null => {
      if (items.length === 0) return null;
      const labels: string[] = [];
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        ffmpegArgs.push('-i', it.path);
        const idx = inputCursor++;
        const lbl = `${groupLabel}_${i}`;
        const vol = Math.max(0.01, Math.min(2.0, it.volume * gainMult));
        const chain = [
          'aresample=44100',
          'aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo',
          `volume=${vol.toFixed(3)}`
        ];
        if (it.startMs > 0) {
          chain.push(`adelay=${it.startMs}|${it.startMs}`);
        }
        filterParts.push(`[${idx}:a]${chain.join(',')}[${lbl}]`);
        labels.push(`[${lbl}]`);
      }
      if (labels.length === 1) {
        filterParts.push(`${labels[0]}apad=whole_dur=${totalDurSec.toFixed(3)}[${groupLabel}_bus]`);
      } else {
        filterParts.push(
          `${labels.join('')}amix=inputs=${labels.length}:duration=longest,volume=${labels.length},apad=whole_dur=${totalDurSec.toFixed(3)}[${groupLabel}_bus]`
        );
      }
      return `[${groupLabel}_bus]`;
    };

    const narBus = addGroup(narrationFiles, 'nar', params.narrationVolume ?? 1.0);
    const musBus = addGroup(musicFiles, 'mus', params.musicVolume ?? 1.0);
    const sfxBus = addGroup(sfxFiles, 'sfx', params.sfxVolume ?? 1.0);

    const finalBuses: string[] = [];
    let duckingApplied = false;

    if (narBus && musBus && params.duckMusicUnderNarration !== false) {
      // Split narration into main voice bus + sidechain key to automatically duck background music
      filterParts.push(`${narBus}asplit=2[nar_main][nar_sc]`);
      filterParts.push(
        `${musBus}[nar_sc]sidechaincompress=threshold=0.025:ratio=6:attack=25:release=320:makeup=1[mus_ducked]`
      );
      finalBuses.push('[nar_main]', '[mus_ducked]');
      duckingApplied = true;
    } else {
      if (narBus) finalBuses.push(narBus);
      if (musBus) finalBuses.push(musBus);
    }
    if (sfxBus) finalBuses.push(sfxBus);

    const fadeOutSec = Math.max(0.15, Math.min(3.0, params.fadeOutEndingSec ?? 0.6));
    const fadeOutStart = Math.max(0.2, totalDurSec - fadeOutSec);

    if (finalBuses.length === 1) {
      filterParts.push(
        `${finalBuses[0]}atrim=0:${totalDurSec.toFixed(3)},afade=t=out:st=${fadeOutStart.toFixed(2)}:d=${fadeOutSec.toFixed(2)},alimiter=limit=0.95[mix_out]`
      );
    } else {
      filterParts.push(
        `${finalBuses.join('')}amix=inputs=${finalBuses.length}:duration=longest,volume=${finalBuses.length},atrim=0:${totalDurSec.toFixed(3)},afade=t=out:st=${fadeOutStart.toFixed(2)}:d=${fadeOutSec.toFixed(2)},alimiter=limit=0.95[mix_out]`
      );
    }

    const outPath = path.join(workDir, 'project_audio_master_mix.wav');
    ffmpegArgs.push(
      '-filter_complex',
      filterParts.join(';'),
      '-map',
      '[mix_out]',
      '-ar',
      '44100',
      '-ac',
      '2',
      '-sample_fmt',
      's16',
      '-f',
      'wav',
      outPath
    );

    await execFileAsync('ffmpeg', ffmpegArgs, { timeout: 30_000 });

    const integrity = await inspectAudioFileIntegrity(outPath, {
      expectSpeechNarration: false,
      minDurationSec: 0.5,
      minSampleRateHz: 22050
    });
    if (!integrity.passed) {
      throw new ProductionStudioError(
        500,
        'AUDIO_MIX_VALIDATION_FAILED',
        `Mixed project audio failed validation: ${integrity.summary}`
      );
    }

    const buffer = await fs.promises.readFile(outPath);
    const saved = await saveProjectAssetForActor(actor, project.projectId, {
      buffer,
      originalName: `voicelab_master_mix_${project.projectId}_${Date.now()}.wav`,
      mimeType: 'audio/wav',
      sourceOrigin: 'embedded',
      durationSec: integrity.durationSec,
      voicelabVoiceName: `Master Audio Mix (${narrationFiles.length} nar, ${musicFiles.length} bgm, ${sfxFiles.length} sfx${duckingApplied ? ', ducked' : ''})`
    });

    return {
      mixedAsset: saved.asset,
      integrity,
      tracksMixed: {
        narrationClips: narrationFiles.length,
        musicClips: musicFiles.length,
        sfxClips: sfxFiles.length
      },
      duckingApplied,
      project: saved.project
    };
  } finally {
    await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
