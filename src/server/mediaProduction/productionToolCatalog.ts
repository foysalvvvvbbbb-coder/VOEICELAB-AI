import type { DevPermissionTier, DevToolName } from '../../types/productionDevMode.ts';
import type { CallerActorContext } from '../externalStudioStore.ts';
import { resolveRuntimeGeminiApiKey } from '../aiPipelines.ts';
import { detectFfmpegCapabilities } from '../phase6/renderQueueStore.ts';
import { listPronunciationEntriesForActor } from './pronunciationDictionaryStore.ts';
import { listSharedLibraryAssets } from './sharedAssetLibrary.ts';
import { listSoundAndMusicPresets } from './soundAudioProductionService.ts';
import { listAvailableVoiceStudioCapabilities } from './voiceProductionService.ts';

export type ProductionToolAvailability = 'available' | 'degraded' | 'unavailable';

export interface ProductionToolCatalogEntry {
  toolId: string;
  agentToolName: string;
  name: string;
  module:
    | 'registry'
    | 'voice-tts'
    | 'voice-cloning'
    | 'voice-over'
    | 'subtitle-srt'
    | 'sound-effects'
    | 'background-music'
    | 'audio-mixing'
    | 'asset-library'
    | 'pronunciation-lexicon'
    | 'scenes-graphics-animation'
    | 'rendering-validation'
    | 'sensitive-restricted';
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  requiredPermission: DevToolName;
  permissionTier: DevPermissionTier;
  providerDependencies: string[];
  supportedFileTypes: string[];
  availabilityStatus: ProductionToolAvailability;
  availabilityReason: string;
  errorHandling: string;
  usageCount: number;
}

const runtimeToolUsageCounters = new Map<string, number>();

export function recordProductionToolUsage(toolId: string): void {
  runtimeToolUsageCounters.set(toolId, (runtimeToolUsageCounters.get(toolId) || 0) + 1);
}

export function getProductionToolUsageCount(toolId: string): number {
  return runtimeToolUsageCounters.get(toolId) || 0;
}

/**
 * Discovers ALL live VoiceLab AI production tools with honest runtime availability checks.
 * Never reports unavailable or unconfigured capabilities as active.
 */
export async function discoverProductionToolRegistryForActor(
  actor: CallerActorContext
): Promise<{
  discoveredAt: string;
  summary: {
    totalTools: number;
    availableTools: number;
    degradedTools: number;
    unavailableTools: number;
    ffmpegAvailable: boolean;
    ffprobeAvailable: boolean;
    authorizedClonedVoicesCount: number;
    sharedLibraryAssetsCount: number;
    pronunciationEntriesCount: number;
  };
  tools: ProductionToolCatalogEntry[];
}> {
  const ffmpegCaps = await detectFfmpegCapabilities();
  const voiceCaps = listAvailableVoiceStudioCapabilities(actor);
  const sharedAssets = listSharedLibraryAssets();
  const lexiconEntries = listPronunciationEntriesForActor(actor);
  const soundPresets = listSoundAndMusicPresets();
  const geminiKey = resolveRuntimeGeminiApiKey();
  const geminiReady = Boolean(geminiKey && geminiKey !== 'MY_GEMINI_API_KEY' && geminiKey.length > 16);

  const ffmpegReady = Boolean(ffmpegCaps.ffmpegAvailable && ffmpegCaps.ffprobeAvailable);
  const clonedVoicesReady = voiceCaps.authorizedClonedVoices.filter((v) => v.hasConditioningAudio).length;

  const tools: ProductionToolCatalogEntry[] = [
    {
      toolId: 'prod.voice.list_capabilities',
      agentToolName: 'voice_list_capabilities',
      name: 'Voice Studio Capability Discovery',
      module: 'voice-tts',
      description:
        'List available built-in neural TTS voices (Bangla/English/Hindi/Arabic), authorized & consented saved cloned voices, and connected External Voice Studio providers.',
      inputSchema: { type: 'object', properties: {} },
      outputSchema: {
        type: 'object',
        properties: {
          ttsEngines: { type: 'array' },
          builtinNeuralVoices: { type: 'array' },
          authorizedClonedVoices: { type: 'array' },
          externalProviders: { type: 'array' }
        }
      },
      requiredPermission: 'use_voice_studio_tts',
      permissionTier: 'level1-read-inspect',
      providerDependencies: ['msedge-tts', 'voicelab-voice-vault', 'external-voice-studio'],
      supportedFileTypes: ['audio/wav', 'audio/mpeg'],
      availabilityStatus: 'available',
      availabilityReason: `${voiceCaps.builtinNeuralVoices.length} neural voices, ${clonedVoicesReady} consented cloned voices, ${voiceCaps.externalProviders.length} external keys.`,
      errorHandling: 'Returns structured capability status without exposing raw API keys.',
      usageCount: getProductionToolUsageCount('prod.voice.list_capabilities')
    },
    {
      toolId: 'prod.voice.generate_tts',
      agentToolName: 'voice_generate_tts',
      name: 'Text-to-Speech (Validated Neural TTS)',
      module: 'voice-tts',
      description:
        'Generate natural speech from script using built-in Neural TTS or connected External Voice Studio, consulting Pronunciation Dictionary (without altering original display text), validating every chunk for speech integrity (zero "po-po-po" tones), and saving directly into Project Assets & Timeline.',
      inputSchema: {
        type: 'object',
        required: ['text'],
        properties: {
          text: { type: 'string' },
          language: { type: 'string', enum: ['bn', 'en', 'hi', 'ar'] },
          voiceId: { type: 'string' },
          speakingSpeed: { type: 'number' },
          emotionStyle: { type: 'string', enum: ['neutral', 'calm', 'enthusiastic', 'serious', 'storytelling'] },
          attachToTimeline: { type: 'boolean' }
        }
      },
      outputSchema: {
        type: 'object',
        properties: {
          assetId: { type: 'string' },
          durationSec: { type: 'number' },
          engineUsed: { type: 'string' },
          integrityPassed: { type: 'boolean' },
          pronunciationAppliedCount: { type: 'number' }
        }
      },
      requiredPermission: 'use_voice_studio_tts',
      permissionTier: 'level2-modify-execute',
      providerDependencies: ['msedge-tts', 'ffmpeg', 'ffprobe'],
      supportedFileTypes: ['audio/wav'],
      availabilityStatus: ffmpegReady ? 'available' : 'unavailable',
      availabilityReason: ffmpegReady
        ? 'Live neural TTS (Bangla/English/Hindi/Arabic) + FFmpeg PCM validation ready.'
        : 'FFmpeg/FFprobe missing in runtime.',
      errorHandling: 'Per-chunk speech integrity verification with selective retry (up to 2x). Refuses fake oscillator fallback.',
      usageCount: getProductionToolUsageCount('prod.voice.generate_tts')
    },
    {
      toolId: 'prod.voice.clone_speak',
      agentToolName: 'voice_clone_speak',
      name: 'Authorized Cloned Voice Speech Synthesis',
      module: 'voice-cloning',
      description:
        'Synthesize speech using an authorized, consented saved VoiceLab cloned voice profile while enforcing ownership, explicit speaker consent, and same-language compatibility.',
      inputSchema: {
        type: 'object',
        required: ['savedVoiceId', 'text'],
        properties: {
          savedVoiceId: { type: 'string' },
          text: { type: 'string' },
          language: { type: 'string', enum: ['bn', 'hi', 'en'] },
          speakingSpeed: { type: 'number' },
          attachToTimeline: { type: 'boolean' }
        }
      },
      outputSchema: {
        type: 'object',
        properties: {
          assetId: { type: 'string' },
          voiceUsed: { type: 'string' },
          durationSec: { type: 'number' },
          integrityPassed: { type: 'boolean' }
        }
      },
      requiredPermission: 'use_voice_cloning_authorized',
      permissionTier: 'level2-modify-execute',
      providerDependencies: ['voicelab-voice-vault', 'cosyvoice3-indicf5-cloning', 'ffmpeg'],
      supportedFileTypes: ['audio/wav'],
      availabilityStatus:
        !ffmpegReady
          ? 'unavailable'
          : clonedVoicesReady > 0
          ? 'available'
          : 'degraded',
      availabilityReason:
        !ffmpegReady
          ? 'FFmpeg/FFprobe required for voice cloning pipeline.'
          : clonedVoicesReady > 0
          ? `${clonedVoicesReady} authorized & consented saved voice profile(s) available.`
          : 'No consented saved voice profile found for this user yet (save a voice in Voice Cloning Studio first).',
      errorHandling: 'Blocks unauthorized/unconsented voices with HTTP 403; validates output audio integrity.',
      usageCount: getProductionToolUsageCount('prod.voice.clone_speak')
    },
    {
      toolId: 'prod.voice.produce_voiceover',
      agentToolName: 'voice_produce_voiceover',
      name: 'Autonomous Multi-Scene Voice-Over Producer',
      module: 'voice-over',
      description:
        'Generate, validate, merge, and synchronize a complete multi-scene voice-over track from the active project script, applying the Pronunciation Dictionary and attaching directly to the Narration timeline track.',
      inputSchema: {
        type: 'object',
        properties: {
          language: { type: 'string' },
          voiceId: { type: 'string' },
          speakingSpeed: { type: 'number' },
          emotionStyle: { type: 'string' },
          syncSceneDurationsToSpeech: { type: 'boolean' }
        }
      },
      outputSchema: {
        type: 'object',
        properties: {
          assetId: { type: 'string' },
          durationSec: { type: 'number' },
          segmentsCount: { type: 'number' },
          integrityPassed: { type: 'boolean' }
        }
      },
      requiredPermission: 'use_voice_studio_tts',
      permissionTier: 'level2-modify-execute',
      providerDependencies: ['msedge-tts', 'ffmpeg', 'ffprobe', 'pronunciation-lexicon'],
      supportedFileTypes: ['audio/wav'],
      availabilityStatus: ffmpegReady ? 'available' : 'unavailable',
      availabilityReason: ffmpegReady
        ? 'Full per-scene voice-over generation, integrity QA, and timeline sync active.'
        : 'FFmpeg/FFprobe missing.',
      errorHandling: 'Retries only failed scene segments; preserves original project script untouched.',
      usageCount: getProductionToolUsageCount('prod.voice.produce_voiceover')
    },
    {
      toolId: 'prod.subtitle.generate_srt',
      agentToolName: 'subtitle_generate_srt',
      name: 'Subtitle & SRT Studio (Generate, Align & Import)',
      module: 'subtitle-srt',
      description:
        'Generate synchronized SRT subtitles from narration audio (ASR when configured, or acoustic-aligned script-to-SRT preserving exact Bengali/Arabic/English spelling), validate sync & coverage, backup prior version, and import directly into Project Subtitle Assets & Timeline.',
      inputSchema: {
        type: 'object',
        properties: {
          audioAssetId: { type: 'string' },
          language: { type: 'string' },
          preferAsr: { type: 'boolean' },
          burnedInEnabled: { type: 'boolean' },
          stylePreset: { type: 'string' },
          position: { type: 'string', enum: ['bottom', 'center', 'top'] }
        }
      },
      outputSchema: {
        type: 'object',
        properties: {
          method: { type: 'string' },
          assetId: { type: 'string' },
          cueCount: { type: 'number' },
          validationPassed: { type: 'boolean' }
        }
      },
      requiredPermission: 'use_subtitle_srt_studio',
      permissionTier: 'level2-modify-execute',
      providerDependencies: geminiReady ? ['ffmpeg', 'ffprobe', 'gemini-asr'] : ['ffmpeg', 'ffprobe'],
      supportedFileTypes: ['application/x-subrip', 'text/vtt'],
      availabilityStatus: ffmpegReady ? 'available' : 'unavailable',
      availabilityReason: ffmpegReady
        ? geminiReady
          ? 'Both Audio-to-SRT ASR and Acoustic-Aligned Script SRT active.'
          : 'Acoustic-Aligned Script SRT active (Audio-to-SRT ASR activates when GEMINI_API_KEY is configured).'
        : 'FFmpeg/FFprobe missing.',
      errorHandling: 'Validates zero overlaps, word coverage, and timing bounds; creates project backup before overwrite.',
      usageCount: getProductionToolUsageCount('prod.subtitle.generate_srt')
    },
    {
      toolId: 'prod.subtitle.validate_sync',
      agentToolName: 'subtitle_validate_sync',
      name: 'Subtitle vs. Narration Sync Validator',
      module: 'subtitle-srt',
      description:
        'Compare active project subtitles against narration script and timeline duration to detect missing words, repeated cues, overlaps, and timing drift.',
      inputSchema: { type: 'object', properties: {} },
      outputSchema: {
        type: 'object',
        properties: {
          valid: { type: 'boolean' },
          wordCoverageRatio: { type: 'number' },
          overlapCount: { type: 'number' },
          issues: { type: 'array' }
        }
      },
      requiredPermission: 'use_subtitle_srt_studio',
      permissionTier: 'level1-read-inspect',
      providerDependencies: ['production-studio-store'],
      supportedFileTypes: ['application/x-subrip'],
      availabilityStatus: 'available',
      availabilityReason: 'Ready to inspect active project subtitles and narration alignment.',
      errorHandling: 'Read-only diagnostic validation.',
      usageCount: getProductionToolUsageCount('prod.subtitle.validate_sync')
    },
    {
      toolId: 'prod.audio.generate_sfx',
      agentToolName: 'audio_generate_sfx',
      name: 'Sound Effects & Transition Audio Generator',
      module: 'sound-effects',
      description:
        'Generate royalty-free scene-context sound effects and transition swooshes/chimes/impacts and attach them cleanly to the separated Sound Effects timeline track.',
      inputSchema: {
        type: 'object',
        required: ['presetId'],
        properties: {
          presetId: {
            type: 'string',
            enum: soundPresets.soundEffects.map((p) => p.presetId)
          },
          startMs: { type: 'number' },
          durationSec: { type: 'number' },
          volume: { type: 'number' }
        }
      },
      outputSchema: {
        type: 'object',
        properties: {
          assetId: { type: 'string' },
          role: { type: 'string' },
          license: { type: 'string' },
          durationSec: { type: 'number' }
        }
      },
      requiredPermission: 'use_sound_music_studio',
      permissionTier: 'level2-modify-execute',
      providerDependencies: ['ffmpeg', 'ffprobe'],
      supportedFileTypes: ['audio/wav'],
      availabilityStatus: ffmpegReady ? 'available' : 'unavailable',
      availabilityReason: ffmpegReady
        ? `${soundPresets.soundEffects.length} royalty-free SFX/transition presets ready.`
        : 'FFmpeg unavailable.',
      errorHandling: 'Validates generated WAV with FFprobe + PCM integrity check before attaching.',
      usageCount: getProductionToolUsageCount('prod.audio.generate_sfx')
    },
    {
      toolId: 'prod.audio.generate_music',
      agentToolName: 'audio_generate_music',
      name: 'Background Music & Ambient Bed Generator',
      module: 'background-music',
      description:
        'Generate royalty-free mood-matched stereo background music or ambient beds matched to video duration and attach them to the separated Background Music track (never overwriting narration).',
      inputSchema: {
        type: 'object',
        properties: {
          presetId: {
            type: 'string',
            enum: soundPresets.backgroundMusic.map((p) => p.presetId)
          },
          durationSec: { type: 'number' },
          volume: { type: 'number' }
        }
      },
      outputSchema: {
        type: 'object',
        properties: {
          assetId: { type: 'string' },
          role: { type: 'string' },
          license: { type: 'string' },
          durationSec: { type: 'number' }
        }
      },
      requiredPermission: 'use_sound_music_studio',
      permissionTier: 'level2-modify-execute',
      providerDependencies: ['ffmpeg', 'ffprobe'],
      supportedFileTypes: ['audio/wav'],
      availabilityStatus: ffmpegReady ? 'available' : 'unavailable',
      availabilityReason: ffmpegReady
        ? `${soundPresets.backgroundMusic.length} royalty-free BGM/ambient presets ready.`
        : 'FFmpeg unavailable.',
      errorHandling: 'Validates stereo PCM output and tags source/license explicitly.',
      usageCount: getProductionToolUsageCount('prod.audio.generate_music')
    },
    {
      toolId: 'prod.audio.mix_tracks',
      agentToolName: 'audio_mix_tracks',
      name: 'Multi-Track Audio Mixer with Narration Ducking',
      module: 'audio-mixing',
      description:
        'Mix active Narration, Background Music (with automatic FFmpeg sidechain ducking under speech), and Sound Effects with clean fade-outs and limiting, saving a verified master mix while keeping individual clips editable.',
      inputSchema: {
        type: 'object',
        properties: {
          narrationVolume: { type: 'number' },
          musicVolume: { type: 'number' },
          sfxVolume: { type: 'number' },
          duckMusicUnderNarration: { type: 'boolean' },
          fadeOutEndingSec: { type: 'number' }
        }
      },
      outputSchema: {
        type: 'object',
        properties: {
          mixedAssetId: { type: 'string' },
          duckingApplied: { type: 'boolean' },
          tracksMixed: { type: 'object' },
          integrityPassed: { type: 'boolean' }
        }
      },
      requiredPermission: 'use_sound_music_studio',
      permissionTier: 'level2-modify-execute',
      providerDependencies: ['ffmpeg', 'ffprobe'],
      supportedFileTypes: ['audio/wav'],
      availabilityStatus: ffmpegReady ? 'available' : 'unavailable',
      availabilityReason: ffmpegReady
        ? 'FFmpeg multi-track amix + sidechaincompress narration ducking ready.'
        : 'FFmpeg unavailable.',
      errorHandling: 'Preserves individual tracks; rejects silent or clipped mixes.',
      usageCount: getProductionToolUsageCount('prod.audio.mix_tracks')
    },
    {
      toolId: 'prod.assets.browse_library',
      agentToolName: 'assets_browse_library',
      name: 'Shared Reusable Starter Asset Library Browser',
      module: 'asset-library',
      description:
        'Browse and search original royalty-free reusable visual assets (backgrounds, gradients/textures, motion graphics, title templates, lower-thirds, icons, decorative elements, transition overlays, scene templates, typography styles, intro/outro).',
      inputSchema: {
        type: 'object',
        properties: {
          category: { type: 'string' },
          query: { type: 'string' }
        }
      },
      outputSchema: {
        type: 'object',
        properties: {
          total: { type: 'number' },
          assets: { type: 'array' }
        }
      },
      requiredPermission: 'use_asset_library',
      permissionTier: 'level1-read-inspect',
      providerDependencies: ['voicelab-shared-asset-library'],
      supportedFileTypes: ['image/png', 'image/svg+xml'],
      availabilityStatus: 'available',
      availabilityReason: `${sharedAssets.length} original royalty-free reusable assets across 11 categories ready.`,
      errorHandling: 'Read-only metadata & search; shared assets are protected from agent deletion.',
      usageCount: getProductionToolUsageCount('prod.assets.browse_library')
    },
    {
      toolId: 'prod.assets.use_library_asset',
      agentToolName: 'assets_use_library_asset',
      name: 'Duplicate Shared Library Asset into Project & Scene',
      module: 'asset-library',
      description:
        'Safely duplicate a Shared Library asset into the active project storage (rasterizing high-res PNG or SVG copy) and optionally attach it directly to a target scene without modifying the shared original.',
      inputSchema: {
        type: 'object',
        required: ['libraryAssetId'],
        properties: {
          libraryAssetId: { type: 'string' },
          attachToSceneId: { type: 'string' },
          layerRole: { type: 'string', enum: ['background', 'overlay', 'graphic'] },
          customHeadline: { type: 'string' },
          customSubtitle: { type: 'string' }
        }
      },
      outputSchema: {
        type: 'object',
        properties: {
          projectAssetId: { type: 'string' },
          attachedLayerId: { type: 'string' },
          sharedOriginalProtected: { type: 'boolean' }
        }
      },
      requiredPermission: 'use_asset_library',
      permissionTier: 'level2-modify-execute',
      providerDependencies: ['voicelab-shared-asset-library', '@resvg/resvg-js'],
      supportedFileTypes: ['image/png', 'image/svg+xml'],
      availabilityStatus: 'available',
      availabilityReason: 'Isolated copy-on-use materialization with @resvg/resvg-js PNG rasterization ready.',
      errorHandling: 'Never mutates or deletes shared originals.',
      usageCount: getProductionToolUsageCount('prod.assets.use_library_asset')
    },
    {
      toolId: 'prod.lexicon.query_and_apply',
      agentToolName: 'lexicon_query_and_apply',
      name: 'Pronunciation Dictionary & Voice Lexicon Lookup',
      module: 'pronunciation-lexicon',
      description:
        'Consult the shared Pronunciation Dictionary (Bengali, Arabic, Islamic, English, Hindi, Technical, Custom) to generate a TTS-safe spoken script and detect missing terms while strictly preserving the original display/subtitle script.',
      inputSchema: {
        type: 'object',
        properties: {
          scriptText: { type: 'string' },
          language: { type: 'string' },
          category: { type: 'string' },
          query: { type: 'string' }
        }
      },
      outputSchema: {
        type: 'object',
        properties: {
          originalScript: { type: 'string' },
          spokenScript: { type: 'string' },
          appliedEntries: { type: 'array' },
          suggestedMissingEntries: { type: 'array' }
        }
      },
      requiredPermission: 'use_pronunciation_lexicon',
      permissionTier: 'level1-read-inspect',
      providerDependencies: ['voicelab-pronunciation-store'],
      supportedFileTypes: ['application/json'],
      availabilityStatus: 'available',
      availabilityReason: `${lexiconEntries.length} pronunciation entries active (Bengali/Arabic/Islamic/English/Technical).`,
      errorHandling: 'Non-destructive; never mutates original script text.',
      usageCount: getProductionToolUsageCount('prod.lexicon.query_and_apply')
    },
    {
      toolId: 'prod.lexicon.save_entry',
      agentToolName: 'lexicon_save_entry',
      name: 'Save Custom Pronunciation Dictionary Entry',
      module: 'pronunciation-lexicon',
      description:
        'Add or update a reusable custom pronunciation entry (original word, preferred spoken form, phonetic guide, language, category, preferred spelling, notes) shared between user and agent.',
      inputSchema: {
        type: 'object',
        required: ['originalWord', 'preferredPronunciation'],
        properties: {
          originalWord: { type: 'string' },
          preferredPronunciation: { type: 'string' },
          phoneticGuide: { type: 'string' },
          language: { type: 'string' },
          category: { type: 'string' },
          context: { type: 'string' },
          preferredSpelling: { type: 'string' },
          notes: { type: 'string' }
        }
      },
      outputSchema: {
        type: 'object',
        properties: {
          entryId: { type: 'string' },
          saved: { type: 'boolean' }
        }
      },
      requiredPermission: 'use_pronunciation_lexicon',
      permissionTier: 'level2-modify-execute',
      providerDependencies: ['voicelab-pronunciation-store'],
      supportedFileTypes: ['application/json'],
      availabilityStatus: 'available',
      availabilityReason: 'Persistent per-user + Firestore vault backed lexicon store active.',
      errorHandling: 'Validates inputs and prevents overwriting protected system seeds.',
      usageCount: getProductionToolUsageCount('prod.lexicon.save_entry')
    },
    {
      toolId: 'prod.render.video_and_validate',
      agentToolName: 'studio_render_video',
      name: 'Cloud FFmpeg Video Renderer & Real Quality Gate',
      module: 'rendering-validation',
      description:
        'Render the active project to MP4/WebM via FFmpeg with NotoSansBengali shaping, multi-track audio mixing, and automated post-render QA (frame luma/distinctness, Bengali glyph verification, audio sync & anti-synthetic speech integrity).',
      inputSchema: {
        type: 'object',
        properties: {
          qualityProfile: { type: 'string', enum: ['preview-fast', 'final-standard', 'final-high'] },
          waitForCompletion: { type: 'boolean' }
        }
      },
      outputSchema: {
        type: 'object',
        properties: {
          jobId: { type: 'string' },
          status: { type: 'string' },
          downloadUrl: { type: 'string' },
          qualityReport: { type: 'object' }
        }
      },
      requiredPermission: 'render_and_validate_video',
      permissionTier: 'level2-modify-execute',
      providerDependencies: ['ffmpeg', 'ffprobe', '@resvg/resvg-js', 'NotoSansBengali-TTF'],
      supportedFileTypes: ['video/mp4', 'video/webm', 'video/quicktime'],
      availabilityStatus: ffmpegReady ? 'available' : 'unavailable',
      availabilityReason: ffmpegReady
        ? `FFmpeg (${ffmpegCaps.ffmpegVersion || 'ready'}) + Bengali TTF + real quality validator active.`
        : 'FFmpeg unavailable in container.',
      errorHandling: 'Fails render honestly if frames are blank, Bengali glyphs missing, or narration audio is silent/synthetic.',
      usageCount: getProductionToolUsageCount('prod.render.video_and_validate')
    },
    {
      toolId: 'prod.sensitive.credentials_and_shared_delete',
      agentToolName: 'sensitive_operation_boundary',
      name: 'Sensitive Security Boundary (Credentials, Shared Asset Deletion, External Publish)',
      module: 'sensitive-restricted',
      description:
        'Server-enforced security boundary separating ordinary media production from sensitive operations: API key/credential management, deleting shared library assets, unauthorized third-party voice cloning, and external publishing.',
      inputSchema: { type: 'object', properties: {} },
      outputSchema: { type: 'object', properties: { allowed: { type: 'boolean' } } },
      requiredPermission: 'manage_provider_credentials',
      permissionTier: 'level3-sensitive',
      providerDependencies: ['server-policy-guard'],
      supportedFileTypes: [],
      availabilityStatus: 'unavailable',
      availabilityReason: 'Explicit user authorization required in Security Settings; raw API keys are never exposed to AI Agents.',
      errorHandling: 'Always blocked for autonomous agent execution.',
      usageCount: 0
    }
  ];

  const availableTools = tools.filter((t) => t.availabilityStatus === 'available').length;
  const degradedTools = tools.filter((t) => t.availabilityStatus === 'degraded').length;
  const unavailableTools = tools.filter((t) => t.availabilityStatus === 'unavailable').length;

  return {
    discoveredAt: new Date().toISOString(),
    summary: {
      totalTools: tools.length,
      availableTools,
      degradedTools,
      unavailableTools,
      ffmpegAvailable: ffmpegCaps.ffmpegAvailable,
      ffprobeAvailable: ffmpegCaps.ffprobeAvailable,
      authorizedClonedVoicesCount: clonedVoicesReady,
      sharedLibraryAssetsCount: sharedAssets.length,
      pronunciationEntriesCount: lexiconEntries.length
    },
    tools
  };
}
