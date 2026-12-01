import type {
  DevApiProtocol,
  DevDiscoveredModel,
  DevProviderPublicSummary
} from '../../types/productionDevMode.ts';
import type { DecryptedProviderCredentials } from './devModeStore.ts';
import {
  normalizeBaseUrl,
  readBoundedResponseText,
  safeOutboundFetch,
  scrubSecretsFromText
} from './devSecretStore.ts';

export interface UnifiedAgentToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface UnifiedToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface UnifiedImagePart {
  fileName: string;
  mimeType: string;
  base64Data: string;
}

export type UnifiedChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string; images?: UnifiedImagePart[] }
  | {
      role: 'assistant';
      content: string;
      toolCalls?: UnifiedToolCall[];
    }
  | {
      role: 'tool';
      toolCallId: string;
      name: string;
      content: string;
    };

export interface UnifiedCompletionRequest {
  provider: DevProviderPublicSummary;
  credentials: DecryptedProviderCredentials;
  modelId: string;
  messages: UnifiedChatMessage[];
  tools?: UnifiedAgentToolDefinition[];
  stream?: boolean;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
}

export interface UnifiedCompletionResponse {
  text: string;
  toolCalls: UnifiedToolCall[];
  finishReason?: string;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
  usedProtocol: Exclude<DevApiProtocol, 'auto'>;
  streamingUsed: boolean;
}

export interface ProviderTestAndDiscoveryResult {
  ok: boolean;
  connectionStatus: DevProviderPublicSummary['connectionStatus'];
  latencyMs: number;
  message: string;
  models: DevDiscoveredModel[];
  healthChecked?: boolean;
  resolvedModelsUrl?: string;
}

function collectSecretsToScrub(
  provider: DevProviderPublicSummary,
  creds: DecryptedProviderCredentials
): string[] {
  return [
    creds.apiKey,
    ...Object.values(creds.customHeaders || {}),
    provider.organizationId,
    provider.projectId
  ].filter((x): x is string => Boolean(x && x.length >= 4));
}

function buildEndpointUrl(baseUrl: string, pathSuffix: string): string {
  const base = normalizeBaseUrl(baseUrl);
  // Avoid duplicating /v1 or /v1beta when user included version prefix in Base URL
  if (pathSuffix.startsWith('/v1/') && /\/v1$/i.test(base)) {
    return `${base}${pathSuffix.slice(3)}`;
  }
  if (pathSuffix === '/v1/models' && /\/v1$/i.test(base)) {
    return `${base}/models`;
  }
  if (pathSuffix.startsWith('/v1beta/') && /\/v1beta$/i.test(base)) {
    return `${base}${pathSuffix.slice(7)}`;
  }
  return `${base}${pathSuffix}`;
}

function buildAuthHeaders(
  provider: DevProviderPublicSummary,
  creds: DecryptedProviderCredentials,
  protocolHint?: Exclude<DevApiProtocol, 'auto'>
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...creds.customHeaders
  };

  if (provider.authMethod === 'x-api-key') {
    headers['x-api-key'] = creds.apiKey;
  } else if (provider.authMethod === 'x-goog-api-key') {
    headers['x-goog-api-key'] = creds.apiKey;
  } else if (provider.authMethod === 'custom-header') {
    const hdrName = provider.customAuthHeaderName?.trim() || 'Authorization';
    headers[hdrName] = creds.apiKey;
  } else {
    headers['Authorization'] = `Bearer ${creds.apiKey}`;
  }

  if (protocolHint === 'anthropic-messages' && !headers['anthropic-version']) {
    headers['anthropic-version'] = '2023-06-01';
  }
  if (provider.organizationId && !headers['OpenAI-Organization']) {
    headers['OpenAI-Organization'] = provider.organizationId;
  }
  if (provider.projectId && !headers['OpenAI-Project']) {
    headers['OpenAI-Project'] = provider.projectId;
  }
  return headers;
}

export function resolveEffectiveProtocol(
  provider: DevProviderPublicSummary,
  modelId?: string | null
): Exclude<DevApiProtocol, 'auto'> {
  const allModels = [...provider.discoveredModels, ...provider.manualModels];
  const matched = modelId ? allModels.find((m) => m.id === modelId) : undefined;
  if (matched?.protocolOverride) {
    return matched.protocolOverride;
  }
  if (provider.protocol !== 'auto') {
    return provider.protocol;
  }
  if (provider.kind === 'google-gemini' || provider.authMethod === 'x-goog-api-key') {
    return 'gemini-generate';
  }
  if (provider.kind === 'anthropic-compatible' || provider.authMethod === 'x-api-key') {
    return 'anthropic-messages';
  }
  return 'openai-chat';
}

function parseUpstreamErrorBody(rawBody: string, status: number, secrets: string[]): string {
  const trimmed = rawBody.trim();
  let extracted = '';
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      extracted =
        parsed?.error?.message ||
        parsed?.message ||
        parsed?.error ||
        (typeof parsed?.detail === 'string' ? parsed.detail : '');
    } catch {
      extracted = '';
    }
  }
  const baseMsg = extracted ? `HTTP ${status}: ${String(extracted)}` : `HTTP ${status}: ${trimmed.slice(0, 260) || 'Upstream request failed'}`;
  return scrubSecretsFromText(baseMsg, secrets);
}

function classifyHttpStatus(status: number): DevProviderPublicSummary['connectionStatus'] {
  if (status === 401 || status === 403) return 'auth-error';
  if (status === 429) return 'rate-limited';
  if (status >= 200 && status < 300) return 'connected';
  return 'error';
}

export async function testAndDiscoverProviderModels(
  provider: DevProviderPublicSummary,
  creds: DecryptedProviderCredentials
): Promise<ProviderTestAndDiscoveryResult> {
  const secrets = collectSecretsToScrub(provider, creds);
  const start = Date.now();
  const effectiveProtocol = resolveEffectiveProtocol(provider, provider.defaultModelId);

  // Optional unauthenticated health probe for LLMsRelay (verified endpoint: GET /health)
  let healthChecked = false;
  if (provider.kind === 'llmsrelay') {
    try {
      const healthUrl = buildEndpointUrl(provider.baseUrl, '/health');
      const healthResp = await safeOutboundFetch(healthUrl, {
        method: 'GET',
        timeoutMs: 8000,
        secretsToScrub: secrets
      });
      if (healthResp.ok) healthChecked = true;
    } catch {
      // Do not fail test solely on /health; rely on authenticated /v1/models
    }
  }

  const modelsSuffix =
    effectiveProtocol === 'gemini-generate' ? '/v1beta/models' : '/v1/models';
  const modelsUrl = buildEndpointUrl(provider.baseUrl, modelsSuffix);
  const headers = buildAuthHeaders(provider, creds, effectiveProtocol);

  try {
    const resp = await safeOutboundFetch(modelsUrl, {
      method: 'GET',
      headers,
      timeoutMs: 20_000,
      secretsToScrub: secrets
    });
    const latencyMs = Date.now() - start;
    const rawBody = await readBoundedResponseText(resp, 2 * 1024 * 1024);

    if (!resp.ok) {
      const statusClass = classifyHttpStatus(resp.status);
      const errMsg = parseUpstreamErrorBody(rawBody, resp.status, secrets);
      return {
        ok: false,
        connectionStatus: statusClass,
        latencyMs,
        message:
          resp.status === 401 || resp.status === 403
            ? `Authentication failed (${errMsg}). Check API Key & Auth Method.`
            : resp.status === 404
              ? `Model discovery endpoint (${modelsUrl}) returned 404. If this provider does not list /models, add your Model ID manually.`
              : errMsg,
        models: [],
        healthChecked,
        resolvedModelsUrl: modelsUrl
      };
    }

    let parsed: any;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return {
        ok: false,
        connectionStatus: 'error',
        latencyMs,
        message: 'Provider returned non-JSON payload from model discovery endpoint.',
        models: [],
        healthChecked,
        resolvedModelsUrl: modelsUrl
      };
    }

    const nowIso = new Date().toISOString();
    const models: DevDiscoveredModel[] = [];

    if (effectiveProtocol === 'gemini-generate' && Array.isArray(parsed?.models)) {
      for (const m of parsed.models) {
        const rawName = String(m?.name || '').trim();
        const id = rawName.replace(/^models\//, '');
        if (!id) continue;
        const methods = Array.isArray(m?.supportedGenerationMethods)
          ? m.supportedGenerationMethods.map((x: unknown) => String(x))
          : [];
        if (methods.length > 0 && !methods.includes('generateContent')) continue;
        models.push({
          id,
          displayName: String(m?.displayName || id),
          ownedBy: 'Google Gemini',
          contextWindow: typeof m?.inputTokenLimit === 'number' ? m.inputTokenLimit : undefined,
          maxOutputTokens: typeof m?.outputTokenLimit === 'number' ? m.outputTokenLimit : undefined,
          capabilities: {
            chat: true,
            streaming: methods.includes('streamGenerateContent') || undefined,
            tools: true
          },
          source: 'discovered',
          discoveredAt: nowIso
        });
      }
    } else {
      const list = Array.isArray(parsed?.data)
        ? parsed.data
        : Array.isArray(parsed?.models)
          ? parsed.models
          : [];
      for (const item of list) {
        const id = String(item?.id || item?.name || '').trim();
        if (!id) continue;
        const capsObj = item?.capabilities && typeof item.capabilities === 'object' ? item.capabilities : {};
        models.push({
          id,
          displayName: String(item?.display_name || item?.name || id),
          ownedBy: typeof item?.owned_by === 'string' ? item.owned_by : undefined,
          contextWindow:
            typeof item?.context_length === 'number'
              ? item.context_length
              : typeof item?.context_window === 'number'
                ? item.context_window
                : undefined,
          maxOutputTokens:
            typeof item?.max_output_tokens === 'number' ? item.max_output_tokens : undefined,
          capabilities: {
            chat: typeof capsObj.chat === 'boolean' ? capsObj.chat : undefined,
            streaming: typeof capsObj.streaming === 'boolean' ? capsObj.streaming : undefined,
            tools: typeof capsObj.tools === 'boolean' ? capsObj.tools : undefined,
            vision: typeof capsObj.vision === 'boolean' ? capsObj.vision : undefined,
            jsonMode: typeof capsObj.json_mode === 'boolean' ? capsObj.json_mode : undefined
          },
          source: 'discovered',
          discoveredAt: nowIso
        });
      }
    }

    return {
      ok: true,
      connectionStatus: 'connected',
      latencyMs,
      message:
        models.length > 0
          ? `Connected (${latencyMs}ms). Discovered ${models.length} authorized model${models.length === 1 ? '' : 's'}.`
          : `Connected (${latencyMs}ms), endpoint returned 0 models. You can add an authorized Model ID manually.`,
      models,
      healthChecked,
      resolvedModelsUrl: modelsUrl
    };
  } catch (err: any) {
    const latencyMs = Date.now() - start;
    return {
      ok: false,
      connectionStatus: 'error',
      latencyMs,
      message: scrubSecretsFromText(err?.message || 'Connection test failed.', secrets),
      models: [],
      healthChecked,
      resolvedModelsUrl: modelsUrl
    };
  }
}

export function assertModelAuthorizedForProvider(
  provider: DevProviderPublicSummary,
  modelId: string
): void {
  const clean = String(modelId || '').trim();
  if (!clean) {
    throw new Error('No model selected. Select a discovered model or enter a manual Model ID first.');
  }
  const all = [...provider.discoveredModels, ...provider.manualModels];
  if (all.length > 0 && !all.some((m) => m.id === clean)) {
    throw new Error(
      `Model "${clean}" is not in the discovered or manual authorized model list for "${provider.name}". Discover models or add it as a manual Model ID before running.`
    );
  }
  if (all.length === 0) {
    throw new Error(
      `Provider "${provider.name}" has no verified or manual models yet. Run "Discover Models" or add a manual Model ID first.`
    );
  }
}

export async function invokeProviderCompletion(
  req: UnifiedCompletionRequest
): Promise<UnifiedCompletionResponse> {
  const { provider, credentials, modelId, messages, tools, stream, signal, onTextDelta } = req;
  const secrets = collectSecretsToScrub(provider, credentials);
  const protocol = resolveEffectiveProtocol(provider, modelId);

  if (protocol === 'anthropic-messages') {
    return invokeAnthropicMessages({
      provider,
      credentials,
      modelId,
      messages,
      tools,
      stream: Boolean(stream),
      temperature: req.temperature,
      maxTokens: req.maxTokens,
      signal,
      onTextDelta,
      secrets
    });
  }

  if (protocol === 'gemini-generate') {
    return invokeGeminiGenerate({
      provider,
      credentials,
      modelId,
      messages,
      tools,
      stream: Boolean(stream),
      temperature: req.temperature,
      maxTokens: req.maxTokens,
      signal,
      onTextDelta,
      secrets
    });
  }

  return invokeOpenAiChat({
    provider,
    credentials,
    modelId,
    messages,
    tools,
    stream: Boolean(stream),
    temperature: req.temperature,
    maxTokens: req.maxTokens,
    signal,
    onTextDelta,
    secrets,
    protocol
  });
}

async function* parseSseEvents(response: Response): AsyncGenerator<{ event?: string; data: string }> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let sepIdx: number;
      while ((sepIdx = buffer.search(/\r?\n\r?\n/)) !== -1) {
        const block = buffer.slice(0, sepIdx);
        const matchLen = buffer.slice(sepIdx).match(/^\r?\n\r?\n/)?.[0].length || 2;
        buffer = buffer.slice(sepIdx + matchLen);

        let eventName: string | undefined;
        const dataLines: string[] = [];
        for (const rawLine of block.split(/\r?\n/)) {
          if (rawLine.startsWith('event:')) {
            eventName = rawLine.slice(6).trim();
          } else if (rawLine.startsWith('data:')) {
            dataLines.push(rawLine.slice(5).trimStart());
          }
        }
        if (dataLines.length > 0) {
          yield { event: eventName, data: dataLines.join('\n') };
        }
      }
    }
    if (buffer.trim()) {
      const dataLines: string[] = [];
      for (const rawLine of buffer.split(/\r?\n/)) {
        if (rawLine.startsWith('data:')) {
          dataLines.push(rawLine.slice(5).trimStart());
        }
      }
      if (dataLines.length > 0) {
        yield { data: dataLines.join('\n') };
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore
    }
  }
}

function safeParseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : { value: parsed };
  } catch {
    return { raw };
  }
}

async function invokeOpenAiChat(params: {
  provider: DevProviderPublicSummary;
  credentials: DecryptedProviderCredentials;
  modelId: string;
  messages: UnifiedChatMessage[];
  tools?: UnifiedAgentToolDefinition[];
  stream: boolean;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
  secrets: string[];
  protocol: Exclude<DevApiProtocol, 'auto'>;
}): Promise<UnifiedCompletionResponse> {
  const url = buildEndpointUrl(params.provider.baseUrl, '/v1/chat/completions');
  const headers = {
    ...buildAuthHeaders(params.provider, params.credentials, 'openai-chat'),
    'Content-Type': 'application/json'
  };

  const formattedMessages = params.messages.map((m) => {
    if (m.role === 'tool') {
      return {
        role: 'tool',
        tool_call_id: m.toolCallId,
        name: m.name,
        content: m.content
      };
    }
    if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      return {
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.arguments)
          }
        }))
      };
    }
    if (m.role === 'user' && m.images && m.images.length > 0) {
      return {
        role: 'user',
        content: [
          { type: 'text', text: m.content },
          ...m.images.map((img) => ({
            type: 'image_url',
            image_url: {
              url: `data:${img.mimeType};base64,${img.base64Data}`
            }
          }))
        ]
      };
    }
    return {
      role: m.role,
      content: m.content
    };
  });

  const payload: Record<string, unknown> = {
    model: params.modelId,
    messages: formattedMessages,
    stream: params.stream,
    temperature: params.temperature ?? 0.25,
    max_tokens: params.maxTokens ?? 4096
  };

  if (params.tools && params.tools.length > 0) {
    payload.tools = params.tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.inputSchema
      }
    }));
  }

  if (params.stream) {
    payload.stream_options = { include_usage: true };
  }

  const resp = await safeOutboundFetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    timeoutMs: 90_000,
    externalSignal: params.signal,
    secretsToScrub: params.secrets
  });

  const contentType = (resp.headers.get('content-type') || '').toLowerCase();
  if (!resp.ok) {
    const rawErr = await readBoundedResponseText(resp);
    throw new Error(parseUpstreamErrorBody(rawErr, resp.status, params.secrets));
  }

  if (params.stream && contentType.includes('text/event-stream')) {
    let fullText = '';
    const toolCallMap = new Map<number, { id: string; name: string; argsRaw: string }>();
    let finishReason: string | undefined;
    let usage: UnifiedCompletionResponse['usage'];

    for await (const ev of parseSseEvents(resp)) {
      if (ev.data === '[DONE]') break;
      let chunk: any;
      try {
        chunk = JSON.parse(ev.data);
      } catch {
        continue;
      }
      if (chunk?.usage) {
        usage = {
          promptTokens: chunk.usage.prompt_tokens,
          completionTokens: chunk.usage.completion_tokens,
          totalTokens: chunk.usage.total_tokens
        };
      }
      const choice = chunk?.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const delta = choice.delta;
      if (typeof delta?.content === 'string' && delta.content.length > 0) {
        fullText += delta.content;
        params.onTextDelta?.(delta.content);
      }
      if (Array.isArray(delta?.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = typeof tc.index === 'number' ? tc.index : 0;
          const prev = toolCallMap.get(idx) || {
            id: tc.id || `call_${idx}_${Date.now().toString(36)}`,
            name: '',
            argsRaw: ''
          };
          if (tc.id) prev.id = tc.id;
          if (tc.function?.name) prev.name += tc.function.name;
          if (typeof tc.function?.arguments === 'string') prev.argsRaw += tc.function.arguments;
          toolCallMap.set(idx, prev);
        }
      }
    }

    const toolCalls: UnifiedToolCall[] = Array.from(toolCallMap.values())
      .filter((tc) => tc.name)
      .map((tc) => ({
        id: tc.id,
        name: tc.name,
        arguments: safeParseJsonObject(tc.argsRaw || '{}')
      }));

    return {
      text: fullText,
      toolCalls,
      finishReason,
      usage,
      usedProtocol: params.protocol,
      streamingUsed: true
    };
  }

  const rawText = await readBoundedResponseText(resp, 4 * 1024 * 1024);
  const json = JSON.parse(rawText);
  const choice = json?.choices?.[0];
  const msg = choice?.message || {};
  const text = typeof msg.content === 'string' ? msg.content : '';
  if (text) params.onTextDelta?.(text);

  const toolCalls: UnifiedToolCall[] = Array.isArray(msg.tool_calls)
    ? msg.tool_calls
        .filter((tc: any) => tc?.function?.name)
        .map((tc: any, i: number) => ({
          id: String(tc.id || `call_${i}`),
          name: String(tc.function.name),
          arguments:
            typeof tc.function.arguments === 'string'
              ? safeParseJsonObject(tc.function.arguments)
              : tc.function.arguments && typeof tc.function.arguments === 'object'
                ? tc.function.arguments
                : {}
        }))
    : [];

  return {
    text,
    toolCalls,
    finishReason: choice?.finish_reason,
    usage: json?.usage
      ? {
          promptTokens: json.usage.prompt_tokens,
          completionTokens: json.usage.completion_tokens,
          totalTokens: json.usage.total_tokens
        }
      : undefined,
    usedProtocol: params.protocol,
    streamingUsed: false
  };
}

async function invokeAnthropicMessages(params: {
  provider: DevProviderPublicSummary;
  credentials: DecryptedProviderCredentials;
  modelId: string;
  messages: UnifiedChatMessage[];
  tools?: UnifiedAgentToolDefinition[];
  stream: boolean;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
  secrets: string[];
}): Promise<UnifiedCompletionResponse> {
  const url = buildEndpointUrl(params.provider.baseUrl, '/v1/messages');
  const headers = {
    ...buildAuthHeaders(params.provider, params.credentials, 'anthropic-messages'),
    'Content-Type': 'application/json'
  };

  const systemParts: string[] = [];
  const anthropicMessages: Array<{ role: 'user' | 'assistant'; content: any }> = [];

  for (const m of params.messages) {
    if (m.role === 'system') {
      systemParts.push(m.content);
      continue;
    }
    if (m.role === 'user') {
      if (m.images && m.images.length > 0) {
        const blocks: any[] = [
          ...m.images.map((img) => ({
            type: 'image',
            source: {
              type: 'base64',
              media_type: img.mimeType,
              data: img.base64Data
            }
          })),
          { type: 'text', text: m.content }
        ];
        anthropicMessages.push({ role: 'user', content: blocks });
      } else {
        anthropicMessages.push({ role: 'user', content: m.content });
      }
      continue;
    }
    if (m.role === 'assistant') {
      const blocks: any[] = [];
      if (m.content) {
        blocks.push({ type: 'text', text: m.content });
      }
      if (m.toolCalls && m.toolCalls.length > 0) {
        for (const tc of m.toolCalls) {
          blocks.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.name,
            input: tc.arguments
          });
        }
      }
      anthropicMessages.push({
        role: 'assistant',
        content: blocks.length > 0 ? blocks : ''
      });
      continue;
    }
    if (m.role === 'tool') {
      const last = anthropicMessages[anthropicMessages.length - 1];
      const toolResultBlock = {
        type: 'tool_result',
        tool_use_id: m.toolCallId,
        content: m.content
      };
      if (last && last.role === 'user' && Array.isArray(last.content)) {
        last.content.push(toolResultBlock);
      } else {
        anthropicMessages.push({ role: 'user', content: [toolResultBlock] });
      }
    }
  }

  const payload: Record<string, unknown> = {
    model: params.modelId,
    max_tokens: params.maxTokens ?? 4096,
    temperature: params.temperature ?? 0.25,
    messages: anthropicMessages,
    stream: params.stream
  };
  if (systemParts.length > 0) {
    payload.system = systemParts.join('\n\n');
  }
  if (params.tools && params.tools.length > 0) {
    payload.tools = params.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema
    }));
  }

  const resp = await safeOutboundFetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    timeoutMs: 90_000,
    externalSignal: params.signal,
    secretsToScrub: params.secrets
  });

  const contentType = (resp.headers.get('content-type') || '').toLowerCase();
  if (!resp.ok) {
    const rawErr = await readBoundedResponseText(resp);
    throw new Error(parseUpstreamErrorBody(rawErr, resp.status, params.secrets));
  }

  if (params.stream && contentType.includes('text/event-stream')) {
    let fullText = '';
    const blockTools = new Map<number, { id: string; name: string; jsonRaw: string }>();
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;
    let stopReason: string | undefined;

    for await (const ev of parseSseEvents(resp)) {
      if (ev.data === '[DONE]') break;
      let chunk: any;
      try {
        chunk = JSON.parse(ev.data);
      } catch {
        continue;
      }
      if (chunk.type === 'message_start' && chunk.message?.usage) {
        inputTokens = chunk.message.usage.input_tokens;
      } else if (chunk.type === 'content_block_start') {
        const blk = chunk.content_block;
        if (blk?.type === 'tool_use') {
          blockTools.set(chunk.index ?? 0, {
            id: blk.id || `toolu_${Date.now().toString(36)}`,
            name: blk.name || '',
            jsonRaw: ''
          });
        }
      } else if (chunk.type === 'content_block_delta') {
        const delta = chunk.delta;
        if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
          fullText += delta.text;
          params.onTextDelta?.(delta.text);
        } else if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
          const entry = blockTools.get(chunk.index ?? 0);
          if (entry) entry.jsonRaw += delta.partial_json;
        }
      } else if (chunk.type === 'message_delta') {
        if (chunk.delta?.stop_reason) stopReason = chunk.delta.stop_reason;
        if (chunk.usage?.output_tokens !== undefined) {
          outputTokens = chunk.usage.output_tokens;
        }
      }
    }

    const toolCalls: UnifiedToolCall[] = Array.from(blockTools.values())
      .filter((t) => t.name)
      .map((t) => ({
        id: t.id,
        name: t.name,
        arguments: safeParseJsonObject(t.jsonRaw || '{}')
      }));

    return {
      text: fullText,
      toolCalls,
      finishReason: stopReason,
      usage:
        inputTokens !== undefined || outputTokens !== undefined
          ? {
              promptTokens: inputTokens,
              completionTokens: outputTokens,
              totalTokens: (inputTokens || 0) + (outputTokens || 0)
            }
          : undefined,
      usedProtocol: 'anthropic-messages',
      streamingUsed: true
    };
  }

  const rawText = await readBoundedResponseText(resp, 4 * 1024 * 1024);
  const json = JSON.parse(rawText);
  const contentBlocks = Array.isArray(json?.content) ? json.content : [];
  let text = '';
  const toolCalls: UnifiedToolCall[] = [];
  for (const blk of contentBlocks) {
    if (blk?.type === 'text' && typeof blk.text === 'string') {
      text += blk.text;
    } else if (blk?.type === 'tool_use' && blk.name) {
      toolCalls.push({
        id: String(blk.id || `toolu_${toolCalls.length}`),
        name: String(blk.name),
        arguments: blk.input && typeof blk.input === 'object' ? blk.input : {}
      });
    }
  }
  if (text) params.onTextDelta?.(text);

  return {
    text,
    toolCalls,
    finishReason: json?.stop_reason,
    usage: json?.usage
      ? {
          promptTokens: json.usage.input_tokens,
          completionTokens: json.usage.output_tokens,
          totalTokens: (json.usage.input_tokens || 0) + (json.usage.output_tokens || 0)
        }
      : undefined,
    usedProtocol: 'anthropic-messages',
    streamingUsed: false
  };
}

async function invokeGeminiGenerate(params: {
  provider: DevProviderPublicSummary;
  credentials: DecryptedProviderCredentials;
  modelId: string;
  messages: UnifiedChatMessage[];
  tools?: UnifiedAgentToolDefinition[];
  stream: boolean;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
  secrets: string[];
}): Promise<UnifiedCompletionResponse> {
  const cleanModel = encodeURIComponent(params.modelId.replace(/^models\//, ''));
  const actionPath = params.stream
    ? `/v1beta/models/${cleanModel}:streamGenerateContent?alt=sse`
    : `/v1beta/models/${cleanModel}:generateContent`;
  const url = buildEndpointUrl(params.provider.baseUrl, actionPath);
  const headers = {
    ...buildAuthHeaders(params.provider, params.credentials, 'gemini-generate'),
    'Content-Type': 'application/json'
  };

  const systemTexts: string[] = [];
  const contents: Array<{ role: 'user' | 'model'; parts: any[] }> = [];

  for (const m of params.messages) {
    if (m.role === 'system') {
      systemTexts.push(m.content);
      continue;
    }
    if (m.role === 'user') {
      const parts: any[] = [{ text: m.content }];
      if (m.images && m.images.length > 0) {
        for (const img of m.images) {
          parts.push({
            inlineData: {
              mimeType: img.mimeType,
              data: img.base64Data
            }
          });
        }
      }
      contents.push({ role: 'user', parts });
      continue;
    }
    if (m.role === 'assistant') {
      const parts: any[] = [];
      if (m.content) parts.push({ text: m.content });
      if (m.toolCalls && m.toolCalls.length > 0) {
        for (const tc of m.toolCalls) {
          parts.push({
            functionCall: {
              name: tc.name,
              args: tc.arguments
            }
          });
        }
      }
      contents.push({ role: 'model', parts: parts.length ? parts : [{ text: '' }] });
      continue;
    }
    if (m.role === 'tool') {
      contents.push({
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: m.name,
              response: safeParseJsonObject(m.content)
            }
          }
        ]
      });
    }
  }

  const payload: Record<string, unknown> = {
    contents,
    generationConfig: {
      temperature: params.temperature ?? 0.25,
      maxOutputTokens: params.maxTokens ?? 4096
    }
  };
  if (systemTexts.length > 0) {
    payload.systemInstruction = {
      parts: [{ text: systemTexts.join('\n\n') }]
    };
  }
  if (params.tools && params.tools.length > 0) {
    payload.tools = [
      {
        functionDeclarations: params.tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.inputSchema
        }))
      }
    ];
  }

  const resp = await safeOutboundFetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    timeoutMs: 90_000,
    externalSignal: params.signal,
    secretsToScrub: params.secrets
  });

  const contentType = (resp.headers.get('content-type') || '').toLowerCase();
  if (!resp.ok) {
    const rawErr = await readBoundedResponseText(resp);
    throw new Error(parseUpstreamErrorBody(rawErr, resp.status, params.secrets));
  }

  const extractParts = (json: any) => {
    const cand = json?.candidates?.[0];
    const parts = Array.isArray(cand?.content?.parts) ? cand.content.parts : [];
    let t = '';
    const calls: UnifiedToolCall[] = [];
    for (const p of parts) {
      if (typeof p?.text === 'string') t += p.text;
      if (p?.functionCall?.name) {
        calls.push({
          id: `gem_${Date.now().toString(36)}_${calls.length}`,
          name: String(p.functionCall.name),
          arguments:
            p.functionCall.args && typeof p.functionCall.args === 'object'
              ? p.functionCall.args
              : {}
        });
      }
    }
    return {
      text: t,
      calls,
      finishReason: cand?.finishReason,
      usage: json?.usageMetadata
        ? {
            promptTokens: json.usageMetadata.promptTokenCount,
            completionTokens: json.usageMetadata.candidatesTokenCount,
            totalTokens: json.usageMetadata.totalTokenCount
          }
        : undefined
    };
  };

  if (params.stream && contentType.includes('text/event-stream')) {
    let fullText = '';
    const allCalls: UnifiedToolCall[] = [];
    let finishReason: string | undefined;
    let usage: UnifiedCompletionResponse['usage'];

    for await (const ev of parseSseEvents(resp)) {
      if (ev.data === '[DONE]') break;
      let chunk: any;
      try {
        chunk = JSON.parse(ev.data);
      } catch {
        continue;
      }
      const ex = extractParts(chunk);
      if (ex.text) {
        fullText += ex.text;
        params.onTextDelta?.(ex.text);
      }
      if (ex.calls.length > 0) allCalls.push(...ex.calls);
      if (ex.finishReason) finishReason = ex.finishReason;
      if (ex.usage) usage = ex.usage;
    }

    return {
      text: fullText,
      toolCalls: allCalls,
      finishReason,
      usage,
      usedProtocol: 'gemini-generate',
      streamingUsed: true
    };
  }

  const rawText = await readBoundedResponseText(resp, 4 * 1024 * 1024);
  const ex = extractParts(JSON.parse(rawText));
  if (ex.text) params.onTextDelta?.(ex.text);
  return {
    text: ex.text,
    toolCalls: ex.calls,
    finishReason: ex.finishReason,
    usage: ex.usage,
    usedProtocol: 'gemini-generate',
    streamingUsed: false
  };
}
