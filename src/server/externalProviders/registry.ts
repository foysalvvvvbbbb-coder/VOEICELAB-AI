import type { ExternalProviderId } from '../../types/externalStudio.ts';
import { amazonPollyAdapter } from './adapters/amazonPolly.ts';
import { azureSpeechAdapter } from './adapters/azureSpeech.ts';
import { cartesiaAdapter } from './adapters/cartesia.ts';
import { elevenLabsAdapter } from './adapters/elevenlabs.ts';
import { fishAudioAdapter } from './adapters/fishAudio.ts';
import { googleCloudTtsAdapter } from './adapters/googleCloudTts.ts';
import { murfAiAdapter } from './adapters/murfAi.ts';
import { openAiAudioAdapter } from './adapters/openai.ts';
import { playHtAdapter } from './adapters/playht.ts';
import { resembleAiAdapter } from './adapters/resembleAi.ts';
import { ExternalProviderApiError } from './httpSafety.ts';
import type { ExternalProviderAdapter } from './types.ts';

const ADAPTER_MAP: Record<ExternalProviderId, ExternalProviderAdapter> = {
  elevenlabs: elevenLabsAdapter,
  openai: openAiAudioAdapter,
  google_cloud_tts: googleCloudTtsAdapter,
  azure_speech: azureSpeechAdapter,
  amazon_polly: amazonPollyAdapter,
  cartesia: cartesiaAdapter,
  playht: playHtAdapter,
  murf_ai: murfAiAdapter,
  resemble_ai: resembleAiAdapter,
  fish_audio: fishAudioAdapter
};

export function getExternalProviderAdapter(providerId: string): ExternalProviderAdapter {
  const adapter = ADAPTER_MAP[providerId as ExternalProviderId];
  if (!adapter) {
    throw new ExternalProviderApiError(
      providerId,
      400,
      'UNKNOWN_PROVIDER',
      `Unsupported external voice provider: "${providerId}".`
    );
  }
  return adapter;
}
