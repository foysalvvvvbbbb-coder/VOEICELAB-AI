import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  Check,
  Code2,
  FileArchive,
  FileAudio,
  FileCode2,
  FileText,
  FileVideo,
  GitCompare,
  Image as ImageIcon,
  Layers,
  Loader2,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Paperclip,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Shield,
  SlidersHorizontal,
  Square,
  Trash2,
  Wrench,
  X
} from 'lucide-react';
import { auth, IS_FIREBASE_CONFIGURED } from '../../firebase';
import type {
  DevAgentContextOptions,
  DevAgentContextSummary,
  DevAgentConversation,
  DevModeSettings,
  DevPendingToolApproval,
  DevProviderPublicSummary,
  DevTaskType,
  DevToolExecutionRecord,
  DevUploadedAttachmentSummary
} from '../../types/productionDevMode';
import type {
  ProductionAiRevision,
  ProductionProject
} from '../../types/productionStudio';
import {
  ensureSessionInitialized,
  fetchApiJson,
  getCachedSessionTokenHeader,
  resolveApiUrl
} from '../../utils/apiClient';
import { CopyButton } from './CopyButton';
import { MessageContentRenderer } from './MessageContentRenderer';

interface DevAgentWorkspacePanelProps {
  activeProject: ProductionProject | null;
  settings: DevModeSettings;
  providers: DevProviderPublicSummary[];
  conversations: DevAgentConversation[];
  onRefreshState: () => Promise<void>;
  onProjectUpdated: (project: ProductionProject) => Promise<void>;
  onRestoreVersion: (versionId: string) => Promise<void>;
  onNotify: (type: 'ok' | 'error', text: string) => void;
  onGoToProviders: () => void;
}

const DEFAULT_CTX: DevAgentContextOptions = {
  focusSceneId: null,
  includeCodeSummary: true,
  includeFullCodeFiles: false,
  includeAssets: true,
  includeSubtitles: true,
  includeRenderConfig: true,
  changedSinceVersion: null
};

const ACCEPTED_UPLOAD_EXTENSIONS = [
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.pdf',
  '.txt',
  '.md',
  '.docx',
  '.log',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.json',
  '.css',
  '.html',
  '.py',
  '.zip',
  '.mp3',
  '.wav',
  '.m4a',
  '.aac',
  '.ogg',
  '.flac',
  '.webm',
  '.mp4',
  '.mov'
];

const ACCEPT_ATTR = [
  ...ACCEPTED_UPLOAD_EXTENSIONS,
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/pdf',
  'text/plain',
  'text/markdown',
  'application/zip',
  'audio/*',
  'video/mp4',
  'video/webm',
  'video/quicktime'
].join(',');

interface LocalAttachmentItem {
  localId: string;
  file: File;
  localPreviewUrl: string | null;
  status: 'uploading' | 'ready' | 'error';
  progressPct: number;
  errorText: string | null;
  uploaded: DevUploadedAttachmentSummary | null;
}

function formatBytesLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const DevAgentWorkspacePanel: React.FC<DevAgentWorkspacePanelProps> = ({
  activeProject,
  settings,
  providers,
  conversations,
  onRefreshState,
  onProjectUpdated,
  onRestoreVersion,
  onNotify,
  onGoToProviders
}) => {
  const [selectedConversationId, setSelectedConversationId] = useState<string | null>(
    conversations[0]?.conversationId || null
  );
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [contextPanelOpen, setContextPanelOpen] = useState(false);

  const enabledProviders = useMemo(() => providers.filter((p) => p.enabled), [providers]);
  const defaultProv = useMemo(
    () => enabledProviders.find((p) => p.isDefault) || enabledProviders[0] || null,
    [enabledProviders]
  );

  const [selectedProviderId, setSelectedProviderId] = useState<string>(
    defaultProv?.providerId || ''
  );
  const [selectedModelId, setSelectedModelId] = useState<string>(
    defaultProv?.defaultModelId || ''
  );
  const [taskType, setTaskType] = useState<DevTaskType>('planning');
  const [promptDraft, setPromptDraft] = useState('');

  const [contextOptions, setContextOptions] = useState<DevAgentContextOptions>(DEFAULT_CTX);
  const [contextSummary, setContextSummary] = useState<DevAgentContextSummary | null>(null);

  // Live streaming states
  const [isStreaming, setIsStreaming] = useState(false);
  const [streamText, setStreamText] = useState('');
  const [streamTools, setStreamTools] = useState<DevToolExecutionRecord[]>([]);
  const [streamProposals, setStreamProposals] = useState<
    Array<{
      projectId: string;
      revision: ProductionAiRevision;
      requiresDestructiveConfirmation?: boolean;
    }>
  >([]);
  const streamAbortRef = useRef<AbortController | null>(null);

  // Proposal confirmation & resolution tracking
  const [destructiveChecks, setDestructiveChecks] = useState<Record<string, boolean>>({});
  const [resolvedProposals, setResolvedProposals] = useState<
    Record<string, ProductionAiRevision>
  >({});
  const [resolvingRevId, setResolvingRevId] = useState<string | null>(null);

  // Server-side Level 2 / Level 3 tool action approval tracking
  const [resolvedToolApprovals, setResolvedToolApprovals] = useState<
    Record<string, DevPendingToolApproval>
  >({});
  const [resolvingApprovalId, setResolvingApprovalId] = useState<string | null>(null);

  // Universal File & Media Upload states
  const [attachments, setAttachments] = useState<LocalAttachmentItem[]>([]);
  const [isDragOver, setIsDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  const activeConversation = useMemo(
    () => conversations.find((c) => c.conversationId === selectedConversationId) || conversations[0] || null,
    [conversations, selectedConversationId]
  );

  useEffect(() => {
    if (!activeConversation && conversations.length > 0) {
      setSelectedConversationId(conversations[0].conversationId);
    }
  }, [activeConversation, conversations]);

  // Keep provider / model coherent when provider list updates
  useEffect(() => {
    if (!selectedProviderId && defaultProv) {
      setSelectedProviderId(defaultProv.providerId);
      setSelectedModelId(defaultProv.defaultModelId || '');
      return;
    }
    const prov = enabledProviders.find((p) => p.providerId === selectedProviderId);
    if (!prov && defaultProv) {
      setSelectedProviderId(defaultProv.providerId);
      setSelectedModelId(defaultProv.defaultModelId || '');
    } else if (prov) {
      const models = [
        ...prov.manualModels,
        ...prov.discoveredModels.filter((d) => !prov.manualModels.some((m) => m.id === d.id))
      ];
      if (!models.some((m) => m.id === selectedModelId)) {
        setSelectedModelId(prov.defaultModelId || models[0]?.id || '');
      }
    }
  }, [enabledProviders, defaultProv, selectedProviderId, selectedModelId]);

  const activeProvider = useMemo(
    () => enabledProviders.find((p) => p.providerId === selectedProviderId) || null,
    [enabledProviders, selectedProviderId]
  );

  const availableModels = useMemo(() => {
    if (!activeProvider) return [];
    return [
      ...activeProvider.manualModels,
      ...activeProvider.discoveredModels.filter(
        (d) => !activeProvider.manualModels.some((m) => m.id === d.id)
      )
    ];
  }, [activeProvider]);

  const verifiedServerProjectRef = useRef<Set<string>>(new Set());

  const buildCompactProjectSnapshot = useCallback((proj: ProductionProject | null) => {
    if (!proj) return undefined;
    const trimRefs = (refs: ProductionProject['images'] = []) =>
      refs.map((r) => {
        if (!r || typeof r !== 'object') return r;
        const raw = r as ProductionProject['images'][number] & { dataUrl?: string };
        if (typeof raw.dataUrl === 'string' && raw.dataUrl.length > 48_000) {
          const { dataUrl: _omit, ...rest } = raw;
          return rest;
        }
        return r;
      });
    return {
      ...proj,
      images: trimRefs(proj.images),
      videoAssets: trimRefs(proj.videoAssets),
      audioAssets: trimRefs(proj.audioAssets),
      fontAssets: trimRefs(proj.fontAssets || []),
      subtitleAssets: trimRefs(proj.subtitleAssets || []),
      versions: Array.isArray(proj.versions) ? proj.versions.slice(0, 20) : []
    };
  }, []);

  // Preview context size whenever contextPanelOpen or options change (and auto-rehydrate if server restarted)
  useEffect(() => {
    let cancelled = false;
    const runPreview = async () => {
      try {
        const res = await fetchApiJson<{ summary: DevAgentContextSummary; projectMissing?: boolean }>(
          '/api/production-studio/dev/context-preview',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              projectId: activeProject?.projectId || null,
              contextOptions
            })
          }
        );
        if (cancelled) return;
        if (res.projectMissing && activeProject) {
          // Server lost ephemeral disk after restart — silently rehydrate activeProject and recompute context
          const recovered = await fetchApiJson<{ summary: DevAgentContextSummary; projectMissing?: boolean }>(
            '/api/production-studio/dev/context-preview',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                projectId: activeProject.projectId,
                projectSnapshot: buildCompactProjectSnapshot(activeProject),
                contextOptions
              })
            }
          ).catch(() => null);
          if (!cancelled && recovered) {
            if (!recovered.projectMissing) {
              verifiedServerProjectRef.current.add(activeProject.projectId);
            }
            setContextSummary(recovered.summary);
          }
          return;
        }
        if (activeProject?.projectId && !res.projectMissing) {
          verifiedServerProjectRef.current.add(activeProject.projectId);
        }
        setContextSummary(res.summary);
      } catch {
        // Non-fatal preview error
      }
    };
    void runPreview();
    return () => {
      cancelled = true;
    };
  }, [activeProject, contextOptions, buildCompactProjectSnapshot]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [activeConversation?.messages.length, streamText, streamTools.length]);

  const createNewConversation = useCallback(async () => {
    const res = await fetchApiJson<{ conversation: DevAgentConversation }>(
      '/api/production-studio/dev/conversations',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: activeProject?.projectId || null,
          providerId: selectedProviderId || null,
          modelId: selectedModelId || null,
          taskType
        })
      }
    );
    await onRefreshState();
    setSelectedConversationId(res.conversation.conversationId);
    setSidebarOpen(false);
    return res.conversation;
  }, [activeProject?.projectId, selectedProviderId, selectedModelId, taskType, onRefreshState]);

  const handleDeleteConversation = async (conversationId: string) => {
    try {
      await fetchApiJson(
        `/api/production-studio/dev/conversations/${encodeURIComponent(conversationId)}`,
        { method: 'DELETE' }
      );
      if (selectedConversationId === conversationId) {
        setSelectedConversationId(null);
      }
      await onRefreshState();
    } catch (err: any) {
      onNotify('error', err?.message || 'Could not delete conversation.');
    }
  };

  const handleStopStreaming = async () => {
    streamAbortRef.current?.abort();
    if (activeConversation) {
      await fetchApiJson(
        `/api/production-studio/dev/conversations/${encodeURIComponent(activeConversation.conversationId)}/cancel`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }
      ).catch(() => {});
    }
  };

  const uploadSingleAttachmentItem = useCallback(
    async (localId: string, file: File) => {
      const lowerName = file.name.toLowerCase();
      const dotIdx = lowerName.lastIndexOf('.');
      const ext = dotIdx !== -1 ? lowerName.slice(dotIdx) : '';

      if (!ACCEPTED_UPLOAD_EXTENSIONS.includes(ext)) {
        setAttachments((prev) =>
          prev.map((item) =>
            item.localId === localId
              ? {
                  ...item,
                  status: 'error',
                  progressPct: 0,
                  errorText: `Unsupported format (${ext || 'no extension'}).`
                }
              : item
          )
        );
        return;
      }

      if (file.size <= 0) {
        setAttachments((prev) =>
          prev.map((item) =>
            item.localId === localId
              ? { ...item, status: 'error', progressPct: 0, errorText: 'File is empty (0 bytes).' }
              : item
          )
        );
        return;
      }

      if (file.size > 50 * 1024 * 1024) {
        setAttachments((prev) =>
          prev.map((item) =>
            item.localId === localId
              ? {
                  ...item,
                  status: 'error',
                  progressPct: 0,
                  errorText: 'File exceeds maximum 50 MB limit.'
                }
              : item
          )
        );
        return;
      }

      setAttachments((prev) =>
        prev.map((item) =>
          item.localId === localId
            ? { ...item, status: 'uploading', progressPct: 4, errorText: null }
            : item
        )
      );

      try {
        await ensureSessionInitialized(false);
        const tok = getCachedSessionTokenHeader();
        let idToken: string | null = null;
        if (IS_FIREBASE_CONFIGURED && auth?.currentUser) {
          try {
            idToken = await auth.currentUser.getIdToken();
          } catch {
            idToken = null;
          }
        }

        const formData = new FormData();
        formData.append('file', file);
        if (activeConversation?.conversationId) {
          formData.append('conversationId', activeConversation.conversationId);
        }

        const uploadUrl = resolveApiUrl('/api/production-studio/dev/uploads');

        const uploadedSummary = await new Promise<DevUploadedAttachmentSummary>(
          (resolve, reject) => {
            const xhr = new XMLHttpRequest();
            xhr.open('POST', uploadUrl, true);
            xhr.withCredentials = true;
            xhr.setRequestHeader('X-Requested-With', 'VoiceLab-Web-Client');
            if (tok) xhr.setRequestHeader('X-VoiceLab-Session', tok);
            if (idToken) xhr.setRequestHeader('Authorization', `Bearer ${idToken}`);

            xhr.upload.onprogress = (ev) => {
              if (ev.lengthComputable && ev.total > 0) {
                const pct = Math.max(8, Math.min(96, Math.round((ev.loaded / ev.total) * 100)));
                setAttachments((prev) =>
                  prev.map((item) =>
                    item.localId === localId ? { ...item, progressPct: pct } : item
                  )
                );
              }
            };

            xhr.onload = () => {
              let parsed: any = null;
              try {
                parsed = JSON.parse(xhr.responseText || '{}');
              } catch {
                parsed = null;
              }
              if (xhr.status >= 200 && xhr.status < 300 && parsed?.upload) {
                resolve(parsed.upload as DevUploadedAttachmentSummary);
              } else {
                reject(
                  new Error(
                    parsed?.error || `Upload failed (HTTP ${xhr.status}).`
                  )
                );
              }
            };

            xhr.onerror = () => {
              reject(new Error('Network error while uploading attachment.'));
            };

            xhr.send(formData);
          }
        );

        setAttachments((prev) =>
          prev.map((item) =>
            item.localId === localId
              ? {
                  ...item,
                  status: 'ready',
                  progressPct: 100,
                  errorText: null,
                  uploaded: uploadedSummary
                }
              : item
          )
        );
      } catch (err: any) {
        const errMsg = err?.message || 'Attachment upload failed.';
        setAttachments((prev) =>
          prev.map((item) =>
            item.localId === localId
              ? {
                  ...item,
                  status: 'error',
                  progressPct: 0,
                  errorText: errMsg
                }
              : item
          )
        );
      }
    },
    [activeConversation?.conversationId]
  );

  const handleFilesSelected = useCallback(
    (fileList: FileList | File[] | null) => {
      if (!fileList) return;
      const files = Array.from(fileList);
      if (files.length === 0) return;

      const newItems: LocalAttachmentItem[] = files.map((file) => {
        const isImg = /\.(png|jpe?g|webp)$/i.test(file.name);
        const localPreviewUrl = isImg ? URL.createObjectURL(file) : null;
        return {
          localId: `att_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
          file,
          localPreviewUrl,
          status: 'uploading',
          progressPct: 2,
          errorText: null,
          uploaded: null
        };
      });

      setAttachments((prev) => [...prev, ...newItems]);
      for (const item of newItems) {
        void uploadSingleAttachmentItem(item.localId, item.file);
      }
    },
    [uploadSingleAttachmentItem]
  );

  const handleRemoveAttachment = useCallback(async (localId: string) => {
    let targetUploadId: string | null = null;
    setAttachments((prev) => {
      const target = prev.find((x) => x.localId === localId);
      if (target?.localPreviewUrl) {
        try {
          URL.revokeObjectURL(target.localPreviewUrl);
        } catch {
          // Ignore revoke error
        }
      }
      if (target?.uploaded?.uploadId) {
        targetUploadId = target.uploaded.uploadId;
      }
      return prev.filter((x) => x.localId !== localId);
    });
    if (targetUploadId) {
      await fetchApiJson(
        `/api/production-studio/dev/uploads/${encodeURIComponent(targetUploadId)}`,
        { method: 'DELETE' }
      ).catch(() => {});
    }
  }, []);

  const handleRetryAttachment = useCallback(
    (localId: string) => {
      const found = attachments.find((a) => a.localId === localId);
      if (!found) return;
      void uploadSingleAttachmentItem(found.localId, found.file);
    },
    [attachments, uploadSingleAttachmentItem]
  );

  const readyUploads = useMemo(
    () =>
      attachments
        .filter((a) => a.status === 'ready' && a.uploaded)
        .map((a) => a.uploaded!),
    [attachments]
  );

  const anyUploading = useMemo(
    () => attachments.some((a) => a.status === 'uploading'),
    [attachments]
  );

  const handleSendMessage = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const prompt = promptDraft.trim();
    if ((!prompt && readyUploads.length === 0) || isStreaming || anyUploading) return;

    if (!settings.enabled) {
      onNotify('error', 'Developer Mode is disabled. Toggle Enable Developer Mode at the top.');
      return;
    }
    if (!activeProvider || !selectedModelId) {
      onNotify('error', 'Select an enabled provider and an authorized model first.');
      return;
    }

    const uploadIdsToSend = readyUploads.map((u) => u.uploadId);

    setPromptDraft('');
    setAttachments((prev) => {
      for (const item of prev) {
        if (item.localPreviewUrl) {
          try {
            URL.revokeObjectURL(item.localPreviewUrl);
          } catch {
            // Ignore
          }
        }
      }
      return [];
    });
    setIsStreaming(true);
    setStreamText('');
    setStreamTools([]);
    setStreamProposals([]);

    const controller = new AbortController();
    streamAbortRef.current = controller;

    try {
      let conv = activeConversation;
      if (!conv) {
        conv = await createNewConversation();
      }

      await ensureSessionInitialized(false);
      const headers = new Headers({
        Accept: 'text/event-stream',
        'Content-Type': 'application/json',
        'X-Requested-With': 'VoiceLab-Web-Client'
      });
      const tok = getCachedSessionTokenHeader();
      if (tok) headers.set('X-VoiceLab-Session', tok);
      if (IS_FIREBASE_CONFIGURED && auth?.currentUser) {
        try {
          const idToken = await auth.currentUser.getIdToken();
          if (idToken) headers.set('Authorization', `Bearer ${idToken}`);
        } catch {
          // Proceed with session token
        }
      }

      const url = resolveApiUrl(
        `/api/production-studio/dev/conversations/${encodeURIComponent(conv.conversationId)}/messages?stream=1`
      );
      const needsSnapshotFallback = Boolean(
        activeProject?.projectId && !verifiedServerProjectRef.current.has(activeProject.projectId)
      );
      const resp = await fetch(url, {
        method: 'POST',
        headers,
        credentials: 'include',
        signal: controller.signal,
        body: JSON.stringify({
          prompt:
            prompt ||
            'Please inspect and analyze the uploaded file(s) and provide a complete diagnosis.',
          uploadIds: uploadIdsToSend.length > 0 ? uploadIdsToSend : undefined,
          projectId: activeProject?.projectId || null,
          projectSnapshot: needsSnapshotFallback
            ? buildCompactProjectSnapshot(activeProject)
            : undefined,
          providerId: activeProvider.providerId,
          modelId: selectedModelId,
          taskType,
          contextOptions
        })
      });

      const ct = (resp.headers.get('content-type') || '').toLowerCase();
      if (!resp.ok && !ct.includes('text/event-stream')) {
        const errJson = await resp.json().catch(() => null);
        throw new Error(errJson?.error || `Request failed (HTTP ${resp.status}).`);
      }

      if (ct.includes('text/event-stream') && resp.body) {
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          let idx: number;
          while ((idx = buffer.indexOf('\n\n')) !== -1) {
            const rawBlock = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            for (const line of rawBlock.split('\n')) {
              if (!line.startsWith('data:')) continue;
              const jsonStr = line.slice(5).trim();
              if (!jsonStr) continue;
              try {
                const ev = JSON.parse(jsonStr);
                if (ev.type === 'token' && typeof ev.delta === 'string') {
                  setStreamText((prev) => prev + ev.delta);
                } else if (ev.type === 'tool_result' && ev.record) {
                  setStreamTools((prev) => [...prev, ev.record]);
                } else if (ev.type === 'proposal' && ev.revision) {
                  setStreamProposals((prev) => [
                    ...prev,
                    {
                      projectId: ev.projectId,
                      revision: ev.revision,
                      requiresDestructiveConfirmation: ev.requiresDestructiveConfirmation
                    }
                  ]);
                } else if (ev.type === 'project_updated' && ev.project) {
                  await onProjectUpdated(ev.project);
                } else if (ev.type === 'error' && ev.message) {
                  onNotify('error', ev.message);
                } else if (ev.type === 'done' && ev.latestProject) {
                  await onProjectUpdated(ev.latestProject);
                }
              } catch {
                // Ignore malformed frame
              }
            }
          }
        }
      }

      await onRefreshState();
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        onNotify('error', err?.message || 'Agent request failed.');
      }
      await onRefreshState();
    } finally {
      setIsStreaming(false);
      setStreamText('');
      setStreamTools([]);
      setStreamProposals([]);
      streamAbortRef.current = null;
    }
  };

  const handleResolveProposal = async (
    projectId: string,
    revision: ProductionAiRevision,
    action: 'accept' | 'reject',
    requiresDestructiveConfirmation?: boolean
  ) => {
    if (action === 'accept' && requiresDestructiveConfirmation && !destructiveChecks[revision.revisionId]) {
      onNotify(
        'error',
        'Check the destructive action confirmation box before accepting scene/layer deletion.'
      );
      return;
    }
    setResolvingRevId(revision.revisionId);
    try {
      const res = await fetchApiJson<{
        project: ProductionProject;
        revision: ProductionAiRevision;
      }>(
        `/api/production-studio/dev/projects/${encodeURIComponent(projectId)}/proposals/${encodeURIComponent(revision.revisionId)}/${action}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            confirmDestructive: Boolean(destructiveChecks[revision.revisionId])
          })
        }
      );
      setResolvedProposals((prev) => ({
        ...prev,
        [revision.revisionId]: res.revision
      }));
      if (action === 'accept') {
        await onProjectUpdated(res.project);
        onNotify(
          'ok',
          `Applied proposal (v${res.project.currentVersionNumber}). Auto-backup snapshot saved.`
        );
      } else {
        onNotify('ok', 'Rejected AI change proposal.');
      }
    } catch (err: any) {
      onNotify('error', err?.message || `Failed to ${action} proposal.`);
    } finally {
      setResolvingRevId(null);
    }
  };

  const handleResolveToolApproval = async (
    approval: DevPendingToolApproval,
    action: 'approve' | 'reject'
  ) => {
    setResolvingApprovalId(approval.approvalId);
    try {
      const res = await fetchApiJson<{
        approval: DevPendingToolApproval;
        record?: DevToolExecutionRecord;
      }>(
        `/api/production-studio/dev/tool-approvals/${encodeURIComponent(approval.approvalId)}/${action}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}'
        }
      );
      setResolvedToolApprovals((prev) => ({
        ...prev,
        [approval.approvalId]: res.approval
      }));
      await onRefreshState();
      if (action === 'approve') {
        if (res.approval.status === 'approved-executed') {
          onNotify('ok', `Approved and executed ${approval.toolName}: ${res.approval.resultSummary || 'Success'}`);
        } else {
          onNotify('error', `Approved ${approval.toolName}, but execution returned error: ${res.approval.resultSummary || 'Failed'}`);
        }
      } else {
        onNotify('ok', `Rejected tool action ${approval.toolName}.`);
      }
    } catch (err: any) {
      onNotify('error', err?.message || `Failed to ${action} tool approval.`);
    } finally {
      setResolvingApprovalId(null);
    }
  };

  const handleValidateAndProposeCode = async (
    blockKey: string,
    language: string,
    code: string
  ) => {
    if (!activeProject) {
      onNotify('error', 'Select an active project first to apply generated code.');
      return;
    }
    const isHtml = language === 'html' || language === 'htm';
    const isCss = language === 'css';
    const isSvg = language === 'svg' || code.trim().startsWith('<svg');
    const codePatch = isSvg
      ? { svgMarkup: code }
      : isHtml
        ? { entryMode: 'html' as const, htmlCode: code }
        : isCss
          ? { entryMode: 'html' as const, cssCode: code }
          : language === 'js' || language === 'javascript'
            ? { entryMode: 'html' as const, jsCode: code }
            : { entryMode: 'react' as const, reactCode: code };

    try {
      const res = await fetchApiJson<{ revision: ProductionAiRevision }>(
        `/api/production-studio/projects/${encodeURIComponent(activeProject.projectId)}/revisions/preview`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sourceLabel: `Agent Code Snippet (${language})`,
            providerId: 'mcp-adapter',
            patch: {
              mode: 'code-update',
              codePatch
            }
          })
        }
      );
      setStreamProposals((prev) => [
        ...prev,
        { projectId: activeProject.projectId, revision: res.revision }
      ]);
      onNotify('ok', 'Code validated cleanly and prepared as a Change Proposal below.');
    } catch (err: any) {
      onNotify('error', err?.message || 'Code validation failed.');
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 min-h-[540px]">
      {/* Mobile Sidebar Toggle + Sessions List */}
      <div
        className={`lg:col-span-3 bg-[#12231D] border border-[#19352A] rounded-2xl p-3 flex flex-col gap-2.5 ${
          sidebarOpen ? 'block' : 'hidden lg:flex'
        }`}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-bold text-[#F4F8F5]">Sessions ({conversations.length})</span>
          <button
            type="button"
            onClick={() => void createNewConversation()}
            className="px-2.5 py-1.5 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 text-[11px] font-semibold text-[#F4F8F5] inline-flex items-center gap-1 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>New</span>
          </button>
        </div>

        <div className="flex-1 overflow-y-auto space-y-1.5 max-h-[420px]">
          {conversations.length === 0 ? (
            <div className="text-[11px] text-[#A2B5AA] py-4 text-center">
              Start a session to inspect, build, or debug your active Code-to-Video project.
            </div>
          ) : (
            conversations.map((c) => {
              const active = activeConversation?.conversationId === c.conversationId;
              return (
                <div
                  key={c.conversationId}
                  onClick={() => {
                    setSelectedConversationId(c.conversationId);
                    setSidebarOpen(false);
                  }}
                  className={`rounded-xl px-2.5 py-2 border text-xs flex items-center justify-between gap-2 cursor-pointer transition ${
                    active
                      ? 'bg-[#19352A] border-[#42D9A0] text-[#F4F8F5]'
                      : 'bg-[#0B1512] border-[#19352A] text-[#A2B5AA] hover:text-[#F4F8F5]'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="font-medium truncate">{c.title}</div>
                    <div className="text-[10px] font-mono opacity-75 truncate">
                      {c.messages.length} msgs · {c.modelId || 'no model'}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleDeleteConversation(c.conversationId);
                    }}
                    className="p-1 text-[#A2B5AA] hover:text-red-300 shrink-0 cursor-pointer"
                    title="Delete session"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Main Agent Conversation Area */}
      <div className="lg:col-span-9 bg-[#12231D] border border-[#19352A] rounded-2xl flex flex-col overflow-hidden">
        {/* Top Control Toolbar */}
        <div className="p-3 border-b border-[#19352A] bg-[#0B1512]/50 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setSidebarOpen((v) => !v)}
                className="lg:hidden p-1.5 rounded-lg bg-[#0B1512] border border-[#19352A] text-[#A2B5AA] hover:text-[#F4F8F5] cursor-pointer"
              >
                {sidebarOpen ? (
                  <PanelLeftClose className="w-4 h-4" />
                ) : (
                  <PanelLeftOpen className="w-4 h-4" />
                )}
              </button>
              <div className="text-xs font-bold text-[#F4F8F5] flex items-center gap-1.5">
                <Bot className="w-4 h-4 text-[#42D9A0]" />
                <span>
                  {activeProject
                    ? `Project: ${activeProject.name} (v${activeProject.currentVersionNumber})`
                    : 'No Project Selected'}
                </span>
              </div>
            </div>

            <button
              type="button"
              onClick={() => setContextPanelOpen((v) => !v)}
              className="px-2.5 py-1.5 rounded-xl bg-[#0B1512] border border-[#19352A] text-[11px] font-medium text-[#A2B5AA] hover:text-[#F4F8F5] inline-flex items-center gap-1.5 cursor-pointer"
            >
              <SlidersHorizontal className="w-3.5 h-3.5 text-[#42D9A0]" />
              <span>
                Context: ~{contextSummary?.estimatedTokensApprox ?? 0} tok
              </span>
            </button>
          </div>

          {/* Provider / Model / Task Mode selectors */}
          {enabledProviders.length === 0 ? (
            <div className="bg-[#0B1512] border border-amber-500/30 rounded-xl px-3 py-2 flex items-center justify-between gap-2 text-xs">
              <span className="text-amber-200">
                No enabled AI provider configured yet. Connect LLMsRelay or another API provider to start the AI Agent.
              </span>
              <button
                type="button"
                onClick={onGoToProviders}
                className="px-2.5 py-1 rounded-lg bg-[#16A36A] text-[#F4F8F5] font-semibold shrink-0 cursor-pointer"
              >
                Configure Provider
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
              <select
                value={selectedProviderId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setSelectedProviderId(nextId);
                  const nextProv = enabledProviders.find((p) => p.providerId === nextId);
                  setSelectedModelId(nextProv?.defaultModelId || '');
                }}
                className="px-2.5 py-1.5 rounded-xl bg-[#0B1512] border border-[#19352A] text-[#F4F8F5]"
              >
                {enabledProviders.map((p) => (
                  <option key={p.providerId} value={p.providerId}>
                    {p.name} ({p.connectionStatus})
                  </option>
                ))}
              </select>

              <select
                value={selectedModelId}
                onChange={(e) => setSelectedModelId(e.target.value)}
                className="px-2.5 py-1.5 rounded-xl bg-[#0B1512] border border-[#19352A] font-mono text-[#F4F8F5]"
              >
                {availableModels.length === 0 ? (
                  <option value="">No authorized models — click Discover</option>
                ) : (
                  availableModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.id}
                    </option>
                  ))
                )}
              </select>

              <select
                value={taskType}
                onChange={(e) => setTaskType(e.target.value as DevTaskType)}
                className="px-2.5 py-1.5 rounded-xl bg-[#0B1512] border border-[#19352A] text-[#F4F8F5]"
              >
                <option value="planning">Task: Planning</option>
                <option value="code-generation">Task: Code Generation</option>
                <option value="scene-creation">Task: Scene Creation</option>
                <option value="error-analysis">Task: Error Analysis</option>
              </select>
            </div>
          )}

          {/* Selective Incremental Context Drawer */}
          {contextPanelOpen && (
            <div className="bg-[#0B1512] border border-[#19352A] rounded-xl p-3 space-y-2 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-[#F4F8F5]">
                  Selective Incremental Project Context
                </span>
                <span className="font-mono text-[11px] text-[#42D9A0]">
                  {contextSummary?.estimatedChars ?? 0} chars (~
                  {contextSummary?.estimatedTokensApprox ?? 0} tokens)
                </span>
              </div>
              {contextSummary &&
                contextSummary.estimatedChars > settings.warnOnLargeContextChars && (
                  <div className="text-[11px] text-amber-300 bg-amber-950/30 border border-amber-700/40 rounded-lg px-2.5 py-1.5">
                    Large context warning: consider disabling &ldquo;Full Code Files&rdquo; so the agent fetches files incrementally via tools.
                  </div>
                )}
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-[11px] text-[#A2B5AA]">
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={contextOptions.includeCodeSummary}
                    onChange={(e) =>
                      setContextOptions((prev) => ({
                        ...prev,
                        includeCodeSummary: e.target.checked
                      }))
                    }
                    className="accent-[#16A36A]"
                  />
                  <span>Code Summary</span>
                </label>
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={contextOptions.includeFullCodeFiles}
                    onChange={(e) =>
                      setContextOptions((prev) => ({
                        ...prev,
                        includeFullCodeFiles: e.target.checked
                      }))
                    }
                    className="accent-[#16A36A]"
                  />
                  <span>Full Code Files</span>
                </label>
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={contextOptions.includeAssets}
                    onChange={(e) =>
                      setContextOptions((prev) => ({
                        ...prev,
                        includeAssets: e.target.checked
                      }))
                    }
                    className="accent-[#16A36A]"
                  />
                  <span>Assets Metadata</span>
                </label>
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={contextOptions.includeSubtitles}
                    onChange={(e) =>
                      setContextOptions((prev) => ({
                        ...prev,
                        includeSubtitles: e.target.checked
                      }))
                    }
                    className="accent-[#16A36A]"
                  />
                  <span>Subtitles Summary</span>
                </label>
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={contextOptions.includeRenderConfig}
                    onChange={(e) =>
                      setContextOptions((prev) => ({
                        ...prev,
                        includeRenderConfig: e.target.checked
                      }))
                    }
                    className="accent-[#16A36A]"
                  />
                  <span>Render Config</span>
                </label>
                {activeProject && activeProject.scenes.length > 0 && (
                  <select
                    value={contextOptions.focusSceneId || ''}
                    onChange={(e) =>
                      setContextOptions((prev) => ({
                        ...prev,
                        focusSceneId: e.target.value || null
                      }))
                    }
                    className="px-2 py-1 rounded-lg bg-[#12231D] border border-[#19352A] text-[11px] text-[#F4F8F5]"
                  >
                    <option value="">Focus: First Scene</option>
                    {activeProject.scenes.map((s) => (
                      <option key={s.sceneId} value={s.sceneId}>
                        Focus: {s.title}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Messages Feed */}
        <div className="flex-1 p-3 sm:p-4 overflow-y-auto space-y-3 max-h-[500px]">
          {(!activeConversation || activeConversation.messages.length === 0) && !isStreaming && (
            <div className="py-10 text-center space-y-3">
              <MessageSquare className="w-7 h-7 text-[#42D9A0] mx-auto" />
              <div className="text-xs font-bold text-[#F4F8F5]">
                Claude Desktop-Style Production Studio Agent
              </div>
              <p className="text-xs text-[#A2B5AA] max-w-md mx-auto">
                Ask the AI agent to design a new Bengali explainer scene, refactor your React/TSX animation, analyze validation errors, update subtitles, or adjust timeline settings. Changes route through reviewable Diff Proposals before touching your project.
              </p>
              <div className="flex flex-wrap justify-center gap-2 pt-1">
                {[
                  'Analyze the current project scenes and suggest visual timing improvements.',
                  'Create a new outro scene with a CTA headline layer and smooth fade transition.',
                  'Inspect source code and check for any validation or sandbox issues.'
                ].map((sample) => (
                  <button
                    key={sample}
                    type="button"
                    onClick={() => setPromptDraft(sample)}
                    className="px-3 py-1.5 rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-[11px] text-[#A2B5AA] hover:text-[#F4F8F5] text-left cursor-pointer"
                  >
                    {sample}
                  </button>
                ))}
              </div>
            </div>
          )}

          {activeConversation?.messages.map((msg) => (
            <div
              key={msg.messageId}
              className={`rounded-2xl p-3.5 text-xs space-y-2.5 ${
                msg.role === 'user'
                  ? 'bg-[#19352A]/70 border border-[#42D9A0]/30 ml-auto max-w-[92%]'
                  : 'bg-[#0B1512] border border-[#19352A] mr-auto max-w-[96%]'
              }`}
            >
              <div className="flex items-center justify-between gap-2 text-[10px] text-[#A2B5AA] font-mono">
                <span>
                  {msg.role === 'user'
                    ? 'You'
                    : `${msg.providerName || 'Agent'} · ${msg.modelId || ''}`}
                </span>
                <span>
                  {msg.usage?.totalTokens ? `${msg.usage.totalTokens} tokens · ` : ''}
                  {new Date(msg.createdAt).toLocaleTimeString()}
                </span>
              </div>

              <MessageContentRenderer
                content={msg.content}
                onCopyError={(errMsg) => onNotify('error', errMsg)}
              />

              {/* Attached Uploaded Files & Media Badges */}
              {msg.attachments && msg.attachments.length > 0 && (
                <div className="space-y-1.5 pt-1.5 border-t border-[#19352A]/80">
                  <div className="text-[10px] font-semibold text-[#42D9A0] flex items-center gap-1">
                    <Paperclip className="w-3 h-3" />
                    <span>Attached Files ({msg.attachments.length})</span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                    {msg.attachments.map((att) => (
                      <div
                        key={att.uploadId}
                        className="bg-[#0B1512] border border-[#19352A] rounded-xl px-2.5 py-2 flex items-start gap-2 text-[11px]"
                      >
                        <div className="w-6 h-6 rounded-lg bg-[#12231D] border border-[#19352A] flex items-center justify-center shrink-0 mt-0.5 text-[#42D9A0]">
                          {att.category === 'image' ? (
                            <ImageIcon className="w-3.5 h-3.5" />
                          ) : att.category === 'audio' ? (
                            <FileAudio className="w-3.5 h-3.5" />
                          ) : att.category === 'video' ? (
                            <FileVideo className="w-3.5 h-3.5" />
                          ) : att.category === 'archive' ? (
                            <FileArchive className="w-3.5 h-3.5" />
                          ) : att.category === 'code' ? (
                            <FileCode2 className="w-3.5 h-3.5" />
                          ) : (
                            <FileText className="w-3.5 h-3.5" />
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="font-medium text-[#F4F8F5] truncate" title={att.originalName}>
                            {att.originalName}
                          </div>
                          <div className="text-[10px] text-[#A2B5AA] font-mono truncate">
                            {att.category.toUpperCase()} · {formatBytesLabel(att.sizeBytes)}
                          </div>
                          {att.analysisSummary && (
                            <div className="text-[10px] text-[#42D9A0]/90 line-clamp-2 mt-0.5">
                              {att.analysisSummary}
                            </div>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Tool Execution Trace */}
              {msg.toolExecutions && msg.toolExecutions.length > 0 && (
                <div className="space-y-1.5 pt-1 border-t border-[#19352A]">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-[#A2B5AA] flex items-center gap-1">
                    <Wrench className="w-3 h-3 text-[#42D9A0]" />
                    <span>Tool Executions ({msg.toolExecutions.length})</span>
                  </div>
                  {msg.toolExecutions.map((exec) => (
                    <div
                      key={exec.executionId}
                      className="bg-[#12231D] border border-[#19352A] rounded-xl px-2.5 py-1.5 flex items-center justify-between gap-2 text-[11px]"
                    >
                      <div className="min-w-0">
                        <span className="font-mono text-[#F4F8F5]">{exec.toolName}</span>
                        <span className="text-[#A2B5AA] ml-2">{exec.summary}</span>
                      </div>
                      <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[#0B1512] text-[#42D9A0] shrink-0">
                        {exec.status}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {/* Generated Code Blocks */}
              {msg.generatedCodeBlocks && msg.generatedCodeBlocks.length > 0 && (
                <div className="space-y-2 pt-1">
                  {msg.generatedCodeBlocks.map((blk, i) => {
                    const key = `${msg.messageId}_blk_${i}`;
                    return (
                      <div
                        key={key}
                        className="rounded-xl border border-[#19352A] bg-[#0B1512] overflow-hidden"
                      >
                        <div className="px-3 py-1.5 bg-[#12231D] border-b border-[#19352A] flex items-center justify-between gap-2 text-[11px]">
                          <span className="font-mono text-[#42D9A0] flex items-center gap-1.5">
                            <Code2 className="w-3.5 h-3.5" />
                            <span>{blk.language || 'code'}</span>
                          </span>
                          <div className="flex items-center gap-1.5">
                            <CopyButton
                              text={blk.code}
                              size="xs"
                              ariaLabel={`Copy ${blk.language || 'code'} snippet`}
                              onCopyError={(errMsg) => onNotify('error', errMsg)}
                            />
                            {activeProject && (
                              <button
                                type="button"
                                onClick={() =>
                                  void handleValidateAndProposeCode(key, blk.language, blk.code)
                                }
                                className="px-2 py-0.5 rounded bg-[#16A36A] text-[#F4F8F5] font-semibold inline-flex items-center gap-1 cursor-pointer"
                              >
                                <FileCode2 className="w-3 h-3" />
                                <span>Validate &amp; Propose</span>
                              </button>
                            )}
                          </div>
                        </div>
                        <pre className="p-3 overflow-x-auto text-[11px] font-mono text-[#F4F8F5] max-h-60">
                          {blk.code}
                        </pre>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Server-Enforced Level 2 / Level 3 Pending Tool Action Approvals */}
              {msg.pendingToolApprovals && msg.pendingToolApprovals.length > 0 && (
                <div className="space-y-2 pt-1">
                  {msg.pendingToolApprovals.map((rawApproval) => {
                    const approval =
                      resolvedToolApprovals[rawApproval.approvalId] || rawApproval;
                    const isPending = approval.status === 'pending';
                    return (
                      <div
                        key={approval.approvalId}
                        className="rounded-xl border border-amber-500/40 bg-[#12231D] p-3 space-y-2"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-bold text-[#F4F8F5] flex items-center gap-1.5">
                            <Shield className="w-3.5 h-3.5 text-amber-400" />
                            <span className="font-mono">{approval.toolName}</span>
                            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[#0B1512] text-amber-300 border border-amber-600/40">
                              {approval.tier === 'level3-sensitive' ? 'LEVEL 3' : 'LEVEL 2'}
                            </span>
                          </span>
                          <span
                            className={`text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-[#0B1512] ${
                              approval.status === 'approved-executed'
                                ? 'text-[#42D9A0]'
                                : approval.status === 'rejected' ||
                                    approval.status === 'execution-error'
                                  ? 'text-red-300'
                                  : 'text-amber-300'
                            }`}
                          >
                            {approval.status}
                          </span>
                        </div>

                        <div className="text-[11px] text-[#A2B5AA]">{approval.summary}</div>

                        {approval.diffPreview && (
                          <pre className="p-2.5 rounded-lg bg-[#0B1512] border border-[#19352A] text-[10px] font-mono text-[#F4F8F5] overflow-x-auto max-h-48">
                            {approval.diffPreview}
                          </pre>
                        )}

                        {approval.resultSummary && (
                          <div className="text-[11px] font-mono text-[#42D9A0] bg-[#0B1512] border border-[#19352A] rounded-lg px-2.5 py-1.5">
                            Result: {approval.resultSummary}
                          </div>
                        )}

                        {isPending && (
                          <div className="flex items-center gap-2 pt-1">
                            <button
                              type="button"
                              disabled={resolvingApprovalId === approval.approvalId}
                              onClick={() =>
                                void handleResolveToolApproval(approval, 'approve')
                              }
                              className="px-3 py-1.5 rounded-lg bg-[#16A36A] text-[#F4F8F5] font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                            >
                              {resolvingApprovalId === approval.approvalId ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <Check className="w-3.5 h-3.5" />
                              )}
                              <span>Approve &amp; Execute</span>
                            </button>
                            <button
                              type="button"
                              disabled={resolvingApprovalId === approval.approvalId}
                              onClick={() =>
                                void handleResolveToolApproval(approval, 'reject')
                              }
                              className="px-3 py-1.5 rounded-lg bg-[#0B1512] border border-[#19352A] text-[#A2B5AA] hover:text-[#F4F8F5] inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                            >
                              <X className="w-3.5 h-3.5" />
                              <span>Reject</span>
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Proposed Revision Diff Cards */}
              {msg.proposedRevisions && msg.proposedRevisions.length > 0 && (
                <div className="space-y-2 pt-1">
                  {msg.proposedRevisions.map((item) => {
                    const rev = resolvedProposals[item.revision.revisionId] || item.revision;
                    const isDestructive =
                      item.requiresDestructiveConfirmation ||
                      rev.mode === 'scene-delete' ||
                      rev.mode === 'layer-delete';
                    return (
                      <div
                        key={rev.revisionId}
                        className="rounded-xl border border-[#42D9A0]/40 bg-[#12231D] p-3 space-y-2"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-bold text-[#F4F8F5] flex items-center gap-1.5">
                            <GitCompare className="w-3.5 h-3.5 text-[#42D9A0]" />
                            <span>{rev.sourceLabel}</span>
                          </span>
                          <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-[#0B1512] text-[#42D9A0]">
                            {rev.status}
                          </span>
                        </div>

                        {rev.diffEntries.map((diff, idx) => (
                          <div
                            key={idx}
                            className="bg-[#0B1512] border border-[#19352A] rounded-lg p-2 text-[11px] space-y-1"
                          >
                            <div className="font-semibold text-[#F4F8F5]">
                              {diff.action.toUpperCase()} · {diff.label}
                            </div>
                            <div className="text-[#A2B5AA]">Before: {diff.beforeSummary}</div>
                            <div className="text-[#42D9A0]">After: {diff.afterSummary}</div>
                          </div>
                        ))}

                        {isDestructive && rev.status === 'pending' && (
                          <label className="flex items-center gap-2 text-[11px] text-amber-300 bg-amber-950/30 border border-amber-700/40 rounded-lg p-2 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={Boolean(destructiveChecks[rev.revisionId])}
                              onChange={(e) =>
                                setDestructiveChecks((prev) => ({
                                  ...prev,
                                  [rev.revisionId]: e.target.checked
                                }))
                              }
                              className="accent-amber-500"
                            />
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                            <span>I confirm this destructive removal action.</span>
                          </label>
                        )}

                        {rev.status === 'pending' && (
                          <div className="flex items-center gap-2 pt-1">
                            <button
                              type="button"
                              disabled={resolvingRevId === rev.revisionId}
                              onClick={() =>
                                void handleResolveProposal(
                                  item.projectId,
                                  rev,
                                  'accept',
                                  isDestructive
                                )
                              }
                              className="px-3 py-1.5 rounded-lg bg-[#16A36A] text-[#F4F8F5] font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                            >
                              <Check className="w-3.5 h-3.5" />
                              <span>Accept &amp; Save Backup</span>
                            </button>
                            <button
                              type="button"
                              disabled={resolvingRevId === rev.revisionId}
                              onClick={() =>
                                void handleResolveProposal(item.projectId, rev, 'reject')
                              }
                              className="px-3 py-1.5 rounded-lg bg-[#0B1512] border border-[#19352A] text-[#A2B5AA] hover:text-[#F4F8F5] inline-flex items-center gap-1 cursor-pointer"
                            >
                              <X className="w-3.5 h-3.5" />
                              <span>Reject</span>
                            </button>
                          </div>
                        )}

                        {rev.status === 'accepted' &&
                          rev.preApplyVersionNumber &&
                          activeProject && (
                            <div className="flex items-center justify-between text-[11px] pt-1">
                              <span className="text-[#42D9A0]">
                                Applied cleanly (backup snapshot v{rev.preApplyVersionNumber}).
                              </span>
                              {(() => {
                                const backupVer = activeProject.versions.find(
                                  (v) => v.versionNumber === rev.preApplyVersionNumber
                                );
                                if (!backupVer) return null;
                                return (
                                  <button
                                    type="button"
                                    onClick={() => void onRestoreVersion(backupVer.versionId)}
                                    className="px-2.5 py-1 rounded-lg bg-[#0B1512] border border-[#19352A] text-[#F4F8F5] inline-flex items-center gap-1 cursor-pointer"
                                  >
                                    <RotateCcw className="w-3 h-3 text-[#42D9A0]" />
                                    <span>Undo to v{rev.preApplyVersionNumber}</span>
                                  </button>
                                );
                              })()}
                            </div>
                          )}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Bottom-Right One-Tap Full Message Copy Action (AI & User) */}
              <div className="pt-2.5 mt-2 border-t border-[#19352A]/60 flex items-center justify-end gap-2">
                <CopyButton
                  text={msg.content}
                  size="sm"
                  ariaLabel={
                    msg.role === 'user' ? 'Copy user message' : 'Copy AI message'
                  }
                  onCopyError={(errMsg) => onNotify('error', errMsg)}
                />
              </div>
            </div>
          ))}

          {/* Live Streaming Assistant Preview */}
          {isStreaming && (
            <div className="rounded-2xl p-3.5 text-xs space-y-2.5 bg-[#0B1512] border border-[#42D9A0]/50 mr-auto max-w-[96%]">
              <div className="flex items-center gap-2 text-[11px] text-[#42D9A0] font-mono">
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>
                  Streaming from {activeProvider?.name} ({selectedModelId})...
                </span>
              </div>
              {streamText && (
                <MessageContentRenderer
                  content={streamText}
                  onCopyError={(errMsg) => onNotify('error', errMsg)}
                />
              )}
              {streamTools.map((exec) => (
                <div
                  key={exec.executionId}
                  className="bg-[#12231D] border border-[#19352A] rounded-lg px-2.5 py-1 text-[11px] text-[#A2B5AA]"
                >
                  <Layers className="w-3 h-3 inline mr-1.5 text-[#42D9A0]" />
                  <span className="font-mono text-[#F4F8F5]">{exec.toolName}</span>: {exec.summary}
                </div>
              ))}
              {streamProposals.map((item) => (
                <div
                  key={item.revision.revisionId}
                  className="text-[11px] text-[#42D9A0] font-mono"
                >
                  Prepared proposal: {item.revision.summary}
                </div>
              ))}
            </div>
          )}

          <div ref={messagesEndRef} />
        </div>

        {/* Bottom Prompt Composer with Universal File & Media Attachment Support */}
        <form
          onSubmit={handleSendMessage}
          onDragOver={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!isDragOver) setIsDragOver(true);
          }}
          onDragLeave={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setIsDragOver(false);
          }}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setIsDragOver(false);
            if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
              handleFilesSelected(e.dataTransfer.files);
            }
          }}
          className={`p-3 border-t transition-colors space-y-2.5 ${
            isDragOver
              ? 'border-[#42D9A0] bg-[#19352A]/50'
              : 'border-[#19352A] bg-[#0B1512]/70'
          }`}
        >
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept={ACCEPT_ATTR}
            onChange={(e) => {
              handleFilesSelected(e.target.files);
              e.target.value = '';
            }}
            className="hidden"
          />

          {/* Attached Files Staging Tray */}
          {attachments.length > 0 && (
            <div className="space-y-1.5 max-h-44 overflow-y-auto pr-1">
              <div className="flex items-center justify-between text-[11px] text-[#A2B5AA]">
                <span>
                  Staged Attachments ({readyUploads.length}/{attachments.length} ready)
                </span>
                <span className="text-[10px] font-mono">
                  PNG/JPG/WEBP · PDF/DOCX/MD/TXT · TS/TSX/JS/PY/JSON · ZIP · Audio · MP4/WEBM/MOV
                </span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {attachments.map((item) => (
                  <div
                    key={item.localId}
                    className={`rounded-xl border p-2 flex items-center justify-between gap-2 text-xs ${
                      item.status === 'error'
                        ? 'bg-red-950/30 border-red-700/60'
                        : item.status === 'ready'
                          ? 'bg-[#12231D] border-[#16A36A]/50'
                          : 'bg-[#12231D] border-[#19352A]'
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0 flex-1">
                      {item.localPreviewUrl ? (
                        <img
                          src={item.localPreviewUrl}
                          alt={item.file.name}
                          referrerPolicy="no-referrer"
                          className="w-9 h-9 rounded-lg object-cover border border-[#19352A] shrink-0"
                        />
                      ) : (
                        <div className="w-9 h-9 rounded-lg bg-[#0B1512] border border-[#19352A] flex items-center justify-center shrink-0 text-[#42D9A0]">
                          {/\.(mp3|wav|m4a|aac|ogg|flac)$/i.test(item.file.name) ? (
                            <FileAudio className="w-4 h-4" />
                          ) : /\.(mp4|webm|mov)$/i.test(item.file.name) ? (
                            <FileVideo className="w-4 h-4" />
                          ) : /\.zip$/i.test(item.file.name) ? (
                            <FileArchive className="w-4 h-4" />
                          ) : /\.(ts|tsx|js|jsx|json|css|html|py)$/i.test(item.file.name) ? (
                            <FileCode2 className="w-4 h-4" />
                          ) : (
                            <FileText className="w-4 h-4" />
                          )}
                        </div>
                      )}

                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="font-medium text-[#F4F8F5] truncate" title={item.file.name}>
                          {item.file.name}
                        </div>
                        <div className="text-[10px] text-[#A2B5AA] font-mono flex items-center gap-1.5">
                          <span>{formatBytesLabel(item.file.size)}</span>
                          {item.status === 'uploading' && (
                            <span className="text-[#42D9A0]">Uploading {item.progressPct}%</span>
                          )}
                          {item.status === 'ready' && (
                            <span className="text-[#42D9A0]">Ready</span>
                          )}
                        </div>
                        {item.status === 'uploading' && (
                          <div className="w-full h-1 rounded-full bg-[#0B1512] overflow-hidden">
                            <div
                              className="h-full bg-[#42D9A0] transition-all duration-150"
                              style={{ width: `${item.progressPct}%` }}
                            />
                          </div>
                        )}
                        {item.status === 'error' && item.errorText && (
                          <div className="text-[10px] text-red-300 truncate" title={item.errorText}>
                            {item.errorText}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      {item.status === 'error' && (
                        <button
                          type="button"
                          onClick={() => handleRetryAttachment(item.localId)}
                          title="Retry upload"
                          className="p-1.5 rounded-lg bg-[#0B1512] hover:bg-[#19352A] text-amber-300 cursor-pointer"
                        >
                          <RefreshCw className="w-3.5 h-3.5" />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleRemoveAttachment(item.localId)}
                        title="Remove attachment"
                        className="p-1.5 rounded-lg bg-[#0B1512] hover:bg-[#19352A] text-[#A2B5AA] hover:text-red-300 cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="flex items-end gap-2">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={isStreaming}
              title="Upload Screenshot, PDF/Doc, Code, ZIP, Audio, or Short Video"
              aria-label="Attach files or media"
              className="min-h-[40px] px-3 py-2 rounded-xl bg-[#12231D] hover:bg-[#19352A] border border-[#19352A] hover:border-[#42D9A0]/60 text-xs font-medium text-[#A2B5AA] hover:text-[#F4F8F5] inline-flex items-center gap-1.5 cursor-pointer shrink-0 disabled:opacity-40 touch-manipulation"
            >
              <Paperclip className="w-4 h-4 text-[#42D9A0] shrink-0" />
              <span className="hidden sm:inline">Attach</span>
            </button>

            <textarea
              rows={2}
              value={promptDraft}
              onChange={(e) => setPromptDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleSendMessage();
                }
              }}
              placeholder={
                isDragOver
                  ? 'Drop files here to attach to this Agent conversation...'
                  : activeProject
                    ? `Ask ${activeProvider?.name || 'AI Agent'} or attach files/media for "${activeProject.name}"...`
                    : 'Attach files (Screenshot, Code, ZIP, Audio, Video, PDF) or type instructions...'
              }
              className="flex-1 px-3 py-2 rounded-xl bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5] resize-none focus:outline-none focus:border-[#42D9A0]"
            />
            {isStreaming ? (
              <button
                type="button"
                onClick={() => void handleStopStreaming()}
                className="min-h-[40px] px-3.5 py-2.5 rounded-xl bg-red-600/80 hover:bg-red-600 text-xs font-semibold text-white inline-flex items-center gap-1.5 cursor-pointer shrink-0"
              >
                <Square className="w-3.5 h-3.5 fill-current" />
                <span>Stop</span>
              </button>
            ) : (
              <button
                type="submit"
                disabled={
                  (!promptDraft.trim() && readyUploads.length === 0) ||
                  anyUploading ||
                  enabledProviders.length === 0
                }
                className="min-h-[40px] px-4 py-2.5 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 text-xs font-semibold text-[#F4F8F5] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-40 shrink-0"
              >
                <Send className="w-3.5 h-3.5" />
                <span>{anyUploading ? 'Uploading...' : 'Run Agent'}</span>
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
};
