import type {
  ExternalProviderDescriptor,
  ExternalProviderId,
  ExternalProviderModelDescriptor
} from '../../types/externalStudio.ts';

export const EXTERNAL_PROVIDER_IDS: ExternalProviderId[] = [
  'elevenlabs',
  'openai',
  'google_cloud_tts',
  'azure_speech',
  'amazon_polly',
  'cartesia',
  'playht',
  'murf_ai',
  'resemble_ai',
  'fish_audio'
];

export const EXTERNAL_PROVIDER_CATALOG: ExternalProviderDescriptor[] = [
  {
    id: 'elevenlabs',
    name: 'ElevenLabs',
    shortName: 'ElevenLabs',
    tagline: 'Multilingual v2, v3, Flash v2.5, Instant Voice Cloning & Scribe STT',
    websiteDomain: 'elevenlabs.io',
    supportsVoiceLibrary: true,
    supportsVoiceCloning: true,
    supportsCloneDeletion: true,
    supportsNativeStt: true,
    supportsRemoteQuota: true,
    nativeSttLabel: 'ElevenLabs Scribe v1 (Word Timestamps)',
    bengaliSupportLevel: 'multilingual',
    bengaliSupportNote:
      'Supports Bengali via eleven_v3 and eleven_multilingual_v2 / eleven_flash_v2_5 depending on your ElevenLabs plan.',
    cloningSupportNote:
      'Instant Voice Cloning (POST /v1/voices/add) supported. Cloned voices belong strictly to the connected API key.',
    credentialFields: [
      {
        key: 'apiKey',
        label: 'ElevenLabs API Key',
        placeholder: 'sk_... or xi-api-key',
        secret: true,
        required: true,
        helperText: 'Encrypted with AES-256-GCM on backend before storage.'
      }
    ],
    defaultModels: [
      {
        modelId: 'eleven_multilingual_v2',
        name: 'Eleven Multilingual v2',
        description: 'High-consistency multilingual speech with stability, similarity, style & speaker boost.',
        supportsBengali: true,
        languagesLabel: '29+ Languages (incl. Bengali, Hindi, English)',
        maxCharsPerRequest: 10000,
        parameters: {
          stability: true,
          similarityBoost: true,
          style: true,
          useSpeakerBoost: true,
          speed: true,
          speedMin: 0.7,
          speedMax: 1.2,
          pitch: false,
          instructions: false,
          voiceStyleTag: false,
          emotion: false
        }
      },
      {
        modelId: 'eleven_v3',
        name: 'Eleven v3 (Alpha Expressive)',
        description: 'Latest expressive multilingual model supporting 70+ languages including Bengali.',
        supportsBengali: true,
        languagesLabel: '70+ Languages (incl. Bengali, Hindi, English)',
        maxCharsPerRequest: 5000,
        parameters: {
          stability: true,
          similarityBoost: false,
          style: false,
          useSpeakerBoost: false,
          speed: false,
          pitch: false,
          instructions: false,
          voiceStyleTag: false,
          emotion: false
        }
      },
      {
        modelId: 'eleven_flash_v2_5',
        name: 'Eleven Flash v2.5',
        description: 'Ultra-low latency (~75ms) multilingual synthesis across 32 languages.',
        supportsBengali: true,
        languagesLabel: '32 Languages (incl. Bengali, Hindi, English)',
        maxCharsPerRequest: 40000,
        parameters: {
          stability: true,
          similarityBoost: true,
          style: false,
          useSpeakerBoost: false,
          speed: true,
          speedMin: 0.7,
          speedMax: 1.2,
          pitch: false,
          instructions: false,
          voiceStyleTag: false,
          emotion: false
        }
      },
      {
        modelId: 'eleven_turbo_v2_5',
        name: 'Eleven Turbo v2.5',
        description: 'Balanced speed & quality across 32 languages.',
        supportsBengali: true,
        languagesLabel: '32 Languages',
        maxCharsPerRequest: 40000,
        parameters: {
          stability: true,
          similarityBoost: true,
          style: false,
          useSpeakerBoost: false,
          speed: true,
          speedMin: 0.7,
          speedMax: 1.2,
          pitch: false,
          instructions: false,
          voiceStyleTag: false,
          emotion: false
        }
      }
    ]
  },
  {
    id: 'openai',
    name: 'OpenAI Audio',
    shortName: 'OpenAI',
    tagline: 'GPT-4o Mini TTS, TTS-1 HD & Whisper / GPT-4o Transcribe',
    websiteDomain: 'platform.openai.com',
    supportsVoiceLibrary: true,
    supportsVoiceCloning: false,
    supportsCloneDeletion: false,
    supportsNativeStt: true,
    supportsRemoteQuota: false,
    nativeSttLabel: 'OpenAI Whisper-1 (Segment/Word Timestamps)',
    bengaliSupportLevel: 'multilingual',
    bengaliSupportNote:
      'GPT-4o Mini TTS & Whisper-1 accept Bengali Unicode text with multilingual voice steering.',
    cloningSupportNote:
      'OpenAI public Audio API does not expose arbitrary voice cloning uploads.',
    credentialFields: [
      {
        key: 'apiKey',
        label: 'OpenAI API Key',
        placeholder: 'sk-proj-...',
        secret: true,
        required: true
      }
    ],
    defaultModels: [
      {
        modelId: 'gpt-4o-mini-tts',
        name: 'GPT-4o Mini TTS',
        description: 'Steerable neural TTS supporting tone/delivery instructions and speed.',
        supportsBengali: true,
        languagesLabel: 'Multilingual (incl. Bengali, Hindi, English)',
        maxCharsPerRequest: 4096,
        parameters: {
          stability: false,
          similarityBoost: false,
          style: false,
          useSpeakerBoost: false,
          speed: true,
          speedMin: 0.25,
          speedMax: 4.0,
          pitch: false,
          instructions: true,
          voiceStyleTag: false,
          emotion: false
        }
      },
      {
        modelId: 'tts-1-hd',
        name: 'OpenAI TTS-1 HD',
        description: 'High-definition speech synthesis optimized for fidelity.',
        supportsBengali: true,
        languagesLabel: 'Multilingual',
        maxCharsPerRequest: 4096,
        parameters: {
          stability: false,
          similarityBoost: false,
          style: false,
          useSpeakerBoost: false,
          speed: true,
          speedMin: 0.25,
          speedMax: 4.0,
          pitch: false,
          instructions: false,
          voiceStyleTag: false,
          emotion: false
        }
      },
      {
        modelId: 'tts-1',
        name: 'OpenAI TTS-1',
        description: 'Low-latency standard speech synthesis.',
        supportsBengali: true,
        languagesLabel: 'Multilingual',
        maxCharsPerRequest: 4096,
        parameters: {
          stability: false,
          similarityBoost: false,
          style: false,
          useSpeakerBoost: false,
          speed: true,
          speedMin: 0.25,
          speedMax: 4.0,
          pitch: false,
          instructions: false,
          voiceStyleTag: false,
          emotion: false
        }
      }
    ]
  },
  {
    id: 'google_cloud_tts',
    name: 'Google Cloud TTS',
    shortName: 'Google Cloud',
    tagline: 'Chirp 3 HD, Neural2, WaveNet & Standard (bn-BD / bn-IN)',
    websiteDomain: 'cloud.google.com/text-to-speech',
    supportsVoiceLibrary: true,
    supportsVoiceCloning: false,
    supportsCloneDeletion: false,
    supportsNativeStt: false,
    supportsRemoteQuota: false,
    nativeSttLabel: 'VoiceLab Multilingual ASR',
    bengaliSupportLevel: 'native',
    bengaliSupportNote:
      'Native bn-IN (Chirp 3 HD, Neural2, WaveNet, Standard) and regional Bengali voice support.',
    cloningSupportNote:
      'Instant public API cloning is not exposed via standard Cloud Text-to-Speech v1.',
    credentialFields: [
      {
        key: 'apiKey',
        label: 'Google Cloud API Key (or Service Account JSON)',
        placeholder: 'AIza... or {"type":"service_account",...}',
        secret: true,
        required: true,
        helperText: 'Supports Google Cloud TTS API Key or Service Account JSON key.'
      }
    ],
    defaultModels: [
      {
        modelId: 'chirp3-hd',
        name: 'Chirp 3 HD / Studio',
        description: 'Latest expressive conversational voices.',
        supportsBengali: true,
        languagesLabel: 'Bengali, Hindi, English & 40+ locales',
        maxCharsPerRequest: 5000,
        parameters: {
          stability: false,
          similarityBoost: false,
          style: false,
          useSpeakerBoost: false,
          speed: true,
          speedMin: 0.5,
          speedMax: 2.0,
          pitch: true,
          pitchMin: -10,
          pitchMax: 10,
          instructions: false,
          voiceStyleTag: false,
          emotion: false
        }
      },
      {
        modelId: 'wavenet-neural2',
        name: 'WaveNet / Neural2',
        description: 'Google Cloud neural speech models with rate & pitch control.',
        supportsBengali: true,
        languagesLabel: 'bn-IN, hi-IN, en-US, en-GB & more',
        maxCharsPerRequest: 5000,
        parameters: {
          stability: false,
          similarityBoost: false,
          style: false,
          useSpeakerBoost: false,
          speed: true,
          speedMin: 0.25,
          speedMax: 4.0,
          pitch: true,
          pitchMin: -20,
          pitchMax: 20,
          instructions: false,
          voiceStyleTag: false,
          emotion: false
        }
      }
    ]
  },
  {
    id: 'azure_speech',
    name: 'Microsoft Azure Speech',
    shortName: 'Azure Speech',
    tagline: 'Native bn-BD (Nabanita & Pradeep Neural) + SSML Prosody & Styles',
    websiteDomain: 'azure.microsoft.com/en-us/products/ai-services/text-to-speech',
    supportsVoiceLibrary: true,
    supportsVoiceCloning: false,
    supportsCloneDeletion: false,
    supportsNativeStt: true,
    supportsRemoteQuota: false,
    nativeSttLabel: 'Azure Speech Recognition (Short Audio)',
    bengaliSupportLevel: 'native',
    bengaliSupportNote:
      'Full native Bangladeshi Bengali (bn-BD-NabanitaNeural, bn-BD-PradeepNeural) & bn-IN voices.',
    cloningSupportNote:
      'Custom Neural Voice requires gated Azure Speech Studio approval; instant API cloning is unavailable.',
    credentialFields: [
      {
        key: 'apiKey',
        label: 'Azure Speech Subscription Key',
        placeholder: '32-char Azure Speech key',
        secret: true,
        required: true
      },
      {
        key: 'region',
        label: 'Azure Region',
        placeholder: 'eastus / southeastasia / centralindia',
        secret: false,
        required: true,
        helperText: 'Example: southeastasia, eastus, westeurope'
      }
    ],
    defaultModels: [
      {
        modelId: 'azure-neural-ssml',
        name: 'Azure Neural SSML v1',
        description: 'Neural synthesis with SSML rate, pitch, and voice speaking style support.',
        supportsBengali: true,
        languagesLabel: 'bn-BD, bn-IN, hi-IN, en-US & 140+ locales',
        maxCharsPerRequest: 6000,
        parameters: {
          stability: false,
          similarityBoost: false,
          style: false,
          useSpeakerBoost: false,
          speed: true,
          speedMin: 0.5,
          speedMax: 2.0,
          pitch: true,
          pitchMin: -12,
          pitchMax: 12,
          instructions: false,
          voiceStyleTag: true,
          emotion: false
        }
      }
    ]
  },
  {
    id: 'amazon_polly',
    name: 'Amazon Polly',
    shortName: 'Amazon Polly',
    tagline: 'AWS Neural, Long-Form & Standard Voices via SigV4 API',
    websiteDomain: 'aws.amazon.com/polly',
    supportsVoiceLibrary: true,
    supportsVoiceCloning: false,
    supportsCloneDeletion: false,
    supportsNativeStt: false,
    supportsRemoteQuota: false,
    nativeSttLabel: 'VoiceLab Multilingual ASR',
    bengaliSupportLevel: 'experimental',
    bengaliSupportNote:
      'Strong Hindi (Aditi/Kajal) & English neural voices; Bengali coverage depends on active Polly engine release.',
    cloningSupportNote: 'Amazon Polly does not expose self-serve instant voice cloning API.',
    credentialFields: [
      {
        key: 'accessKeyId',
        label: 'AWS Access Key ID',
        placeholder: 'AKIA...',
        secret: true,
        required: true
      },
      {
        key: 'secretAccessKey',
        label: 'AWS Secret Access Key',
        placeholder: 'AWS Secret Key',
        secret: true,
        required: true
      },
      {
        key: 'region',
        label: 'AWS Region',
        placeholder: 'us-east-1 / ap-south-1',
        secret: false,
        required: true
      }
    ],
    defaultModels: [
      {
        modelId: 'neural',
        name: 'Polly Neural Engine',
        description: 'Deep learning natural neural voices.',
        supportsBengali: false,
        languagesLabel: 'Hindi (Kajal), English, 30+ locales',
        maxCharsPerRequest: 3000,
        parameters: {
          stability: false,
          similarityBoost: false,
          style: false,
          useSpeakerBoost: false,
          speed: true,
          speedMin: 0.5,
          speedMax: 2.0,
          pitch: false,
          instructions: false,
          voiceStyleTag: false,
          emotion: false
        }
      },
      {
        modelId: 'standard',
        name: 'Polly Standard Engine',
        description: 'Classic concatenative synthesis with wide language fallback.',
        supportsBengali: false,
        languagesLabel: '30+ locales',
        maxCharsPerRequest: 3000,
        parameters: {
          stability: false,
          similarityBoost: false,
          style: false,
          useSpeakerBoost: false,
          speed: true,
          speedMin: 0.5,
          speedMax: 2.0,
          pitch: false,
          instructions: false,
          voiceStyleTag: false,
          emotion: false
        }
      }
    ]
  },
  {
    id: 'cartesia',
    name: 'Cartesia',
    shortName: 'Cartesia',
    tagline: 'Sonic-2 Ultra-Low-Latency Streaming, Instant Cloning & Emotion Controls',
    websiteDomain: 'cartesia.ai',
    supportsVoiceLibrary: true,
    supportsVoiceCloning: true,
    supportsCloneDeletion: true,
    supportsNativeStt: true,
    supportsRemoteQuota: false,
    nativeSttLabel: 'Cartesia Ink STT',
    bengaliSupportLevel: 'multilingual',
    bengaliSupportNote: 'Sonic-2 supports multilingual input including South Asian & global languages.',
    cloningSupportNote: 'Instant Voice Cloning supported via POST /voices/clone.',
    credentialFields: [
      {
        key: 'apiKey',
        label: 'Cartesia API Key',
        placeholder: 'sk_car_...',
        secret: true,
        required: true
      }
    ],
    defaultModels: [
      {
        modelId: 'sonic-2',
        name: 'Sonic 2',
        description: 'Ultra-low-latency expressive state-space speech model.',
        supportsBengali: true,
        languagesLabel: '15+ Languages + Multilingual',
        maxCharsPerRequest: 5000,
        parameters: {
          stability: false,
          similarityBoost: false,
          style: false,
          useSpeakerBoost: false,
          speed: true,
          speedMin: 0.6,
          speedMax: 1.5,
          pitch: false,
          instructions: false,
          voiceStyleTag: false,
          emotion: true
        }
      },
      {
        modelId: 'sonic-multilingual',
        name: 'Sonic Multilingual',
        description: 'Cross-lingual synthesis with preserved speaker timbre.',
        supportsBengali: true,
        languagesLabel: 'Multilingual',
        maxCharsPerRequest: 5000,
        parameters: {
          stability: false,
          similarityBoost: false,
          style: false,
          useSpeakerBoost: false,
          speed: true,
          speedMin: 0.6,
          speedMax: 1.5,
          pitch: false,
          instructions: false,
          voiceStyleTag: false,
          emotion: true
        }
      }
    ]
  },
  {
    id: 'playht',
    name: 'PlayHT',
    shortName: 'PlayHT',
    tagline: 'Play3.0-mini, PlayDialog & Instant Voice Cloning',
    websiteDomain: 'play.ht',
    supportsVoiceLibrary: true,
    supportsVoiceCloning: true,
    supportsCloneDeletion: true,
    supportsNativeStt: false,
    supportsRemoteQuota: false,
    nativeSttLabel: 'VoiceLab Multilingual ASR',
    bengaliSupportLevel: 'multilingual',
    bengaliSupportNote: 'Play3.0-mini supports multilingual synthesis across 30+ languages including Bengali.',
    cloningSupportNote: 'Instant Voice Cloning supported via POST /api/v2/cloned-voices/instant.',
    credentialFields: [
      {
        key: 'apiKey',
        label: 'PlayHT Secret API Key',
        placeholder: 'PlayHT Secret Key',
        secret: true,
        required: true
      },
      {
        key: 'userId',
        label: 'PlayHT User ID (X-USER-ID)',
        placeholder: 'Your PlayHT User ID',
        secret: false,
        required: true
      }
    ],
    defaultModels: [
      {
        modelId: 'Play3.0-mini',
        name: 'Play 3.0 Mini',
        description: 'Fast multilingual voice model with speed & temperature control.',
        supportsBengali: true,
        languagesLabel: '30+ Languages (incl. Bengali)',
        maxCharsPerRequest: 5000,
        parameters: {
          stability: false,
          similarityBoost: false,
          style: false,
          useSpeakerBoost: false,
          speed: true,
          speedMin: 0.5,
          speedMax: 2.0,
          pitch: false,
          instructions: false,
          voiceStyleTag: false,
          emotion: false
        }
      },
      {
        modelId: 'PlayDialog',
        name: 'Play Dialog',
        description: 'Conversational multi-turn prosody synthesis.',
        supportsBengali: true,
        languagesLabel: 'Multilingual',
        maxCharsPerRequest: 5000,
        parameters: {
          stability: false,
          similarityBoost: false,
          style: false,
          useSpeakerBoost: false,
          speed: true,
          speedMin: 0.5,
          speedMax: 2.0,
          pitch: false,
          instructions: false,
          voiceStyleTag: false,
          emotion: false
        }
      }
    ]
  },
  {
    id: 'murf_ai',
    name: 'Murf AI',
    shortName: 'Murf AI',
    tagline: 'Murf Gen2 Studio Voices with Multi-Style, Rate & Pitch Control',
    websiteDomain: 'murf.ai',
    supportsVoiceLibrary: true,
    supportsVoiceCloning: false,
    supportsCloneDeletion: false,
    supportsNativeStt: false,
    supportsRemoteQuota: false,
    nativeSttLabel: 'VoiceLab Multilingual ASR',
    bengaliSupportLevel: 'multilingual',
    bengaliSupportNote: 'Includes Bengali & South Asian studio voices in Murf voice catalog.',
    cloningSupportNote: 'Self-serve instant API voice cloning is not exposed via public Murf v1 speech API.',
    credentialFields: [
      {
        key: 'apiKey',
        label: 'Murf API Key',
        placeholder: 'ap2_...',
        secret: true,
        required: true
      }
    ],
    defaultModels: [
      {
        modelId: 'GEN2',
        name: 'Murf Gen2',
        description: 'Studio voiceover engine with style tags, pitch & speaking rate.',
        supportsBengali: true,
        languagesLabel: '20+ Languages (incl. Bengali, Hindi, English)',
        maxCharsPerRequest: 3000,
        parameters: {
          stability: false,
          similarityBoost: false,
          style: false,
          useSpeakerBoost: false,
          speed: true,
          speedMin: 0.5,
          speedMax: 1.5,
          pitch: true,
          pitchMin: -20,
          pitchMax: 20,
          instructions: false,
          voiceStyleTag: true,
          emotion: false
        }
      }
    ]
  },
  {
    id: 'resemble_ai',
    name: 'Resemble AI',
    shortName: 'Resemble AI',
    tagline: 'Chatterbox Multilingual / Resemble Rapid Voice Cloning & Synthesis',
    websiteDomain: 'resemble.ai',
    supportsVoiceLibrary: true,
    supportsVoiceCloning: true,
    supportsCloneDeletion: true,
    supportsNativeStt: false,
    supportsRemoteQuota: false,
    nativeSttLabel: 'VoiceLab Multilingual ASR',
    bengaliSupportLevel: 'multilingual',
    bengaliSupportNote: 'Supports multilingual voice synthesis & cloned voices via Resemble v2.',
    cloningSupportNote: 'Rapid Voice Cloning supported via Resemble v2 voices endpoint.',
    credentialFields: [
      {
        key: 'apiKey',
        label: 'Resemble API Token',
        placeholder: 'Resemble Bearer Token',
        secret: true,
        required: true
      },
      {
        key: 'projectId',
        label: 'Project UUID (Optional)',
        placeholder: 'Auto-detected if left blank',
        secret: false,
        required: false
      }
    ],
    defaultModels: [
      {
        modelId: 'resemble-v2',
        name: 'Resemble Neural v2',
        description: 'Rapid neural cloning and direct synthesis.',
        supportsBengali: true,
        languagesLabel: '20+ Languages',
        maxCharsPerRequest: 3000,
        parameters: {
          stability: false,
          similarityBoost: false,
          style: false,
          useSpeakerBoost: false,
          speed: false,
          pitch: false,
          instructions: false,
          voiceStyleTag: false,
          emotion: false
        }
      }
    ]
  },
  {
    id: 'fish_audio',
    name: 'Fish Audio',
    shortName: 'Fish Audio',
    tagline: 'OpenAudio S1 / Speech-1.6 Voice Cloning, TTS & Native ASR',
    websiteDomain: 'fish.audio',
    supportsVoiceLibrary: true,
    supportsVoiceCloning: true,
    supportsCloneDeletion: true,
    supportsNativeStt: true,
    supportsRemoteQuota: true,
    nativeSttLabel: 'Fish Audio ASR (v1/asr)',
    bengaliSupportLevel: 'multilingual',
    bengaliSupportNote: 'Multilingual speech synthesis & community reference models.',
    cloningSupportNote: 'Instant Voice Model Creation supported via POST /model.',
    credentialFields: [
      {
        key: 'apiKey',
        label: 'Fish Audio API Key',
        placeholder: 'Fish Audio Bearer Key',
        secret: true,
        required: true
      }
    ],
    defaultModels: [
      {
        modelId: 's1',
        name: 'OpenAudio S1',
        description: 'Latest expressive Fish Audio synthesis model.',
        supportsBengali: true,
        languagesLabel: 'Multilingual',
        maxCharsPerRequest: 5000,
        parameters: {
          stability: false,
          similarityBoost: false,
          style: false,
          useSpeakerBoost: false,
          speed: true,
          speedMin: 0.5,
          speedMax: 2.0,
          pitch: false,
          instructions: false,
          voiceStyleTag: false,
          emotion: false
        }
      },
      {
        modelId: 'speech-1.6',
        name: 'Fish Speech 1.6',
        description: 'Zero-shot reference voice cloning and multilingual synthesis.',
        supportsBengali: true,
        languagesLabel: 'Multilingual',
        maxCharsPerRequest: 5000,
        parameters: {
          stability: false,
          similarityBoost: false,
          style: false,
          useSpeakerBoost: false,
          speed: true,
          speedMin: 0.5,
          speedMax: 2.0,
          pitch: false,
          instructions: false,
          voiceStyleTag: false,
          emotion: false
        }
      }
    ]
  }
];

export function getExternalProviderDescriptor(
  providerId: string
): ExternalProviderDescriptor | undefined {
  return EXTERNAL_PROVIDER_CATALOG.find((p) => p.id === providerId);
}

export function getExternalModelDescriptor(
  providerId: ExternalProviderId,
  modelId: string
): ExternalProviderModelDescriptor | undefined {
  const provider = getExternalProviderDescriptor(providerId);
  if (!provider) return undefined;
  return (
    provider.defaultModels.find((m) => m.modelId === modelId) || provider.defaultModels[0]
  );
}
