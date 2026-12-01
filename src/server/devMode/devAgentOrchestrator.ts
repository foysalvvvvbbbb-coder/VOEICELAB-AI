import crypto from 'crypto';
import type {
  DevAgentContextOptions,
  DevAgentConversation,
  DevAgentMessage,
  DevTaskType,
  DevToolExecutionRecord
} from '../../types/productionDevMode.ts';
import type { ProductionAiRevision, ProductionProject } from '../../types/productionStudio.ts';
import type { CallerActorContext } from '../externalStudioStore.ts';
import { getProductionProjectForActor } from '../productionStudioStore.ts';
import {
  buildSelectiveProjectContext,
  DEFAULT_CONTEXT_OPTIONS,
  extractCodeBlocksFromMarkdown,
  sanitizeContextOptions
} from './devContextManager.ts';
import {
  appendConversationMessagesForActor,
  appendDiagnosticLogForActor,
  appendToolExecutionsForActor,
  checkProviderDailyLimitForActor,
  DevModeStoreError,
  getConversationForActor,
  getDeveloperStateForActor,
  recordUsageForActor,
  resolveDevActorKey,
  resolveProviderAndCredentialsForActor
} from './devModeStore.ts';
import {
  assertModelAuthorizedForProvider,
  invokeProviderCompletion,
  type UnifiedChatMessage
} from './devProviderAdapters.ts';
import { scrubSecretsFromText } from './devSecretStore.ts';
import {
  buildAvailableToolsForActor,
  executeStudioOrMcpToolCall
} from './devToolRegistry.ts';
import {
  bindUploadsToConversationForActor,
  listAgentUploadsForActor,
  loadMultimodalImageAttachmentsForActor
} from './devUploadManager.ts';

const activeControllers = new Map<string, AbortController>();

function makeRunKey(actor: CallerActorContext, conversationId: string): string {
  return `${resolveDevActorKey(actor)}::${conversationId}`;
}

export function cancelAgentConversationRun(
  actor: CallerActorContext,
  conversationId: string
): boolean {
  const key = makeRunKey(actor, conversationId);
  const ctrl = activeControllers.get(key);
  if (!ctrl) return false;
  ctrl.abort();
  return true;
}

export type AgentStreamEvent =
  | { type: 'start'; providerName: string; modelId: string; contextChars: number }
  | { type: 'token'; delta: string }
  | { type: 'tool_start'; toolName: string; args: Record<string, unknown> }
  | { type: 'tool_result'; record: DevToolExecutionRecord }
  | {
      type: 'proposal';
      projectId: string;
      revision: ProductionAiRevision;
      requiresDestructiveConfirmation?: boolean;
    }
  | { type: 'project_updated'; project: ProductionProject }
  | {
      type: 'done';
      conversation: DevAgentConversation;
      assistantMessage: DevAgentMessage;
      latestProject?: ProductionProject;
    }
  | { type: 'error'; message: string };

export async function runAgentConversationTurn(params: {
  actor: CallerActorContext;
  conversationId: string;
  userPrompt: string;
  uploadIds?: string[];
  projectId?: string | null;
  providerId?: string | null;
  modelId?: string | null;
  taskType?: DevTaskType;
  stream?: boolean;
  contextOptions?: Partial<DevAgentContextOptions>;
  onEvent?: (ev: AgentStreamEvent) => void;
  externalSignal?: AbortSignal;
}): Promise<{
  conversation: DevAgentConversation;
  assistantMessage: DevAgentMessage;
  latestProject?: ProductionProject;
}> {
  const incomingUploadIds = Array.isArray(params.uploadIds)
    ? params.uploadIds.map((x) => String(x || '').trim()).filter(Boolean)
    : [];
  const rawPrompt = String(params.userPrompt || '').trim();
  const cleanPrompt =
    rawPrompt ||
    (incomingUploadIds.length > 0
      ? 'Please inspect and analyze the uploaded file(s) and provide a complete diagnosis.'
      : '');
  if (!cleanPrompt) {
    throw new DevModeStoreError(400, 'EMPTY_PROMPT', 'Please enter a message or attach a file for the AI agent.');
  }

  const state = getDeveloperStateForActor(params.actor);
  if (!state.settings.enabled) {
    throw new DevModeStoreError(
      403,
      'DEVELOPER_MODE_DISABLED',
      'Developer Mode is currently disabled. Enable Developer Mode first.'
    );
  }

  const conv = getConversationForActor(params.actor, params.conversationId);
  const taskType: DevTaskType = params.taskType || conv.taskType || 'planning';

  // Resolve Provider & Model respecting manual choice and optional opt-in Task Routing
  let chosenProviderId = params.providerId || conv.providerId || null;
  let chosenModelId = params.modelId || conv.modelId || null;

  if (state.taskRouting.autoRoutingEnabled && !params.providerId && !params.modelId) {
    const route = state.taskRouting.routes[taskType];
    if (route?.providerId) chosenProviderId = route.providerId;
    if (route?.modelId) chosenModelId = route.modelId;
  }

  if (!chosenProviderId) {
    chosenProviderId = state.providers.find((p) => p.isDefault && p.enabled)?.providerId || null;
  }
  if (!chosenProviderId) {
    throw new DevModeStoreError(
      400,
      'NO_PROVIDER_CONFIGURED',
      'No enabled AI provider is configured. Add a provider (such as LLMsRelay) and discover models first.'
    );
  }

  const { provider, credentials } = resolveProviderAndCredentialsForActor(
    params.actor,
    chosenProviderId
  );
  if (!provider.enabled) {
    throw new DevModeStoreError(
      400,
      'PROVIDER_DISABLED',
      `Selected provider "${provider.name}" is disabled. Enable it or select another provider.`
    );
  }

  const finalModelId = chosenModelId || provider.defaultModelId || '';
  try {
    assertModelAuthorizedForProvider(provider, finalModelId);
  } catch (err: any) {
    throw new DevModeStoreError(400, 'MODEL_NOT_AUTHORIZED', err?.message || 'Invalid model selected.');
  }

  const { warningMessage } = checkProviderDailyLimitForActor(params.actor, provider.providerId);

  const targetProjectId =
    params.projectId !== undefined ? params.projectId : conv.projectId;
  let activeProject: ProductionProject | null = null;
  if (targetProjectId) {
    activeProject = getProductionProjectForActor(params.actor, targetProjectId);
  }

  const ctxOptions = sanitizeContextOptions(params.contextOptions || DEFAULT_CONTEXT_OPTIONS);
  const { contextText, summary: contextSummary, snapshotHashes } = buildSelectiveProjectContext(
    activeProject,
    ctxOptions,
    conv
  );

  const boundAttachments = bindUploadsToConversationForActor(
    params.actor,
    incomingUploadIds,
    conv.conversationId
  );

  // Save user message immediately so conversation history persists even on cancel/failure
  const userMessage: DevAgentMessage = {
    messageId: `msg_u_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
    role: 'user',
    content: cleanPrompt,
    attachments: boundAttachments.length > 0 ? boundAttachments : undefined,
    providerId: provider.providerId,
    providerName: provider.name,
    modelId: finalModelId,
    taskType,
    createdAt: new Date().toISOString()
  };

  const titleSuggestion =
    conv.messages.length === 0 ? cleanPrompt.slice(0, 64) : conv.title;

  let currentConv = await appendConversationMessagesForActor(
    params.actor,
    conv.conversationId,
    [userMessage],
    {
      title: titleSuggestion,
      projectId: targetProjectId,
      providerId: provider.providerId,
      modelId: finalModelId,
      taskType,
      ...(snapshotHashes
        ? {
            lastSentProjectVersion: snapshotHashes.projectVersion,
            lastSentContextHash: snapshotHashes.contextHash,
            lastSentSceneHashes: snapshotHashes.sceneHashes,
            lastSentCodeHashes: snapshotHashes.codeHashes
          }
        : {})
    }
  );

  const runKey = makeRunKey(params.actor, conv.conversationId);
  // Cancel any stale prior run for the same conversation
  activeControllers.get(runKey)?.abort();
  const controller = new AbortController();
  activeControllers.set(runKey, controller);

  if (params.externalSignal) {
    if (params.externalSignal.aborted) controller.abort();
    else params.externalSignal.addEventListener('abort', () => controller.abort(), { once: true });
  }

  params.onEvent?.({
    type: 'start',
    providerName: provider.name,
    modelId: finalModelId,
    contextChars: contextSummary.estimatedChars
  });

  const secretsToScrub = [
    credentials.apiKey,
    ...Object.values(credentials.customHeaders || {})
  ];

  const conversationUploads = listAgentUploadsForActor(params.actor, conv.conversationId);
  const uploadContextSection =
    conversationUploads.length > 0
      ? [
          `\n=== ATTACHED CONVERSATION FILES & MEDIA (${conversationUploads.length}) ===`,
          ...conversationUploads.slice(0, 20).map(
            (u) =>
              `- uploadId="${u.uploadId}" | fileName="${u.originalName}" | category="${u.category}" | mimeType="${u.mimeType}" | sizeBytes=${u.sizeBytes} | summary: ${u.analysisSummary || 'ready'}`
          ),
          `UPLOAD ANALYSIS WORKFLOW REQUIREMENT:`,
          `Whenever the user uploads or asks about attached files, call the appropriate inspection tool(s) (` +
            `inspect_uploaded_image, analyze_uploaded_document, inspect_uploaded_code, analyze_uploaded_audio, analyze_uploaded_video, inspect_uploaded_archive, analyze_error_logs) and include these 8 points clearly in your diagnosis:`,
          `1. File Name & File Type`,
          `2. Whether the File was Successfully Received`,
          `3. Whether File Analysis was Possible (and what method/tool was used)`,
          `4. Detected Issues / Findings (across all related uploaded files)`,
          `5. Probable Root Cause`,
          `6. Recommended Solution`,
          `7. Which Source File(s) need modification`,
          `8. How to Test after applying the change`
        ].join('\n')
      : '';

  const systemPrompt = [
    `You are the VoiceLab AI Production Studio Developer Agent.`,
    `Your role is to assist with Code-to-Video projects (scenes, layers, React/TSX, HTML/CSS/JS, SVG, keyframes, timeline, subtitles, render settings, and safe bug analysis).`,
    `Active Task Mode: ${taskType}.`,
    `CRITICAL RULES:`,
    `1. Operate on the active Production Studio project ONLY via the provided tools.`,
    `2. When asked about the VoiceLab AI codebase or repository (foysalvvvvbbbb-coder/VOEICELAB-AI), use the read-only GitHub tools (github_get_repo_tree, github_list_directory, github_search_repo_paths, github_read_file) to inspect actual files. Never guess or fabricate file contents.`,
    `3. Do NOT fabricate tool execution, file edits, API responses, or render outputs. If a tool fails, permission blocks a tool, or user confirmation is needed, report the exact error clearly.`,
    `4. Generated React/TSX/HTML/CSS/JS/SVG code runs exclusively inside a browser sandboxed iframe (never Node). Avoid eval, Function, cookies, localStorage, fetch, or external unapproved URLs.`,
    `5. When updating existing project visuals, scenes, subtitles, or code, prefer targeted minimal tools so diff previews stay clean and reviewable.`,
    `\n${contextText}${uploadContextSection}`
  ].join('\n');

  const currentTurnMultimodalImages = loadMultimodalImageAttachmentsForActor(
    params.actor,
    incomingUploadIds
  );

  const historyWindow = currentConv.messages.slice(-12);
  const messages: UnifiedChatMessage[] = [
    { role: 'system', content: systemPrompt },
    ...historyWindow
      .filter((m) => m.role === 'user' || (m.role === 'assistant' && m.content.trim()))
      .map((m) => {
        const isCurrentUserMsg = m.messageId === userMessage.messageId;
        const attNote =
          m.attachments && m.attachments.length > 0
            ? `\n\n[Attached Files in this message: ${m.attachments
                .map((a) => `${a.originalName} (uploadId: ${a.uploadId}, type: ${a.mimeType}, ${a.analysisSummary || a.category})`)
                .join(' | ')}]`
            : '';
        if (m.role === 'user') {
          return {
            role: 'user' as const,
            content: `${m.content}${attNote}`,
            images:
              isCurrentUserMsg && currentTurnMultimodalImages.length > 0
                ? currentTurnMultimodalImages
                : undefined
          };
        }
        return {
          role: 'assistant' as const,
          content: m.content
        };
      })
  ];

  const toolCtx = {
    actor: params.actor,
    conversationId: conv.conversationId,
    projectId: targetProjectId,
    providerLabel: provider.name,
    mcpServers: state.mcpServers,
    signal: controller.signal
  };

  const { definitions, mcpLookup } = buildAvailableToolsForActor(toolCtx);

  const allToolExecutions: DevToolExecutionRecord[] = [];
  const allProposedRevisions: Array<{
    projectId: string;
    revision: ProductionAiRevision;
    requiresDestructiveConfirmation?: boolean;
  }> = [];

  let latestProject: ProductionProject | undefined;
  let finalText = '';
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let totalTokens = 0;
  let aborted = false;
  let fatalError: string | undefined;

  const maxSteps = Math.max(1, Math.min(10, state.settings.defaultMaxAgentSteps || 6));

  try {
    for (let step = 0; step < maxSteps; step++) {
      if (controller.signal.aborted) {
        aborted = true;
        break;
      }

      let stepText = '';
      const response = await invokeProviderCompletion({
        provider,
        credentials,
        modelId: finalModelId,
        messages,
        tools: definitions.length > 0 ? definitions : undefined,
        stream: Boolean(params.stream),
        signal: controller.signal,
        onTextDelta: (delta) => {
          stepText += delta;
          params.onEvent?.({ type: 'token', delta });
        }
      });

      const responseText = response.text || stepText;
      if (responseText) {
        finalText = finalText ? `${finalText}\n\n${responseText}` : responseText;
      }

      if (response.usage) {
        totalPromptTokens += response.usage.promptTokens || 0;
        totalCompletionTokens += response.usage.completionTokens || 0;
        totalTokens +=
          response.usage.totalTokens ||
          (response.usage.promptTokens || 0) + (response.usage.completionTokens || 0);
      }

      if (!response.toolCalls || response.toolCalls.length === 0) {
        break;
      }

      messages.push({
        role: 'assistant',
        content: responseText,
        toolCalls: response.toolCalls
      });

      for (const tc of response.toolCalls) {
        if (controller.signal.aborted) {
          aborted = true;
          break;
        }
        params.onEvent?.({ type: 'tool_start', toolName: tc.name, args: tc.arguments });

        const outcome = await executeStudioOrMcpToolCall(
          tc.name,
          tc.arguments,
          toolCtx,
          mcpLookup
        );

        allToolExecutions.push(outcome.record);
        params.onEvent?.({ type: 'tool_result', record: outcome.record });

        if (outcome.proposedRevision) {
          allProposedRevisions.push(outcome.proposedRevision);
          params.onEvent?.({
            type: 'proposal',
            ...outcome.proposedRevision
          });
        }
        if (outcome.projectUpdated) {
          latestProject = outcome.projectUpdated;
          params.onEvent?.({
            type: 'project_updated',
            project: outcome.projectUpdated
          });
        }

        messages.push({
          role: 'tool',
          toolCallId: tc.id,
          name: tc.name,
          content: outcome.toolResultJson
        });
      }

      if (aborted) break;
    }

    await recordUsageForActor(params.actor, {
      providerId: provider.providerId,
      providerName: provider.name,
      modelId: finalModelId,
      taskType,
      success: true,
      promptTokens: totalPromptTokens,
      completionTokens: totalCompletionTokens,
      totalTokens,
      tokensSavedApprox: contextSummary.savedTokensApprox || 0,
      deltaMode: contextSummary.deltaMode || 'full'
    });
  } catch (err: any) {
    if (err?.name === 'AbortError' || controller.signal.aborted) {
      aborted = true;
    } else {
      fatalError = scrubSecretsFromText(
        err?.message || 'AI agent execution failed.',
        secretsToScrub
      );
      await recordUsageForActor(params.actor, {
        providerId: provider.providerId,
        providerName: provider.name,
        modelId: finalModelId,
        taskType,
        success: false,
        promptTokens: totalPromptTokens,
        completionTokens: totalCompletionTokens,
        totalTokens,
        tokensSavedApprox: contextSummary.savedTokensApprox || 0,
        deltaMode: contextSummary.deltaMode || 'full'
      });
      await appendDiagnosticLogForActor(
        params.actor,
        {
          level: 'error',
          category: 'agent',
          providerId: provider.providerId,
          message: `Agent error (${provider.name} / ${finalModelId}): ${fatalError}`
        },
        secretsToScrub
      );
      params.onEvent?.({ type: 'error', message: fatalError });
    }
  } finally {
    if (activeControllers.get(runKey) === controller) {
      activeControllers.delete(runKey);
    }
  }

  if (allToolExecutions.length > 0) {
    await appendToolExecutionsForActor(params.actor, allToolExecutions);
  }

  const warningPrefix = warningMessage ? `> ⚠ ${warningMessage}\n\n` : '';
  const scrubbedText = scrubSecretsFromText(
    warningPrefix +
      (finalText ||
        (aborted
          ? '[Generation cancelled by user.]'
          : fatalError
            ? `Execution error: ${fatalError}`
            : allToolExecutions.length > 0
              ? 'Completed tool actions.'
              : 'No output returned by model.')),
    secretsToScrub
  );

  const assistantMessage: DevAgentMessage = {
    messageId: `msg_a_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
    role: 'assistant',
    content: scrubbedText,
    providerId: provider.providerId,
    providerName: provider.name,
    modelId: finalModelId,
    taskType,
    usage:
      totalTokens > 0 || totalPromptTokens > 0 || totalCompletionTokens > 0 || (contextSummary.savedTokensApprox || 0) > 0
        ? {
            promptTokens: totalPromptTokens,
            completionTokens: totalCompletionTokens,
            totalTokens,
            tokensSavedApprox: contextSummary.savedTokensApprox || 0,
            deltaMode: contextSummary.deltaMode || 'full'
          }
        : undefined,
    toolExecutions: allToolExecutions.length > 0 ? allToolExecutions : undefined,
    proposedRevisions: allProposedRevisions.length > 0 ? allProposedRevisions : undefined,
    generatedCodeBlocks: extractCodeBlocksFromMarkdown(scrubbedText),
    error: fatalError,
    aborted,
    createdAt: new Date().toISOString()
  };

  currentConv = await appendConversationMessagesForActor(
    params.actor,
    conv.conversationId,
    [assistantMessage]
  );

  params.onEvent?.({
    type: 'done',
    conversation: currentConv,
    assistantMessage,
    latestProject
  });

  return {
    conversation: currentConv,
    assistantMessage,
    latestProject
  };
}
