import crypto from 'crypto';
import { GoogleGenAI } from '@google/genai';
import type { ProductionAssetRef, ProductionProject } from '../../types/productionStudio.ts';
import type { CallerActorContext } from '../externalStudioStore.ts';
import { resolveRuntimeGeminiApiKey } from '../aiPipelines.ts';
import {
  getDeveloperStateForActor,
  resolveProviderAndCredentialsForActor
} from '../devMode/devModeStore.ts';
import { validateOutboundEndpointUrl } from '../devMode/devSecretStore.ts';
import {
  ProductionStudioError,
  saveProjectAssetForActor
} from '../productionStudioStore.ts';
import { attachMediaAssetToScene } from './timelineIntegrationService.ts';

export type VisualAspectRatio = '16:9' | '9:16' | '1:1' | '4:3' | '3:4';

export interface VisualGenerationRequest {
  prompt: string;
  aspectRatio?: VisualAspectRatio;
  styleHint?: string;
  preferredProviderId?: string;
  modelId?: string;
}

export interface VisualGenerationProviderResult {
  providerId: string;
  providerName: string;
  modelUsed: string;
  buffer: Buffer;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  revisedPrompt?: string;
}

export interface VisualProviderCapabilityStatus {
  providerId: string;
  displayName: string;
  configured: boolean;
  status: 'available' | 'unconfigured';
  models: string[];
  configurationRequired: string;
  notes: string;
}

export interface VisualGenerationProviderAdapter {
  providerId: string;
  displayName: string;
  inspectStatus(actor: CallerActorContext): VisualProviderCapabilityStatus;
  generateImage(
    actor: CallerActorContext,
    request: VisualGenerationRequest
  ): Promise<VisualGenerationProviderResult>;
}

const GEMINI_IMAGE_MODELS = ['gemini-3.1-flash-lite-image', 'gemini-nano-banana-2.1'] as const;

function hasUsableGeminiKey(): { ok: boolean; key: string } {
  const key = resolveRuntimeGeminiApiKey();
  const ok = Boolean(
    key &&
      key !== 'MY_GEMINI_API_KEY' &&
      key !== 'your_gemini_api_key_here' &&
      key.trim().length > 16
  );
  return { ok, key: ok && key ? key.trim() : '' };
}

function findConfiguredOpenAiImageProvider(actor: CallerActorContext): {
  source: 'env' | 'dev-provider';
  providerId?: string;
  providerName: string;
  baseUrl: string;
  apiKey: string;
  customHeaders: Record<string, string>;
  defaultModel: string;
} | null {
  const envKey = String(process.env.OPENAI_API_KEY || '').trim();
  if (envKey && envKey.length > 16 && !envKey.includes('your_openai')) {
    return {
      source: 'env',
      providerName: 'OpenAI Images API (Environment)',
      baseUrl: String(process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
      apiKey: envKey,
      customHeaders: {},
      defaultModel: String(process.env.OPENAI_IMAGE_MODEL || 'dall-e-3')
    };
  }

  try {
    const devState = getDeveloperStateForActor(actor);
    const candidate = devState.providers.find(
      (p) =>
        p.enabled &&
        p.hasApiKey &&
        (p.kind === 'openai-compatible' || p.kind === 'llmsrelay' || p.kind === 'custom') &&
        (p.discoveredModels.some((m) => /image|dall-e|flux|sdxl|imagen/i.test(m.id)) ||
          p.manualModels.some((m) => /image|dall-e|flux|sdxl|imagen/i.test(m.id)))
    );
    if (candidate) {
      const resolved = resolveProviderAndCredentialsForActor(actor, candidate.providerId);
      const imageModel =
        [...candidate.discoveredModels, ...candidate.manualModels].find((m) =>
          /image|dall-e|flux|sdxl|imagen/i.test(m.id)
        )?.id || 'dall-e-3';
      return {
        source: 'dev-provider',
        providerId: candidate.providerId,
        providerName: candidate.name,
        baseUrl: candidate.baseUrl.replace(/\/+$/, ''),
        apiKey: resolved.credentials.apiKey,
        customHeaders: resolved.credentials.customHeaders || {},
        defaultModel: imageModel
      };
    }
  } catch {
    // Dev mode store unavailable or no configured providers
  }

  return null;
}

const geminiImageProviderAdapter: VisualGenerationProviderAdapter = {
  providerId: 'gemini-image',
  displayName: 'Google Gemini Image Generation (@google/genai)',
  inspectStatus(): VisualProviderCapabilityStatus {
    const { ok } = hasUsableGeminiKey();
    return {
      providerId: 'gemini-image',
      displayName: 'Google Gemini Image Generation (@google/genai)',
      configured: ok,
      status: ok ? 'available' : 'unconfigured',
      models: [...GEMINI_IMAGE_MODELS],
      configurationRequired:
        'Set a valid server-side GEMINI_API_KEY environment variable with image generation access.',
      notes: ok
        ? 'Live Gemini image generation ready (gemini-3.1-flash-lite-image / gemini-nano-banana-2.1).'
        : 'GEMINI_API_KEY is not configured on the server.'
    };
  },
  async generateImage(
    _actor: CallerActorContext,
    request: VisualGenerationRequest
  ): Promise<VisualGenerationProviderResult> {
    const { ok, key } = hasUsableGeminiKey();
    if (!ok) {
      throw new ProductionStudioError(
        503,
        'VISUAL_PROVIDER_NOT_CONFIGURED',
        'Gemini image generation requires a valid server-side GEMINI_API_KEY.'
      );
    }

    const ai = new GoogleGenAI({
      apiKey: key,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build'
        }
      }
    });

    const requestedModel =
      request.modelId && (GEMINI_IMAGE_MODELS as readonly string[]).includes(request.modelId)
        ? request.modelId
        : GEMINI_IMAGE_MODELS[0];

    const styledPrompt = request.styleHint
      ? `${request.prompt.trim()}\nStyle direction: ${request.styleHint.trim()}`
      : request.prompt.trim();

    let response: any;
    try {
      response = await ai.models.generateContent({
        model: requestedModel,
        contents: styledPrompt,
        config: {
          imageConfig: {
            aspectRatio: request.aspectRatio || '16:9'
          }
        }
      });
    } catch (err: any) {
      const msg = err?.message || String(err);
      if (/429|quota|RESOURCE_EXHAUSTED|rate.limit/i.test(msg)) {
        throw new ProductionStudioError(
          429,
          'VISUAL_PROVIDER_QUOTA_EXCEEDED',
          `Gemini image provider quota exceeded (model: ${requestedModel}): ${msg}`
        );
      }
      throw err;
    }

    const parts = response.candidates?.[0]?.content?.parts || [];
    for (const part of parts) {
      if (part.inlineData?.data) {
        const rawMime = String(part.inlineData.mimeType || 'image/png').toLowerCase();
        const mimeType: 'image/png' | 'image/jpeg' | 'image/webp' =
          rawMime.includes('jpeg') || rawMime.includes('jpg')
            ? 'image/jpeg'
            : rawMime.includes('webp')
            ? 'image/webp'
            : 'image/png';
        const buffer = Buffer.from(part.inlineData.data, 'base64');
        if (buffer.length < 512) {
          throw new ProductionStudioError(
            502,
            'VISUAL_GENERATION_EMPTY_IMAGE',
            'Gemini returned an empty or truncated image buffer.'
          );
        }
        return {
          providerId: 'gemini-image',
          providerName: 'Google Gemini Image Generation',
          modelUsed: requestedModel,
          buffer,
          mimeType
        };
      }
    }

    throw new ProductionStudioError(
      502,
      'VISUAL_GENERATION_NO_IMAGE_RETURNED',
      'Gemini completed the request but did not return image bytes.'
    );
  }
};

const openAiCompatibleImageProviderAdapter: VisualGenerationProviderAdapter = {
  providerId: 'openai-compatible-image',
  displayName: 'OpenAI-Compatible Image Generation API',
  inspectStatus(actor: CallerActorContext): VisualProviderCapabilityStatus {
    const cfg = findConfiguredOpenAiImageProvider(actor);
    return {
      providerId: 'openai-compatible-image',
      displayName: cfg ? cfg.providerName : 'OpenAI-Compatible Image Generation API',
      configured: Boolean(cfg),
      status: cfg ? 'available' : 'unconfigured',
      models: cfg ? [cfg.defaultModel, 'dall-e-3', 'dall-e-2'] : ['dall-e-3', 'dall-e-2'],
      configurationRequired:
        'Set server-side OPENAI_API_KEY (optional OPENAI_BASE_URL / OPENAI_IMAGE_MODEL) OR connect an OpenAI-compatible provider with an image model in Developer Mode.',
      notes: cfg
        ? `Ready via ${cfg.providerName} (${cfg.defaultModel}).`
        : 'No OpenAI-compatible image generation key or image model is configured on the server.'
    };
  },
  async generateImage(
    actor: CallerActorContext,
    request: VisualGenerationRequest
  ): Promise<VisualGenerationProviderResult> {
    const cfg = findConfiguredOpenAiImageProvider(actor);
    if (!cfg) {
      throw new ProductionStudioError(
        503,
        'VISUAL_PROVIDER_NOT_CONFIGURED',
        'No OpenAI-compatible image provider key is configured.'
      );
    }

    const endpoint = `${cfg.baseUrl}/images/generations`;
    // Strict SSRF validation before any outbound provider call
    await validateOutboundEndpointUrl(endpoint);

    const modelToUse = request.modelId || cfg.defaultModel;
    const isDallE3 = /dall-e-3/i.test(modelToUse);

    const size = isDallE3
      ? request.aspectRatio === '9:16'
        ? '1024x1792'
        : request.aspectRatio === '1:1'
        ? '1024x1024'
        : '1792x1024'
      : '1024x1024';

    const styledPrompt = request.styleHint
      ? `${request.prompt.trim()}. Style: ${request.styleHint.trim()}`
      : request.prompt.trim();

    const requestPayload: Record<string, unknown> = {
      model: modelToUse,
      prompt: styledPrompt,
      n: 1,
      size,
      response_format: 'b64_json'
    };

    if (isDallE3) {
      requestPayload.quality = 'standard';
    }

    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
        ...cfg.customHeaders
      },
      body: JSON.stringify(requestPayload)
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      if (resp.status === 429 || /quota|rate.limit/i.test(errText)) {
        throw new ProductionStudioError(
          429,
          'VISUAL_PROVIDER_QUOTA_EXCEEDED',
          `Image provider "${cfg.providerName}" quota exceeded: ${errText.slice(0, 260)}`
        );
      }
      throw new ProductionStudioError(
        502,
        'VISUAL_PROVIDER_HTTP_ERROR',
        `Image provider "${cfg.providerName}" failed with HTTP ${resp.status}: ${errText.slice(0, 260)}`
      );
    }

    const json = (await resp.json()) as {
      data?: Array<{ b64_json?: string; url?: string; revised_prompt?: string }>;
    };
    const first = json?.data?.[0];
    let buffer: Buffer;

    if (first?.b64_json) {
      buffer = Buffer.from(first.b64_json, 'base64');
    } else if (first?.url) {
      await validateOutboundEndpointUrl(first.url);
      const imgResp = await fetch(first.url);
      if (!imgResp.ok) {
        throw new ProductionStudioError(
          502,
          'VISUAL_GENERATION_DOWNLOAD_FAILED',
          `Failed downloading image from provider URL: HTTP ${imgResp.status}`
        );
      }
      const arrBuf = await imgResp.arrayBuffer();
      buffer = Buffer.from(arrBuf);
    } else {
      throw new ProductionStudioError(
        502,
        'VISUAL_GENERATION_NO_IMAGE_RETURNED',
        `Image provider "${cfg.providerName}" returned no image payload.`
      );
    }

    if (buffer.length < 512) {
      throw new ProductionStudioError(
        502,
        'VISUAL_GENERATION_EMPTY_IMAGE',
        'Image provider returned an invalid or truncated image.'
      );
    }

    return {
      providerId: 'openai-compatible-image',
      providerName: cfg.providerName,
      modelUsed: modelToUse,
      buffer,
      mimeType: 'image/png',
      revisedPrompt: first.revised_prompt
    };
  }
};

export const VISUAL_GENERATION_ADAPTERS: VisualGenerationProviderAdapter[] = [
  geminiImageProviderAdapter,
  openAiCompatibleImageProviderAdapter
];

export function discoverVisualGenerationProviders(actor: CallerActorContext): {
  anyConfigured: boolean;
  activeProviderId: string | null;
  providers: VisualProviderCapabilityStatus[];
  requiredConfiguration: string[];
} {
  const providers = VISUAL_GENERATION_ADAPTERS.map((adapter) => adapter.inspectStatus(actor));
  const active = providers.find((p) => p.configured) || null;
  return {
    anyConfigured: Boolean(active),
    activeProviderId: active ? active.providerId : null,
    providers,
    requiredConfiguration: active
      ? []
      : [
          'Option A (Recommended): Configure a valid server-side GEMINI_API_KEY with image model quota (gemini-3.1-flash-lite-image / gemini-nano-banana-2.1).',
          'Option B: Configure server-side OPENAI_API_KEY (optional OPENAI_BASE_URL, default dall-e-3) or connect an OpenAI-compatible provider with image generation in Developer Mode.',
          'Alternative (Available Now Without External API Key): Attach verified Starter Library or project visual assets via media.attach_asset / assets.use_library_asset.'
        ]
  };
}

export interface GenerateVisualAssetOutcome {
  jobId: string;
  projectId: string;
  generated: boolean;
  configured: boolean;
  code?: string;
  message: string;
  providerId?: string;
  providerName?: string;
  modelUsed?: string;
  fallbackUsed?: boolean;
  fallbackNote?: string;
  asset?: ProductionAssetRef;
  attachedSceneId?: string | null;
  attachedLayerId?: string | null;
  requiredConfiguration?: string[];
  availableProviders?: VisualProviderCapabilityStatus[];
  project?: ProductionProject;
}

/**
 * Real visual generation entry point (`media.generate_visual`).
 * Calls a configured visual provider adapter to produce actual image bytes, saves them into
 * the active project's image assets, and optionally attaches them to a target scene.
 * NEVER fabricates a placeholder and claims it is a realistic AI-generated visual when no provider is configured.
 */
export async function generateVisualAssetForProject(
  actor: CallerActorContext,
  params: {
    projectId: string;
    prompt: string;
    sceneId?: string;
    aspectRatio?: VisualAspectRatio;
    styleHint?: string;
    layerRole?: 'background' | 'overlay' | 'foreground' | 'graphic';
    assetFileName?: string;
    preferredProviderId?: string;
    modelId?: string;
    attachToScene?: boolean;
  }
): Promise<GenerateVisualAssetOutcome> {
  const jobId = `visjob_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const cleanPrompt = String(params.prompt || '').trim();
  if (!cleanPrompt) {
    throw new ProductionStudioError(
      400,
      'EMPTY_VISUAL_PROMPT',
      'Visual generation prompt cannot be empty.'
    );
  }

  const discovery = discoverVisualGenerationProviders(actor);
  if (!discovery.anyConfigured) {
    return {
      jobId,
      projectId: params.projectId,
      generated: false,
      configured: false,
      code: 'VISUAL_PROVIDER_NOT_CONFIGURED',
      message:
        'No realistic visual-generation API provider is currently configured on this server. No placeholder image was substituted. Configure GEMINI_API_KEY or an OpenAI-compatible image provider key, or attach verified local/Starter Library assets via assets.use_library_asset / media.attach_asset.',
      requiredConfiguration: discovery.requiredConfiguration,
      availableProviders: discovery.providers
    };
  }

  let selectedAdapter = params.preferredProviderId
    ? VISUAL_GENERATION_ADAPTERS.find(
        (a) => a.providerId === params.preferredProviderId && a.inspectStatus(actor).configured
      )
    : undefined;

  if (!selectedAdapter) {
    selectedAdapter = VISUAL_GENERATION_ADAPTERS.find((a) => a.inspectStatus(actor).configured);
  }

  if (!selectedAdapter) {
    return {
      jobId,
      projectId: params.projectId,
      generated: false,
      configured: false,
      code: 'VISUAL_PROVIDER_NOT_CONFIGURED',
      message: 'Requested visual provider is not configured.',
      requiredConfiguration: discovery.requiredConfiguration,
      availableProviders: discovery.providers
    };
  }

  let produced: VisualGenerationProviderResult | null = null;
  let fallbackUsed = false;
  let fallbackNote: string | undefined;

  try {
    produced = await selectedAdapter.generateImage(actor, {
      prompt: cleanPrompt,
      aspectRatio: params.aspectRatio || '16:9',
      styleHint: params.styleHint,
      preferredProviderId: params.preferredProviderId,
      modelId: params.modelId
    });
  } catch (primaryErr: any) {
    const rawMsg = primaryErr?.message || String(primaryErr);
    const isQuota =
      primaryErr?.code === 'VISUAL_PROVIDER_QUOTA_EXCEEDED' ||
      primaryErr?.statusCode === 429 ||
      /429|quota|RESOURCE_EXHAUSTED|rate.limit/i.test(rawMsg);

    // If quota exceeded, attempt authorized fallback to other configured & active provider
    if (isQuota) {
      const fallbackAdapter = VISUAL_GENERATION_ADAPTERS.find(
        (a) => a.providerId !== selectedAdapter!.providerId && a.inspectStatus(actor).configured
      );
      if (fallbackAdapter) {
        try {
          produced = await fallbackAdapter.generateImage(actor, {
            prompt: cleanPrompt,
            aspectRatio: params.aspectRatio || '16:9',
            styleHint: params.styleHint
          });
          fallbackUsed = true;
          fallbackNote = `Primary provider "${selectedAdapter.displayName}" reported quota exceeded; seamlessly completed via authorized fallback "${fallbackAdapter.displayName}".`;
        } catch (fallbackErr: any) {
          // Fallback also failed
        }
      }
    }

    if (!produced) {
      return {
        jobId,
        projectId: params.projectId,
        generated: false,
        configured: true,
        code: isQuota ? 'VISUAL_PROVIDER_QUOTA_EXCEEDED' : 'VISUAL_GENERATION_FAILED',
        message: isQuota
          ? `Visual provider "${selectedAdapter.displayName}" reported quota limit exceeded (429 RESOURCE_EXHAUSTED). To generate AI visuals, ensure your Gemini API key has image model quota enabled, or configure an alternative OpenAI-compatible image provider (OPENAI_API_KEY). You can also attach high-quality Starter Library visuals using media.attach_asset.`
          : `Visual generation failed on provider "${selectedAdapter.displayName}": ${rawMsg.slice(0, 300)}`,
        providerId: selectedAdapter.providerId,
        providerName: selectedAdapter.displayName,
        requiredConfiguration: discovery.requiredConfiguration,
        availableProviders: discovery.providers
      };
    }
  }

  const ext =
    produced.mimeType === 'image/jpeg'
      ? '.jpg'
      : produced.mimeType === 'image/webp'
      ? '.webp'
      : '.png';
  const safeBaseName = String(
    params.assetFileName || `generated_visual_${params.sceneId || 'scene'}_${Date.now()}`
  )
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/\.(png|jpg|jpeg|webp)$/i, '');

  const saved = await saveProjectAssetForActor(actor, params.projectId, {
    buffer: produced.buffer,
    originalName: `${safeBaseName}${ext}`,
    mimeType: produced.mimeType,
    sourceOrigin: 'embedded'
  });

  let attachedSceneId: string | null = null;
  let attachedLayerId: string | null = null;
  let latestProject = saved.project;

  if (params.sceneId && params.attachToScene !== false) {
    const attached = await attachMediaAssetToScene(actor, {
      projectId: params.projectId,
      sceneId: params.sceneId,
      assetId: saved.asset.assetId,
      role: params.layerRole || 'background',
      replaceRoleLayer: false
    });
    attachedSceneId = attached.sceneId;
    attachedLayerId = attached.layerId;
    latestProject = attached.project;
  }

  return {
    jobId,
    projectId: params.projectId,
    generated: true,
    configured: true,
    message: fallbackNote
      ? `${fallbackNote} Generated real visual asset "${saved.asset.name}" via ${produced.providerName} (${produced.modelUsed})${attachedSceneId ? ` and attached to scene "${attachedSceneId}"` : ''}.`
      : `Generated real visual asset "${saved.asset.name}" via ${produced.providerName} (${produced.modelUsed})${attachedSceneId ? ` and attached to scene "${attachedSceneId}"` : ''}.`,
    providerId: produced.providerId,
    providerName: produced.providerName,
    modelUsed: produced.modelUsed,
    fallbackUsed,
    fallbackNote,
    asset: saved.asset,
    attachedSceneId,
    attachedLayerId,
    project: latestProject
  };
}
