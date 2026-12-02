import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Archive,
  ArrowUpRight,
  Bot,
  Check,
  Clapperboard,
  Code2,
  Copy,
  Download,
  FileCode2,
  FileJson,
  Film,
  FolderKanban,
  History,
  Image as ImageIcon,
  Layers,
  LayoutDashboard,
  Loader2,
  Monitor,
  Paintbrush,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Settings,
  Smartphone,
  Terminal,
  Trash2,
  Upload,
  X
} from 'lucide-react';
import { auth, IS_FIREBASE_CONFIGURED } from '../firebase';
import type {
  ProductionAspectRatio,
  ProductionAssetRef,
  ProductionEntryMode,
  ProductionModuleSection,
  ProductionProject,
  ProductionProjectSummary,
  ProductionProjectTemplate,
  ProductionRenderConfig,
  ProductionRenderTarget,
  ProductionScene,
  ProductionStudioUserSettings,
  ProductionSubtitleConfig,
  ProductionTimeline,
  ProductionVersionComparisonReport
} from '../types/productionStudio';
import {
  ensureSessionInitialized,
  fetchApiJson,
  getCachedSessionTokenHeader,
  resolveApiUrl
} from '../utils/apiClient';
import { ProductionAiBridge } from './ProductionAiBridge';
import { DeveloperModeWorkspace } from './devMode/DeveloperModeWorkspace';
import { ProductionAssetManager } from './ProductionAssetManager';
import { ProductionCodeEditor } from './ProductionCodeEditor';
import { ProductionLiveWorkspace, abbreviateProjectId } from './ProductionLiveWorkspace';
import { ProductionPreviewPlayer } from './ProductionPreviewPlayer';
import { ProductionVisualEditor } from './ProductionVisualEditor';
import { RenderCenterPanel } from './phase6/RenderCenterPanel';
import { UsageReliabilityPanel } from './phase6/UsageReliabilityPanel';
import { createLayerFromAssetRef } from '../utils/productionCanvasEngine';

const MODULE_NAV_ITEMS: Array<{
  id: ProductionModuleSection;
  label: string;
  phase: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'dashboard', label: 'Dashboard', phase: 'Phase 1', icon: LayoutDashboard },
  { id: 'my-projects', label: 'My Projects', phase: 'Phase 1', icon: FolderKanban },
  { id: 'live-production', label: 'Live AI Production', phase: '12-Stage', icon: Activity },
  { id: 'video-studio', label: 'Video Studio', phase: 'Phase 1-2', icon: Clapperboard },
  { id: 'code-editor', label: 'Code Editor', phase: 'Phase 1-5', icon: Code2 },
  { id: 'visual-editor', label: 'Visual Editor', phase: 'Phase 3', icon: Paintbrush },
  { id: 'asset-manager', label: 'Asset Manager', phase: 'Phase 4', icon: ImageIcon },
  { id: 'render-center', label: 'Render Center', phase: 'Phase 6-8', icon: Film },
  { id: 'ai-bridge', label: 'AI Bridge', phase: 'Phase 5', icon: Bot },
  { id: 'developer-mode', label: 'Developer Mode', phase: 'Phase 5', icon: Terminal },
  { id: 'render-history', label: 'Render History', phase: 'Phase 1-6', icon: History },
  { id: 'studio-settings', label: 'Studio Settings', phase: 'Phase 1', icon: Settings }
];

const DEFAULT_STUDIO_SETTINGS: ProductionStudioUserSettings = {
  defaultAspectRatio: '16:9',
  defaultFps: 30,
  defaultRenderTarget: 'browser',
  autosaveEnabled: true,
  autosaveIntervalSeconds: 20,
  preferredLanguage: 'bn'
};

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0.0s';
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

function formatDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

const PROJECT_MIRROR_INDEX_KEY = 'voicelab_studio_project_mirror_index_v1';
const PROJECT_MIRROR_PREFIX = 'voicelab_studio_project_mirror_v1_';
const MAX_LOCAL_MIRROR_PROJECTS = 6;

function buildCompactClientProjectMirror(proj: ProductionProject): ProductionProject {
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
}

function saveProjectMirrorToLocalStorage(proj: ProductionProject): void {
  try {
    if (!proj?.projectId) return;
    const compact = buildCompactClientProjectMirror(proj);
    const serialized = JSON.stringify(compact);
    if (serialized.length > 450_000) return;
    window.localStorage?.setItem(`${PROJECT_MIRROR_PREFIX}${proj.projectId}`, serialized);
    const rawIdx = window.localStorage?.getItem(PROJECT_MIRROR_INDEX_KEY);
    const parsed = rawIdx ? (JSON.parse(rawIdx) as string[]) : [];
    const nextIds = [
      proj.projectId,
      ...(Array.isArray(parsed) ? parsed.filter((id) => id && id !== proj.projectId) : [])
    ];
    const dropped = nextIds.splice(MAX_LOCAL_MIRROR_PROJECTS);
    for (const oldId of dropped) {
      window.localStorage?.removeItem(`${PROJECT_MIRROR_PREFIX}${oldId}`);
    }
    window.localStorage?.setItem(PROJECT_MIRROR_INDEX_KEY, JSON.stringify(nextIds));
  } catch {
    // Ignore localStorage quota or private-mode errors
  }
}

function readProjectMirrorFromLocalStorage(projectId: string): ProductionProject | null {
  try {
    const raw = window.localStorage?.getItem(`${PROJECT_MIRROR_PREFIX}${projectId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ProductionProject;
    return parsed && parsed.projectId === projectId ? parsed : null;
  } catch {
    return null;
  }
}

function listProjectMirrorsFromLocalStorage(): ProductionProject[] {
  try {
    const rawIdx = window.localStorage?.getItem(PROJECT_MIRROR_INDEX_KEY);
    const ids = rawIdx ? (JSON.parse(rawIdx) as string[]) : [];
    if (!Array.isArray(ids)) return [];
    const out: ProductionProject[] = [];
    for (const id of ids) {
      const m = readProjectMirrorFromLocalStorage(id);
      if (m) out.push(m);
    }
    return out;
  } catch {
    return [];
  }
}

function removeProjectMirrorFromLocalStorage(projectId: string): void {
  try {
    window.localStorage?.removeItem(`${PROJECT_MIRROR_PREFIX}${projectId}`);
    const rawIdx = window.localStorage?.getItem(PROJECT_MIRROR_INDEX_KEY);
    const ids = rawIdx ? (JSON.parse(rawIdx) as string[]) : [];
    if (Array.isArray(ids)) {
      window.localStorage?.setItem(
        PROJECT_MIRROR_INDEX_KEY,
        JSON.stringify(ids.filter((id) => id !== projectId))
      );
    }
  } catch {
    // Ignore
  }
}

function isProjectNotFoundError(err: any): boolean {
  const msg = String(err?.message || '').toLowerCase();
  const code = String(err?.code || '').toUpperCase();
  return code === 'PROJECT_NOT_FOUND' || msg.includes('production project not found');
}

async function downloadAuthenticatedFile(url: string, fallbackFilename: string): Promise<void> {
  await ensureSessionInitialized(false);
  const headers = new Headers({
    'X-Requested-With': 'VoiceLab-Web-Client'
  });
  const tok = getCachedSessionTokenHeader();
  if (tok) {
    headers.set('X-VoiceLab-Session', tok);
  }
  if (IS_FIREBASE_CONFIGURED && auth?.currentUser) {
    try {
      const idToken = await auth.currentUser.getIdToken();
      if (idToken) headers.set('Authorization', `Bearer ${idToken}`);
    } catch {
      // Proceed with session token
    }
  }

  const resp = await fetch(resolveApiUrl(url), {
    method: 'GET',
    headers,
    credentials: 'include',
    cache: 'no-store'
  });
  if (!resp.ok) {
    const errJson = await resp.json().catch(() => null);
    throw new Error(errJson?.error || `Export failed (HTTP ${resp.status}).`);
  }
  const blob = await resp.blob();
  const disp = resp.headers.get('content-disposition') || '';
  const match = disp.match(/filename="([^"]+)"/i);
  const filename = match?.[1] || fallbackFilename;

  const blobUrl = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = filename;
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(blobUrl), 30_000);
  }
}

export const ProductionStudioWorkspace: React.FC = () => {
  const [activeSection, setActiveSection] = useState<ProductionModuleSection>('dashboard');
  const [templates, setTemplates] = useState<ProductionProjectTemplate[]>([]);
  const [projects, setProjects] = useState<ProductionProjectSummary[]>([]);
  const [activeProject, setActiveProject] = useState<ProductionProject | null>(null);
  const [studioSettings, setStudioSettings] =
    useState<ProductionStudioUserSettings>(DEFAULT_STUDIO_SETTINGS);

  const [loadingList, setLoadingList] = useState(true);
  const [loadingProject, setLoadingProject] = useState(false);
  const [savingProject, setSavingProject] = useState(false);
  const [statusNotice, setStatusNotice] = useState<{ type: 'ok' | 'error'; text: string } | null>(
    null
  );

  // Filters & Inline Actions
  const [searchQuery, setSearchQuery] = useState('');
  const [renamingProjectId, setRenamingProjectId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [copiedProjectId, setCopiedProjectId] = useState<string | null>(null);
  const [comparisonReport, setComparisonReport] =
    useState<ProductionVersionComparisonReport | null>(null);
  const [loadingComparisonId, setLoadingComparisonId] = useState<string | null>(null);

  // Create Project Form
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [newTemplateId, setNewTemplateId] =
    useState<ProductionProjectTemplate['templateId']>('bengali-explainer');
  const [newAspectRatio, setNewAspectRatio] = useState<ProductionAspectRatio>('16:9');
  const [newEntryMode, setNewEntryMode] = useState<ProductionEntryMode>('react');
  const [creatingProject, setCreatingProject] = useState(false);

  // JSON / ZIP Import States
  const [showJsonImport, setShowJsonImport] = useState(false);
  const [jsonImportText, setJsonImportText] = useState('');
  const [jsonImportName, setJsonImportName] = useState('');
  const [importingJson, setImportingJson] = useState(false);
  const [importingZip, setImportingZip] = useState(false);
  const zipInputRef = useRef<HTMLInputElement | null>(null);
  const jsonFileInputRef = useRef<HTMLInputElement | null>(null);

  // Code Editor Draft States (bound to activeProject)
  const [codeTab, setCodeTab] = useState<'react' | 'html' | 'css' | 'js' | 'svg' | 'scenes'>('react');
  const [draftName, setDraftName] = useState('');
  const [draftDescription, setDraftDescription] = useState('');
  const [draftEntryMode, setDraftEntryMode] = useState<ProductionEntryMode>('react');
  const [draftReactCode, setDraftReactCode] = useState('');
  const [draftHtmlCode, setDraftHtmlCode] = useState('');
  const [draftCssCode, setDraftCssCode] = useState('');
  const [draftJsCode, setDraftJsCode] = useState('');
  const [draftSvgCode, setDraftSvgCode] = useState('');
  const [draftScenesJson, setDraftScenesJson] = useState('');
  const [scenesJsonError, setScenesJsonError] = useState<string | null>(null);
  const [snapshotMessage, setSnapshotMessage] = useState('');
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const [pendingDraftBackup, setPendingDraftBackup] = useState<{
    savedAt: string;
    name?: string;
    description?: string;
    entryMode?: ProductionEntryMode;
    reactCode?: string;
    htmlCode?: string;
    cssCode?: string;
    jsCode?: string;
    svgCode?: string;
    scenesJson?: string;
  } | null>(null);

  // Authenticated client-side asset cache (blob:/data: URIs for both Visual Canvas & CSP-hardened Sandbox)
  const [assetDataMap, setAssetDataMap] = useState<Record<string, string>>({});
  const assetBlobUrlsRef = useRef<string[]>([]);

  const showToast = useCallback((type: 'ok' | 'error', text: string) => {
    setStatusNotice({ type, text });
  }, []);

  const handleCopyProjectId = useCallback(
    async (projectId: string) => {
      try {
        await navigator.clipboard.writeText(projectId);
        setCopiedProjectId(projectId);
        window.setTimeout(() => {
          setCopiedProjectId((prev) => (prev === projectId ? null : prev));
        }, 1800);
        showToast('ok', `Copied full Project ID: ${projectId}`);
      } catch {
        showToast('error', 'Failed to copy Project ID to clipboard.');
      }
    },
    [showToast]
  );

  const handleCompareVersion = useCallback(
    async (versionId: string) => {
      if (!activeProject) return;
      setLoadingComparisonId(versionId);
      try {
        const res = await fetchApiJson<{ comparison: ProductionVersionComparisonReport }>(
          `/api/production-studio/projects/${encodeURIComponent(
            activeProject.projectId
          )}/versions/${encodeURIComponent(versionId)}/compare`
        );
        setComparisonReport(res.comparison);
      } catch (err: any) {
        showToast('error', err?.message || 'Version comparison failed.');
      } finally {
        setLoadingComparisonId(null);
      }
    },
    [activeProject, showToast]
  );

  const syncDraftFromProject = useCallback((proj: ProductionProject | null) => {
    if (!proj) {
      setDraftName('');
      setDraftDescription('');
      setDraftEntryMode('react');
      setDraftReactCode('');
      setDraftHtmlCode('');
      setDraftCssCode('');
      setDraftJsCode('');
      setDraftSvgCode('');
      setDraftScenesJson('');
      setScenesJsonError(null);
      setHasUnsavedChanges(false);
      setPendingDraftBackup(null);
      return;
    }
    setDraftName(proj.name);
    setDraftDescription(proj.description);
    setDraftEntryMode(proj.sourceCode.entryMode);
    setDraftReactCode(proj.sourceCode.reactCode);
    setDraftHtmlCode(proj.sourceCode.htmlCode);
    setDraftCssCode(proj.sourceCode.cssCode);
    setDraftJsCode(proj.sourceCode.jsCode);
    setDraftSvgCode(proj.svgGraphics[0]?.svgMarkup || '');
    setDraftScenesJson(JSON.stringify(proj.scenes, null, 2));
    setScenesJsonError(null);
    setHasUnsavedChanges(false);
    try {
      const rawBackup = window.localStorage?.getItem(`voicelab_studio_draft_v1_${proj.projectId}`);
      if (rawBackup) {
        setPendingDraftBackup(JSON.parse(rawBackup));
      } else {
        setPendingDraftBackup(null);
      }
    } catch {
      setPendingDraftBackup(null);
    }
  }, []);

  const loadWorkspaceData = useCallback(async () => {
    setLoadingList(true);
    try {
      await ensureSessionInitialized(false);
      const [tplRes, projRes, setRes] = await Promise.all([
        fetchApiJson<{ templates: ProductionProjectTemplate[] }>('/api/production-studio/templates'),
        fetchApiJson<{ projects: ProductionProjectSummary[] }>('/api/production-studio/projects'),
        fetchApiJson<{ settings: ProductionStudioUserSettings }>('/api/production-studio/settings')
      ]);
      if (Array.isArray(tplRes?.templates)) setTemplates(tplRes.templates);
      let serverProjects = Array.isArray(projRes?.projects) ? projRes.projects : [];

      // Auto-rehydrate any locally mirrored projects missing from server after an ephemeral container restart
      const localMirrors = listProjectMirrorsFromLocalStorage();
      const serverIds = new Set(serverProjects.map((p) => p.projectId));
      const missingMirrors = localMirrors.filter((m) => m.projectId && !serverIds.has(m.projectId));
      if (missingMirrors.length > 0) {
        let restoredAny = false;
        for (const mirror of missingMirrors.slice(0, 4)) {
          try {
            await fetchApiJson<{ project: ProductionProject; rehydrated: boolean }>(
              '/api/production-studio/projects/rehydrate',
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ project: mirror })
              }
            );
            restoredAny = true;
          } catch {
            // Skip mirrors owned by another user or invalid snapshots
          }
        }
        if (restoredAny) {
          const refreshed = await fetchApiJson<{ projects: ProductionProjectSummary[] }>(
            '/api/production-studio/projects'
          ).catch(() => null);
          if (Array.isArray(refreshed?.projects)) {
            serverProjects = refreshed.projects;
          }
        }
      }

      setProjects(serverProjects);
      if (setRes?.settings) {
        setStudioSettings(setRes.settings);
        setNewAspectRatio(setRes.settings.defaultAspectRatio);
      }
    } catch (err: any) {
      showToast('error', err?.message || 'Unable to load AI Production Studio projects.');
    } finally {
      setLoadingList(false);
    }
  }, [showToast]);

  useEffect(() => {
    void loadWorkspaceData();
  }, [loadWorkspaceData]);

  // Keep a compact browser recovery mirror of the currently active project
  useEffect(() => {
    if (activeProject) {
      saveProjectMirrorToLocalStorage(activeProject);
    }
  }, [activeProject]);

  // Preload authenticated image/SVG/video/audio/font/subtitle assets into blob: URLs whenever active project changes
  const activeProjectAllStorageAssets = useMemo(() => {
    if (!activeProject) return [];
    return [
      ...activeProject.images,
      ...activeProject.videoAssets,
      ...activeProject.audioAssets,
      ...(activeProject.fontAssets || []),
      ...(activeProject.subtitleAssets || [])
    ].filter((a) => Boolean(a.storagePath));
  }, [activeProject]);

  const activeProjectAssetKey = useMemo(() => {
    if (!activeProject) return '';
    return `${activeProject.projectId}:${activeProjectAllStorageAssets
      .map((a) => `${a.assetId}:${a.storagePath || ''}:${a.updatedAt || ''}:${a.sizeBytes}`)
      .join(',')}`;
  }, [activeProject, activeProjectAllStorageAssets]);

  useEffect(() => {
    if (!activeProject) {
      for (const oldUrl of assetBlobUrlsRef.current) {
        if (oldUrl.startsWith('blob:')) URL.revokeObjectURL(oldUrl);
      }
      assetBlobUrlsRef.current = [];
      setAssetDataMap({});
      return;
    }

    let cancelled = false;
    const loadAssets = async () => {
      if (activeProjectAllStorageAssets.length === 0) return;
      await ensureSessionInitialized(false);
      const headers = new Headers({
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

      const nextEntries: Record<string, string> = {};
      const newBlobUrls: string[] = [];
      await Promise.all(
        activeProjectAllStorageAssets.map(async (asset) => {
          try {
            const resp = await fetch(
              resolveApiUrl(
                `/api/production-studio/projects/${encodeURIComponent(
                  activeProject.projectId
                )}/assets/${encodeURIComponent(asset.assetId)}`
              ),
              {
                method: 'GET',
                headers,
                credentials: 'include',
                cache: 'no-store'
              }
            );
            if (!resp.ok) return;
            const blob = await resp.blob();
            const blobUrl = URL.createObjectURL(blob);
            newBlobUrls.push(blobUrl);
            nextEntries[asset.assetId] = blobUrl;
          } catch {
            // Ignore failed single asset fetch
          }
        })
      );

      if (cancelled) {
        for (const u of newBlobUrls) URL.revokeObjectURL(u);
        return;
      }

      setAssetDataMap((prev) => {
        const merged = { ...prev, ...nextEntries };
        assetBlobUrlsRef.current.push(...newBlobUrls);
        return merged;
      });
    };

    void loadAssets();
    return () => {
      cancelled = true;
    };
  }, [activeProjectAssetKey]);

  useEffect(() => {
    return () => {
      for (const oldUrl of assetBlobUrlsRef.current) {
        if (oldUrl.startsWith('blob:')) URL.revokeObjectURL(oldUrl);
      }
      assetBlobUrlsRef.current = [];
    };
  }, []);

  const handleOpenProject = useCallback(
    async (projectId: string, targetTab: ProductionModuleSection = 'video-studio') => {
      setLoadingProject(true);
      try {
        const res = await fetchApiJson<{ project: ProductionProject }>(
          `/api/production-studio/projects/${encodeURIComponent(projectId)}`
        );
        setActiveProject(res.project);
        syncDraftFromProject(res.project);
        setActiveSection(targetTab);
      } catch (err: any) {
        if (isProjectNotFoundError(err)) {
          const mirror =
            (activeProject?.projectId === projectId ? activeProject : null) ||
            readProjectMirrorFromLocalStorage(projectId);
          if (mirror) {
            try {
              const recovered = await fetchApiJson<{ project: ProductionProject }>(
                '/api/production-studio/projects/rehydrate',
                {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ project: buildCompactClientProjectMirror(mirror) })
                }
              );
              setActiveProject(recovered.project);
              syncDraftFromProject(recovered.project);
              setActiveSection(targetTab);
              void loadWorkspaceData();
              return;
            } catch {
              // Fall through to error toast
            }
          }
        }
        showToast('error', err?.message || 'Failed to open project.');
      } finally {
        setLoadingProject(false);
      }
    },
    [activeProject, loadWorkspaceData, showToast, syncDraftFromProject]
  );

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = newName.trim();
    if (!cleanName) {
      showToast('error', 'প্রজেক্টের নাম দিন (Project name is required).');
      return;
    }
    setCreatingProject(true);
    try {
      const res = await fetchApiJson<{ project: ProductionProject }>(
        '/api/production-studio/projects',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: cleanName,
            description: newDescription.trim(),
            templateId: newTemplateId,
            aspectRatio: newAspectRatio,
            entryMode: newEntryMode
          })
        }
      );
      setNewName('');
      setNewDescription('');
      setShowCreateForm(false);
      setActiveProject(res.project);
      syncDraftFromProject(res.project);
      await loadWorkspaceData();
      setActiveSection('video-studio');
      showToast('ok', `Project "${res.project.name}" created (v1).`);
    } catch (err: any) {
      showToast('error', err?.message || 'Failed to create project.');
    } finally {
      setCreatingProject(false);
    }
  };

  const handleQuickCreateFromTemplate = async (tpl: ProductionProjectTemplate) => {
    setCreatingProject(true);
    try {
      const res = await fetchApiJson<{ project: ProductionProject }>(
        '/api/production-studio/projects',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: `${tpl.name}`,
            description: tpl.description,
            templateId: tpl.templateId,
            aspectRatio: tpl.aspectRatio,
            entryMode: tpl.entryMode
          })
        }
      );
      setActiveProject(res.project);
      syncDraftFromProject(res.project);
      await loadWorkspaceData();
      setActiveSection('video-studio');
      showToast('ok', `Created "${res.project.name}" from template.`);
    } catch (err: any) {
      showToast('error', err?.message || 'Failed to create project from template.');
    } finally {
      setCreatingProject(false);
    }
  };

  const latestDraftRef = useRef({
    activeProject,
    draftName,
    draftDescription,
    draftEntryMode,
    draftReactCode,
    draftHtmlCode,
    draftCssCode,
    draftJsCode,
    draftSvgCode,
    draftScenesJson,
    snapshotMessage
  });
  latestDraftRef.current = {
    activeProject,
    draftName,
    draftDescription,
    draftEntryMode,
    draftReactCode,
    draftHtmlCode,
    draftCssCode,
    draftJsCode,
    draftSvgCode,
    draftScenesJson,
    snapshotMessage
  };

  const handleSaveProject = useCallback(
    async (createSnapshot: boolean) => {
      const snap = latestDraftRef.current;
      const proj = snap.activeProject;
      if (!proj) return;

      let parsedScenes = proj.scenes;
      if (snap.draftScenesJson.trim()) {
        try {
          const candidate = JSON.parse(snap.draftScenesJson);
          if (!Array.isArray(candidate)) {
            showToast('error', 'scenes.json must be a JSON array of scenes.');
            return;
          }
          parsedScenes = candidate as ProductionScene[];
          setScenesJsonError(null);
        } catch (err: any) {
          const msg = err?.message ? String(err.message) : 'Invalid scenes.json syntax.';
          setScenesJsonError(msg);
          showToast('error', `Invalid scenes.json: ${msg}`);
          return;
        }
      }

      setSavingProject(true);
      try {
        const updatedSvgs = [...proj.svgGraphics];
        if (snap.draftSvgCode.trim()) {
          if (updatedSvgs.length > 0) {
            updatedSvgs[0] = {
              ...updatedSvgs[0],
              svgMarkup: snap.draftSvgCode,
              updatedAt: new Date().toISOString()
            };
          } else {
            updatedSvgs.push({
              id: 'svg_1',
              name: 'Primary SVG',
              svgMarkup: snap.draftSvgCode,
              updatedAt: new Date().toISOString()
            });
          }
        }

        const computedTotalDurationMs = parsedScenes.reduce(
          (acc, sc) => acc + Math.max(250, Number(sc.durationMs) || 3000),
          0
        );

        const saveBody = JSON.stringify({
          name: snap.draftName.trim() || proj.name,
          description: snap.draftDescription.trim(),
          sourceCode: {
            entryMode: snap.draftEntryMode,
            reactCode: snap.draftReactCode,
            htmlCode: snap.draftHtmlCode,
            cssCode: snap.draftCssCode,
            jsCode: snap.draftJsCode
          },
          svgGraphics: updatedSvgs,
          scenes: parsedScenes,
          timeline: {
            ...proj.timeline,
            fps: proj.renderConfig.fps,
            width: proj.renderConfig.width,
            height: proj.renderConfig.height,
            totalDurationMs:
              computedTotalDurationMs > 0
                ? computedTotalDurationMs
                : proj.timeline.totalDurationMs
          },
          subtitles: proj.subtitles,
          renderConfig: proj.renderConfig,
          createVersionSnapshot: createSnapshot,
          versionMessage: snap.snapshotMessage.trim() || undefined
        });

        let res: { project: ProductionProject };
        try {
          res = await fetchApiJson<{ project: ProductionProject }>(
            `/api/production-studio/projects/${encodeURIComponent(proj.projectId)}`,
            {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: saveBody
            }
          );
        } catch (saveErr: any) {
          if (!isProjectNotFoundError(saveErr)) throw saveErr;
          // Server restarted on ephemeral storage — rehydrate project with exact permanent Project ID and retry save seamlessly
          await fetchApiJson<{ project: ProductionProject }>(
            '/api/production-studio/projects/rehydrate',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ project: buildCompactClientProjectMirror(proj) })
            }
          );
          res = await fetchApiJson<{ project: ProductionProject }>(
            `/api/production-studio/projects/${encodeURIComponent(proj.projectId)}`,
            {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: saveBody
            }
          );
        }
        setActiveProject(res.project);
        syncDraftFromProject(res.project);
        if (createSnapshot) setSnapshotMessage('');
        try {
          window.localStorage?.removeItem(`voicelab_studio_draft_v1_${proj.projectId}`);
        } catch {
          // ignore
        }
        await loadWorkspaceData();
        showToast(
          'ok',
          createSnapshot
            ? `Saved Snapshot v${res.project.currentVersionNumber}.`
            : 'Project changes saved.'
        );
      } catch (err: any) {
        try {
          window.localStorage?.setItem(
            `voicelab_studio_draft_v1_${proj.projectId}`,
            JSON.stringify({
              savedAt: new Date().toISOString(),
              name: snap.draftName,
              description: snap.draftDescription,
              entryMode: snap.draftEntryMode,
              reactCode: snap.draftReactCode,
              htmlCode: snap.draftHtmlCode,
              cssCode: snap.draftCssCode,
              jsCode: snap.draftJsCode,
              svgCode: snap.draftSvgCode,
              scenesJson: snap.draftScenesJson
            })
          );
        } catch {
          // ignore quota error
        }
        showToast(
          'error',
          (err?.message || 'Failed to save project.') + ' Unsaved edits preserved in local recovery backup.'
        );
      } finally {
        setSavingProject(false);
      }
    },
    [loadWorkspaceData, showToast, syncDraftFromProject]
  );

  const handleRenameProject = async (projectId: string) => {
    const clean = renameDraft.trim();
    if (!clean) return;
    try {
      const res = await fetchApiJson<{ project: ProductionProject }>(
        `/api/production-studio/projects/${encodeURIComponent(projectId)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: clean })
        }
      );
      if (activeProject?.projectId === projectId) {
        setActiveProject(res.project);
        setDraftName(res.project.name);
      }
      setRenamingProjectId(null);
      setRenameDraft('');
      await loadWorkspaceData();
      showToast('ok', `Renamed project to "${clean}".`);
    } catch (err: any) {
      showToast('error', err?.message || 'Rename failed.');
    }
  };

  const handleDuplicateProject = async (projectId: string) => {
    try {
      const res = await fetchApiJson<{ project: ProductionProject }>(
        `/api/production-studio/projects/${encodeURIComponent(projectId)}/duplicate`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({})
        }
      );
      await loadWorkspaceData();
      showToast('ok', `Duplicated as "${res.project.name}".`);
    } catch (err: any) {
      showToast('error', err?.message || 'Duplicate failed.');
    }
  };

  const handleDeleteProject = async (projectId: string) => {
    try {
      await fetchApiJson(`/api/production-studio/projects/${encodeURIComponent(projectId)}`, {
        method: 'DELETE'
      });
      removeProjectMirrorFromLocalStorage(projectId);
      if (activeProject?.projectId === projectId) {
        setActiveProject(null);
        syncDraftFromProject(null);
      }
      setConfirmDeleteId(null);
      await loadWorkspaceData();
      showToast('ok', 'Project deleted permanently.');
    } catch (err: any) {
      showToast('error', err?.message || 'Delete failed.');
    }
  };

  const handleRestoreVersion = async (versionId: string) => {
    if (!activeProject) return;
    setSavingProject(true);
    try {
      const res = await fetchApiJson<{ project: ProductionProject }>(
        `/api/production-studio/projects/${encodeURIComponent(
          activeProject.projectId
        )}/versions/${encodeURIComponent(versionId)}/restore`,
        { method: 'POST' }
      );
      setActiveProject(res.project);
      syncDraftFromProject(res.project);
      await loadWorkspaceData();
      showToast('ok', `Restored version (now v${res.project.currentVersionNumber}).`);
    } catch (err: any) {
      showToast('error', err?.message || 'Version restore failed.');
    } finally {
      setSavingProject(false);
    }
  };

  const handleExportJson = async (projectId: string, name: string) => {
    try {
      await downloadAuthenticatedFile(
        `/api/production-studio/projects/${encodeURIComponent(projectId)}/export/json?download=1`,
        `${name.replace(/[^a-zA-Z0-9._-]+/g, '_')}.manifest.json`
      );
      showToast('ok', 'JSON Manifest exported.');
    } catch (err: any) {
      showToast('error', err?.message || 'JSON export failed.');
    }
  };

  const handleExportZip = async (projectId: string, name: string) => {
    try {
      await downloadAuthenticatedFile(
        `/api/production-studio/projects/${encodeURIComponent(projectId)}/export/zip`,
        `${name.replace(/[^a-zA-Z0-9._-]+/g, '_')}.voicelab-studio.zip`
      );
      showToast('ok', 'ZIP Project Archive exported.');
    } catch (err: any) {
      showToast('error', err?.message || 'ZIP export failed.');
    }
  };

  const handleImportJsonSubmit = async (via: 'json-import' | 'ai-bridge' = 'json-import') => {
    const raw = jsonImportText.trim();
    if (!raw) {
      showToast('error', 'Please paste or select a valid JSON manifest.');
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      showToast('error', 'Invalid JSON syntax. Please check your manifest.');
      return;
    }

    setImportingJson(true);
    try {
      const res = await fetchApiJson<{ project: ProductionProject }>(
        '/api/production-studio/projects/import/json',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            manifest: parsed,
            overrideName: jsonImportName.trim() || undefined,
            importedVia: via
          })
        }
      );
      setJsonImportText('');
      setJsonImportName('');
      setShowJsonImport(false);
      setActiveProject(res.project);
      syncDraftFromProject(res.project);
      await loadWorkspaceData();
      setActiveSection('video-studio');
      showToast('ok', `Imported "${res.project.name}" from JSON Manifest.`);
    } catch (err: any) {
      showToast('error', err?.message || 'JSON import failed.');
    } finally {
      setImportingJson(false);
    }
  };

  const handleJsonFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const txt = await file.text();
      setJsonImportText(txt);
      if (!jsonImportName) {
        setJsonImportName(file.name.replace(/\.json$/i, ''));
      }
      setShowJsonImport(true);
    } catch {
      showToast('error', 'Could not read selected JSON file.');
    }
  };

  const handleZipFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setImportingZip(true);
    try {
      const formData = new FormData();
      formData.append('archive', file);
      const res = await fetchApiJson<{ project: ProductionProject }>(
        '/api/production-studio/projects/import/zip',
        {
          method: 'POST',
          body: formData
        }
      );
      setActiveProject(res.project);
      syncDraftFromProject(res.project);
      await loadWorkspaceData();
      setActiveSection('video-studio');
      showToast('ok', `Imported ZIP project "${res.project.name}".`);
    } catch (err: any) {
      showToast('error', err?.message || 'ZIP import failed.');
    } finally {
      setImportingZip(false);
    }
  };

  const handleSaveStudioSettings = async (next: ProductionStudioUserSettings) => {
    try {
      const res = await fetchApiJson<{ settings: ProductionStudioUserSettings }>(
        '/api/production-studio/settings',
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(next)
        }
      );
      setStudioSettings(res.settings);
      showToast('ok', 'Studio preferences saved.');
    } catch (err: any) {
      showToast('error', err?.message || 'Failed to save Studio Settings.');
    }
  };

  const filteredProjects = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q) ||
        p.tags.some((t) => t.toLowerCase().includes(q))
    );
  }, [projects, searchQuery]);

  const handlePlayerDraftPatch = useCallback(
    (patch: {
      renderConfig?: Partial<ProductionRenderConfig>;
      entryMode?: ProductionEntryMode;
      scenes?: ProductionScene[];
      timeline?: ProductionTimeline;
      subtitles?: ProductionSubtitleConfig;
    }) => {
      if (patch.entryMode) {
        setDraftEntryMode(patch.entryMode);
      }
      if (patch.scenes) {
        setDraftScenesJson(JSON.stringify(patch.scenes, null, 2));
        setScenesJsonError(null);
      }
      setActiveProject((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          sourceCode: {
            ...prev.sourceCode,
            entryMode: patch.entryMode || prev.sourceCode.entryMode
          },
          renderConfig: patch.renderConfig
            ? { ...prev.renderConfig, ...patch.renderConfig }
            : prev.renderConfig,
          scenes: patch.scenes || prev.scenes,
          timeline: patch.timeline || prev.timeline,
          subtitles: patch.subtitles || prev.subtitles
        };
      });
      setHasUnsavedChanges(true);
    },
    []
  );

  const handleVisualEditorScenesCommit = useCallback(
    (nextScenes: ProductionScene[], nextEntryMode?: 'scene-json') => {
      if (nextEntryMode === 'scene-json') {
        setDraftEntryMode('scene-json');
      }
      setDraftScenesJson(JSON.stringify(nextScenes, null, 2));
      setScenesJsonError(null);
      const totalDurationMs = nextScenes.reduce(
        (acc, sc) => acc + Math.max(250, Number(sc.durationMs) || 3000),
        0
      );
      setActiveProject((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          sourceCode: {
            ...prev.sourceCode,
            entryMode: nextEntryMode === 'scene-json' ? 'scene-json' : prev.sourceCode.entryMode
          },
          scenes: nextScenes,
          timeline: {
            ...prev.timeline,
            totalDurationMs: totalDurationMs > 0 ? totalDurationMs : prev.timeline.totalDurationMs
          }
        };
      });
      setHasUnsavedChanges(true);
    },
    []
  );

  const handleVisualEditorAssetUploaded = useCallback(
    (assetId: string, dataUri: string, updatedImages: ProductionAssetRef[]) => {
      setAssetDataMap((prev) => ({
        ...prev,
        [assetId]: dataUri
      }));
      setActiveProject((prev) => (prev ? { ...prev, images: updatedImages } : prev));
      showToast('ok', 'Image uploaded and attached to project.');
    },
    [showToast]
  );

  const handleAssetManagerProjectUpdated = useCallback(
    (nextProject: ProductionProject, assetPatch?: Record<string, string>) => {
      if (assetPatch) {
        setAssetDataMap((prev) => ({ ...prev, ...assetPatch }));
      }
      setActiveProject(nextProject);
      setDraftEntryMode(nextProject.sourceCode.entryMode);
      setDraftScenesJson(JSON.stringify(nextProject.scenes, null, 2));
      setScenesJsonError(null);
      setHasUnsavedChanges(false);
      void loadWorkspaceData();
    },
    [loadWorkspaceData]
  );

  const handleUpdateSubtitleConfig = useCallback((nextSubtitles: ProductionSubtitleConfig) => {
    setActiveProject((prev) => (prev ? { ...prev, subtitles: nextSubtitles } : prev));
    setHasUnsavedChanges(true);
  }, []);

  const handleAddAssetToCanvas = useCallback(
    async (asset: ProductionAssetRef, switchToVisual = true) => {
      if (!activeProject || activeProject.scenes.length === 0) return;
      const targetScene = activeProject.scenes[0];
      const addedLayer = createLayerFromAssetRef({
        scene: targetScene,
        asset,
        compWidth: activeProject.renderConfig.width || 1920,
        compHeight: activeProject.renderConfig.height || 1080,
        assetDataUri: assetDataMap[asset.assetId] || ''
      });
      const nextScenes = activeProject.scenes.map((sc, idx) =>
        idx === 0 ? { ...sc, layers: [...sc.layers, addedLayer] } : sc
      );
      setDraftEntryMode('scene-json');
      setDraftScenesJson(JSON.stringify(nextScenes, null, 2));
      setScenesJsonError(null);

      try {
        const res = await fetchApiJson<{ project: ProductionProject }>(
          `/api/production-studio/projects/${encodeURIComponent(activeProject.projectId)}`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sourceCode: { entryMode: 'scene-json' },
              scenes: nextScenes
            })
          }
        );
        setActiveProject(res.project);
        setDraftScenesJson(JSON.stringify(res.project.scenes, null, 2));
        setHasUnsavedChanges(false);
        showToast('ok', `Added "${asset.name}" to Scene 1 Canvas.`);
        if (switchToVisual) {
          setActiveSection('visual-editor');
        }
      } catch (err: any) {
        showToast('error', err?.message || 'Failed to add asset to Scene Canvas.');
      }
    },
    [activeProject, assetDataMap, showToast]
  );

  const handleAddAssetToTimeline = useCallback(
    async (asset: ProductionAssetRef, switchToPreview = true) => {
      if (!activeProject) return;
      const trackKind = asset.kind === 'video' ? 'video' : 'audio';
      const durMs = Math.max(1000, Math.round((asset.durationSec || 4) * 1000));
      const newClip = {
        clipId: `clip_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
        assetId: asset.assetId,
        label: asset.voicelabVoiceName ? `${asset.voicelabVoiceName}: ${asset.name}` : asset.name,
        startMs: 0,
        durationMs: durMs,
        trimStartMs: 0,
        trimEndMs: durMs,
        volume: 1,
        muted: false
      };

      const existingIdx = activeProject.timeline.tracks.findIndex((t) => t.kind === trackKind);
      let nextTracks = [...activeProject.timeline.tracks];
      if (existingIdx >= 0) {
        nextTracks[existingIdx] = {
          ...nextTracks[existingIdx],
          clips: [...nextTracks[existingIdx].clips, newClip]
        };
      } else {
        nextTracks.push({
          trackId: `track_${trackKind}_${Date.now().toString(36)}`,
          name: trackKind === 'audio' ? 'Audio Track' : 'Video Track',
          kind: trackKind,
          muted: false,
          locked: false,
          clips: [newClip]
        });
      }

      const nextTimeline: ProductionTimeline = {
        ...activeProject.timeline,
        tracks: nextTracks
      };

      try {
        const res = await fetchApiJson<{ project: ProductionProject }>(
          `/api/production-studio/projects/${encodeURIComponent(activeProject.projectId)}`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ timeline: nextTimeline })
          }
        );
        setActiveProject(res.project);
        setHasUnsavedChanges(false);
        showToast('ok', `Added "${asset.name}" to ${trackKind.toUpperCase()} Timeline.`);
        if (switchToPreview) {
          setActiveSection('video-studio');
        }
      } catch (err: any) {
        showToast('error', err?.message || 'Failed to add asset to Timeline.');
      }
    },
    [activeProject, showToast]
  );

  // Merge activeProject with live Code Editor drafts for zero-latency preview
  const previewProject = useMemo<ProductionProject | null>(() => {
    if (!activeProject) return null;
    let draftScenes = activeProject.scenes;
    if (draftScenesJson.trim()) {
      try {
        const parsed = JSON.parse(draftScenesJson);
        if (Array.isArray(parsed)) {
          draftScenes = parsed as ProductionScene[];
        }
      } catch {
        // Keep last valid scenes array while typing JSON
      }
    }
    const updatedSvgs = [...activeProject.svgGraphics];
    if (draftSvgCode.trim()) {
      if (updatedSvgs.length > 0) {
        updatedSvgs[0] = { ...updatedSvgs[0], svgMarkup: draftSvgCode };
      } else {
        updatedSvgs.push({
          id: 'svg_1',
          name: 'Primary SVG',
          svgMarkup: draftSvgCode,
          updatedAt: activeProject.updatedAt
        });
      }
    }
    return {
      ...activeProject,
      name: draftName || activeProject.name,
      description: draftDescription,
      sourceCode: {
        entryMode: draftEntryMode,
        reactCode: draftReactCode,
        htmlCode: draftHtmlCode,
        cssCode: draftCssCode,
        jsCode: draftJsCode
      },
      svgGraphics: updatedSvgs,
      scenes: draftScenes
    };
  }, [
    activeProject,
    draftCssCode,
    draftDescription,
    draftEntryMode,
    draftHtmlCode,
    draftJsCode,
    draftName,
    draftReactCode,
    draftScenesJson,
    draftSvgCode
  ]);

  const totalAssetsCount = activeProject
    ? activeProject.images.length +
      activeProject.videoAssets.length +
      activeProject.audioAssets.length +
      (activeProject.fontAssets?.length || 0) +
      (activeProject.subtitleAssets?.length || 0) +
      activeProject.svgGraphics.length
    : 0;

  const customFontsCss = useMemo(() => {
    if (!activeProject) return '';
    return (activeProject.fonts || [])
      .filter((f) => f.source === 'custom' && assetDataMap[f.id])
      .map((f) => {
        const fam = String(f.family || f.id).replace(/['"\\;\n\r]/g, '');
        return `@font-face { font-family: '${fam}'; src: url('${assetDataMap[f.id]}'); font-display: swap; }`;
      })
      .join('\n');
  }, [activeProject, assetDataMap]);

  return (
    <div className="space-y-5">
      {customFontsCss && <style>{customFontsCss}</style>}
      {/* Top Studio Header Bar (2-zone contract: Breadcrumb/Title + Primary Actions) */}
      <section className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1 min-w-0">
          <div className="flex items-center gap-2.5 flex-wrap">
            <div className="w-9 h-9 rounded-xl bg-[#19352A] border border-[#16A36A]/50 flex items-center justify-center shrink-0">
              <Clapperboard className="w-5 h-5 text-[#42D9A0]" />
            </div>
            <div className="min-w-0">
              <h1 className="text-lg sm:text-xl font-bold tracking-tight text-[#F4F8F5] truncate">
                AI Production Studio
              </h1>
              <p className="text-xs text-[#A2B5AA] truncate">
                Free Code-to-Video Preview, Visual Canvas, Asset Library &amp; VoiceLab Integration
                {activeProject ? ` · Active: ${activeProject.name} (v${activeProject.currentVersionNumber})` : ''}
              </p>
              {activeProject && (
                <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-[#A2B5AA]">
                  <span>Project ID:</span>
                  <code className="rounded bg-[#0B1512] px-2 py-0.5 font-mono text-emerald-300 border border-[#19352A] select-all">
                    {activeProject.projectId}
                  </code>
                  <button
                    type="button"
                    onClick={() => void handleCopyProjectId(activeProject.projectId)}
                    className="inline-flex items-center gap-1 rounded bg-[#19352A] hover:bg-[#16A36A]/40 px-2 py-0.5 text-[11px] font-semibold text-[#42D9A0] border border-[#16A36A]/40 cursor-pointer"
                    title="Copy Full Project ID"
                  >
                    {copiedProjectId === activeProject.projectId ? (
                      <>
                        <Check className="w-3 h-3" />
                        <span>Copied!</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3 h-3" />
                        <span>Copy ID</span>
                      </>
                    )}
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {activeProject && (
            <button
              type="button"
              disabled={savingProject}
              onClick={() => void handleSaveProject(false)}
              className="px-3.5 py-2 rounded-xl bg-[#19352A] hover:bg-[#16A36A]/30 border border-[#16A36A]/50 text-xs font-semibold text-[#F4F8F5] inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-50"
            >
              {savingProject ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[#42D9A0]" />
              ) : (
                <Save className="w-3.5 h-3.5 text-[#42D9A0]" />
              )}
              <span>{hasUnsavedChanges ? 'Save Changes*' : 'Save'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setActiveSection('my-projects');
              setShowCreateForm(true);
            }}
            className="px-4 py-2 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 text-xs font-semibold text-[#F4F8F5] inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>New Video Project</span>
          </button>
        </div>
      </section>

      {/* Autosave Failure Crash Recovery Banner */}
      {activeProject && pendingDraftBackup && (
        <div className="bg-amber-950/40 border border-amber-500/50 rounded-2xl p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="text-amber-100">
            <strong>Unsaved Draft Recovery Available:</strong> Found a newer local backup saved at{' '}
            <span className="font-mono">{formatDateTime(pendingDraftBackup.savedAt)}</span> after a previous save interruption.
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                if (pendingDraftBackup.name) setDraftName(pendingDraftBackup.name);
                if (pendingDraftBackup.description !== undefined)
                  setDraftDescription(pendingDraftBackup.description);
                if (pendingDraftBackup.entryMode) setDraftEntryMode(pendingDraftBackup.entryMode);
                if (pendingDraftBackup.reactCode !== undefined)
                  setDraftReactCode(pendingDraftBackup.reactCode);
                if (pendingDraftBackup.htmlCode !== undefined)
                  setDraftHtmlCode(pendingDraftBackup.htmlCode);
                if (pendingDraftBackup.cssCode !== undefined)
                  setDraftCssCode(pendingDraftBackup.cssCode);
                if (pendingDraftBackup.jsCode !== undefined)
                  setDraftJsCode(pendingDraftBackup.jsCode);
                if (pendingDraftBackup.svgCode !== undefined)
                  setDraftSvgCode(pendingDraftBackup.svgCode);
                if (pendingDraftBackup.scenesJson !== undefined)
                  setDraftScenesJson(pendingDraftBackup.scenesJson);
                setHasUnsavedChanges(true);
                setPendingDraftBackup(null);
                showToast('ok', 'Recovered unsaved draft edits into workspace.');
              }}
              className="px-3 py-1.5 rounded-lg bg-[#16A36A] text-[#F4F8F5] font-semibold cursor-pointer"
            >
              Restore Draft
            </button>
            <button
              type="button"
              onClick={() => {
                try {
                  window.localStorage?.removeItem(
                    `voicelab_studio_draft_v1_${activeProject.projectId}`
                  );
                } catch {
                  // ignore
                }
                setPendingDraftBackup(null);
              }}
              className="px-3 py-1.5 rounded-lg bg-[#0B1512] border border-[#19352A] text-[#A2B5AA] cursor-pointer"
            >
              Discard
            </button>
          </div>
        </div>
      )}

      {/* Inline Status Notification */}
      {statusNotice && (
        <div
          className={`rounded-xl px-4 py-2.5 text-xs flex items-center justify-between gap-3 border ${
            statusNotice.type === 'ok'
              ? 'bg-[#12231D] border-[#16A36A]/60 text-[#42D9A0]'
              : 'bg-red-950/50 border-red-700/60 text-red-200'
          }`}
        >
          <span className="truncate">{statusNotice.text}</span>
          <button
            type="button"
            onClick={() => setStatusNotice(null)}
            aria-label="Dismiss notification"
            className="p-1 rounded hover:bg-[#19352A] shrink-0 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Hidden File Inputs for JSON & ZIP Import */}
      <input
        ref={zipInputRef}
        type="file"
        accept=".zip,application/zip"
        onChange={(e) => void handleZipFileSelected(e)}
        className="hidden"
      />
      <input
        ref={jsonFileInputRef}
        type="file"
        accept=".json,application/json"
        onChange={(e) => void handleJsonFileSelected(e)}
        className="hidden"
      />

      {/* 10-Module Responsive Studio Shell (Left Sub-Nav on Desktop, Scrollable Strip on Mobile) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        <nav
          aria-label="AI Production Studio Modules"
          className="lg:col-span-3 bg-[#12231D] border border-[#19352A] rounded-2xl p-2 flex lg:flex-col gap-1 overflow-x-auto lg:overflow-visible"
        >
          {MODULE_NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveSection(item.id)}
                className={`px-3 py-2 rounded-xl text-xs font-medium flex items-center justify-between gap-2 whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                  active
                    ? 'bg-[#19352A] text-[#F4F8F5] border border-[#16A36A]/50'
                    : 'text-[#A2B5AA] hover:bg-[#0B1512]/60 hover:text-[#F4F8F5] border border-transparent'
                }`}
              >
                <span className="flex items-center gap-2">
                  <Icon className={`w-3.5 h-3.5 shrink-0 ${active ? 'text-[#42D9A0]' : ''}`} />
                  <span>{item.label}</span>
                </span>
                <span className="hidden xl:inline text-[10px] font-mono tabular-nums text-[#A2B5AA]">
                  {item.phase}
                </span>
              </button>
            );
          })}
        </nav>

        {/* Main Studio Viewport */}
        <div className="lg:col-span-9 space-y-4 min-w-0">
          {/* 1. DASHBOARD */}
          {activeSection === 'dashboard' && (
            <div className="space-y-4">
              {/* Compact Metrics Grid */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="bg-[#12231D] border border-[#19352A] rounded-xl p-3.5">
                  <div className="text-[11px] text-[#A2B5AA]">Saved Projects</div>
                  <div className="text-xl font-bold font-mono tabular-nums text-[#F4F8F5] mt-1">
                    {projects.length}
                  </div>
                </div>
                <div className="bg-[#12231D] border border-[#19352A] rounded-xl p-3.5">
                  <div className="text-[11px] text-[#A2B5AA]">Active Version</div>
                  <div className="text-xl font-bold font-mono tabular-nums text-[#42D9A0] mt-1">
                    {activeProject ? `v${activeProject.currentVersionNumber}` : '—'}
                  </div>
                </div>
                <div className="bg-[#12231D] border border-[#19352A] rounded-xl p-3.5">
                  <div className="text-[11px] text-[#A2B5AA]">Active Timeline</div>
                  <div className="text-xl font-bold font-mono tabular-nums text-[#F4F8F5] mt-1">
                    {activeProject ? formatDurationMs(activeProject.timeline.totalDurationMs) : '—'}
                  </div>
                </div>
                <div className="bg-[#12231D] border border-[#19352A] rounded-xl p-3.5">
                  <div className="text-[11px] text-[#A2B5AA]">Render Target</div>
                  <div className="text-sm font-semibold uppercase text-[#F4F8F5] mt-2 truncate">
                    {activeProject?.renderConfig.targetExecutor || studioSettings.defaultRenderTarget}
                  </div>
                </div>
              </div>

              {/* Starter Templates */}
              <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 sm:p-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-bold text-[#F4F8F5]">
                      Quick Start Templates
                    </h2>
                    <p className="text-xs text-[#A2B5AA]">
                      Create a new editable Code-to-Video project or import an existing JSON / ZIP bundle.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => jsonFileInputRef.current?.click()}
                      className="px-3 py-1.5 rounded-lg bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs font-medium text-[#F4F8F5] inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                    >
                      <FileJson className="w-3.5 h-3.5 text-[#42D9A0]" />
                      <span>Import JSON</span>
                    </button>
                    <button
                      type="button"
                      disabled={importingZip}
                      onClick={() => zipInputRef.current?.click()}
                      className="px-3 py-1.5 rounded-lg bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs font-medium text-[#F4F8F5] inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-50"
                    >
                      {importingZip ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-[#42D9A0]" />
                      ) : (
                        <Archive className="w-3.5 h-3.5 text-[#42D9A0]" />
                      )}
                      <span>Import ZIP</span>
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {templates.map((tpl) => (
                    <div
                      key={tpl.templateId}
                      className="bg-[#0B1512]/80 border border-[#19352A] hover:border-[#16A36A]/60 rounded-xl p-3.5 flex flex-col justify-between gap-3 transition-colors"
                    >
                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-bold text-[#F4F8F5]">{tpl.name}</span>
                          <span className="text-[10px] font-mono tabular-nums text-[#42D9A0] uppercase">
                            {tpl.aspectRatio} · {tpl.entryMode}
                          </span>
                        </div>
                        <p className="text-[11px] text-[#A2B5AA] leading-relaxed">
                          {tpl.description}
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={creatingProject}
                        onClick={() => void handleQuickCreateFromTemplate(tpl)}
                        className="w-full py-1.5 px-3 rounded-lg bg-[#19352A] hover:bg-[#16A36A] text-xs font-semibold text-[#F4F8F5] inline-flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap cursor-pointer disabled:opacity-50"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>Use Template</span>
                      </button>
                    </div>
                  ))}
                </div>
              </div>

              {/* Recent Projects Table */}
              <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 sm:p-5 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-bold text-[#F4F8F5]">Recent Studio Projects</h2>
                  <button
                    type="button"
                    onClick={() => setActiveSection('my-projects')}
                    className="text-xs font-medium text-[#42D9A0] hover:underline inline-flex items-center gap-1 whitespace-nowrap cursor-pointer"
                  >
                    <span>Manage All</span>
                    <ArrowUpRight className="w-3.5 h-3.5" />
                  </button>
                </div>

                {loadingList ? (
                  <div className="py-6 flex items-center justify-center gap-2 text-xs text-[#A2B5AA]">
                    <Loader2 className="w-4 h-4 animate-spin text-[#42D9A0]" />
                    <span>Loading projects...</span>
                  </div>
                ) : projects.length === 0 ? (
                  <div className="py-6 text-center space-y-2">
                    <p className="text-xs text-[#A2B5AA]">
                      এখনো কোনো Code-to-Video প্রজেক্ট তৈরি করা হয়নি। উপরের টেমপ্লেট থেকে শুরু করুন।
                    </p>
                  </div>
                ) : (
                  <div className="divide-y divide-[#19352A]">
                    {projects.slice(0, 5).map((p) => (
                      <div
                        key={p.projectId}
                        className="py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="font-semibold text-[#F4F8F5] truncate flex items-center gap-2">
                            <span>{p.name}</span>
                            <code
                              className="rounded bg-[#0B1512] px-1.5 py-0.5 font-mono text-[10px] text-[#42D9A0] border border-[#19352A]"
                              title={p.projectId}
                            >
                              {abbreviateProjectId(p.projectId)}
                            </code>
                          </div>
                          <div className="text-[11px] text-[#A2B5AA] font-mono tabular-nums truncate">
                            {p.aspectRatio} · {p.fps}fps · {p.sceneCount} scenes · v{p.currentVersionNumber} ·{' '}
                            {formatDateTime(p.updatedAt)}
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => void handleCopyProjectId(p.projectId)}
                            className="px-2.5 py-1.5 rounded-lg bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-[11px] font-medium text-[#42D9A0] inline-flex items-center gap-1 whitespace-nowrap cursor-pointer"
                            title={`Copy full Project ID (${p.projectId})`}
                          >
                            {copiedProjectId === p.projectId ? (
                              <>
                                <Check className="w-3 h-3" />
                                <span>Copied!</span>
                              </>
                            ) : (
                              <>
                                <Copy className="w-3 h-3" />
                                <span>Copy ID</span>
                              </>
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleOpenProject(p.projectId, 'live-production')}
                            className="px-2.5 py-1.5 rounded-lg bg-[#19352A] hover:bg-[#16A36A] text-xs font-semibold text-[#42D9A0] hover:text-[#F4F8F5] whitespace-nowrap cursor-pointer"
                          >
                            Live AI
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleOpenProject(p.projectId, 'video-studio')}
                            className="px-3 py-1.5 rounded-lg bg-[#16A36A] hover:bg-[#16A36A]/90 text-xs font-semibold text-[#F4F8F5] whitespace-nowrap cursor-pointer"
                          >
                            Open Project
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* 2. MY PROJECTS (FULL CRUD + IMPORT/EXPORT) */}
          {activeSection === 'my-projects' && (
            <div className="space-y-4">
              {/* Action Toolbar */}
              <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="relative flex-1 min-w-0">
                    <Search className="w-4 h-4 text-[#A2B5AA] absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Search projects by name, tag, or description..."
                      className="w-full pl-9 pr-3 py-2 rounded-xl bg-[#0B1512] border border-[#19352A] focus:border-[#16A36A] outline-none text-xs text-[#F4F8F5] placeholder-[#A2B5AA]/60"
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => setShowCreateForm((v) => !v)}
                      className="px-3 py-2 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 text-xs font-semibold text-[#F4F8F5] inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Create</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowJsonImport((v) => !v)}
                      className="px-3 py-2 rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs font-medium text-[#F4F8F5] inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                    >
                      <FileJson className="w-3.5 h-3.5 text-[#42D9A0]" />
                      <span>Import JSON</span>
                    </button>
                    <button
                      type="button"
                      disabled={importingZip}
                      onClick={() => zipInputRef.current?.click()}
                      className="px-3 py-2 rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs font-medium text-[#F4F8F5] inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-50"
                    >
                      <Upload className="w-3.5 h-3.5 text-[#42D9A0]" />
                      <span>{importingZip ? 'Importing...' : 'Import ZIP'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void loadWorkspaceData()}
                      aria-label="Refresh projects"
                      className="p-2 rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-[#A2B5AA] hover:text-[#F4F8F5] cursor-pointer"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                {/* Create Project Form */}
                {showCreateForm && (
                  <form
                    onSubmit={(e) => void handleCreateProject(e)}
                    className="pt-3 border-t border-[#19352A] space-y-3"
                  >
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[11px] font-medium text-[#A2B5AA] mb-1">
                          Project Name
                        </label>
                        <input
                          type="text"
                          required
                          value={newName}
                          onChange={(e) => setNewName(e.target.value)}
                          placeholder="e.g. Bengali AI Documentary Intro"
                          className="w-full px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5]"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-medium text-[#A2B5AA] mb-1">
                          Starter Template
                        </label>
                        <select
                          value={newTemplateId}
                          onChange={(e) =>
                            setNewTemplateId(
                              e.target.value as ProductionProjectTemplate['templateId']
                            )
                          }
                          className="w-full px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5]"
                        >
                          {templates.map((t) => (
                            <option key={t.templateId} value={t.templateId}>
                              {t.name}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label className="block text-[11px] font-medium text-[#A2B5AA] mb-1">
                          Aspect Ratio
                        </label>
                        <select
                          value={newAspectRatio}
                          onChange={(e) => setNewAspectRatio(e.target.value as ProductionAspectRatio)}
                          className="w-full px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5]"
                        >
                          <option value="16:9">16:9 Landscape (1920×1080)</option>
                          <option value="9:16">9:16 Reels / Shorts (1080×1920)</option>
                          <option value="1:1">1:1 Square (1080×1080)</option>
                          <option value="4:5">4:5 Portrait (1080×1350)</option>
                        </select>
                      </div>
                      <div>
                        <label className="block text-[11px] font-medium text-[#A2B5AA] mb-1">
                          Code Entry Mode
                        </label>
                        <select
                          value={newEntryMode}
                          onChange={(e) => setNewEntryMode(e.target.value as ProductionEntryMode)}
                          className="w-full px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5]"
                        >
                          <option value="react">React / TSX Composition</option>
                          <option value="html">HTML / CSS / JS Canvas</option>
                          <option value="scene-json">Scene JSON Timeline</option>
                        </select>
                      </div>
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-[#A2B5AA] mb-1">
                        Description (Optional)
                      </label>
                      <input
                        type="text"
                        value={newDescription}
                        onChange={(e) => setNewDescription(e.target.value)}
                        placeholder="Short summary of scenes, style, or script..."
                        className="w-full px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5]"
                      />
                    </div>
                    <div className="flex items-center justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setShowCreateForm(false)}
                        className="px-3 py-1.5 rounded-lg bg-[#0B1512] text-xs text-[#A2B5AA] hover:text-[#F4F8F5] cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        disabled={creatingProject}
                        className="px-4 py-1.5 rounded-lg bg-[#16A36A] hover:bg-[#16A36A]/90 text-xs font-semibold text-[#F4F8F5] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                      >
                        {creatingProject && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                        <span>Create Project</span>
                      </button>
                    </div>
                  </form>
                )}

                {/* JSON Manifest Importer */}
                {showJsonImport && (
                  <div className="pt-3 border-t border-[#19352A] space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-[#F4F8F5]">
                        Import Project JSON Manifest
                      </span>
                      <button
                        type="button"
                        onClick={() => jsonFileInputRef.current?.click()}
                        className="text-xs text-[#42D9A0] hover:underline cursor-pointer"
                      >
                        Choose .json file
                      </button>
                    </div>
                    <input
                      type="text"
                      value={jsonImportName}
                      onChange={(e) => setJsonImportName(e.target.value)}
                      placeholder="Optional override project name"
                      className="w-full px-3 py-1.5 rounded-lg bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5]"
                    />
                    <textarea
                      rows={5}
                      value={jsonImportText}
                      onChange={(e) => setJsonImportText(e.target.value)}
                      placeholder='Paste ProductionManifestV1 JSON here...'
                      className="w-full px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] text-xs font-mono text-[#F4F8F5]"
                    />
                    <div className="flex items-center justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setShowJsonImport(false)}
                        className="px-3 py-1.5 rounded-lg bg-[#0B1512] text-xs text-[#A2B5AA] cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={importingJson}
                        onClick={() => void handleImportJsonSubmit('json-import')}
                        className="px-4 py-1.5 rounded-lg bg-[#16A36A] text-xs font-semibold text-[#F4F8F5] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                      >
                        {importingJson && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                        <span>Import Manifest</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Project List */}
              <div className="bg-[#12231D] border border-[#19352A] rounded-2xl divide-y divide-[#19352A]">
                {loadingList ? (
                  <div className="p-8 flex items-center justify-center gap-2 text-xs text-[#A2B5AA]">
                    <Loader2 className="w-4 h-4 animate-spin text-[#42D9A0]" />
                    <span>Loading projects...</span>
                  </div>
                ) : filteredProjects.length === 0 ? (
                  <div className="p-8 text-center space-y-2">
                    <p className="text-xs text-[#A2B5AA]">
                      {searchQuery
                        ? 'No matching projects found.'
                        : 'কোনো প্রজেক্ট নেই। "Create" অথবা "Import JSON / ZIP" দিয়ে শুরু করুন।'}
                    </p>
                  </div>
                ) : (
                  filteredProjects.map((proj) => {
                    const isActive = activeProject?.projectId === proj.projectId;
                    const isRenaming = renamingProjectId === proj.projectId;
                    const isDeleting = confirmDeleteId === proj.projectId;

                    return (
                      <div
                        key={proj.projectId}
                        className={`p-4 flex flex-col md:flex-row md:items-center justify-between gap-3 ${
                          isActive ? 'bg-[#19352A]/40' : ''
                        }`}
                      >
                        <div className="min-w-0 space-y-1 flex-1">
                          {isRenaming ? (
                            <div className="flex items-center gap-2">
                              <input
                                type="text"
                                value={renameDraft}
                                onChange={(e) => setRenameDraft(e.target.value)}
                                className="px-2.5 py-1 rounded-lg bg-[#0B1512] border border-[#16A36A] text-xs text-[#F4F8F5] w-full max-w-xs"
                              />
                              <button
                                type="button"
                                onClick={() => void handleRenameProject(proj.projectId)}
                                className="p-1.5 rounded-lg bg-[#16A36A] text-[#F4F8F5] cursor-pointer"
                                title="Confirm rename"
                              >
                                <Check className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setRenamingProjectId(null);
                                  setRenameDraft('');
                                }}
                                className="p-1.5 rounded-lg bg-[#0B1512] text-[#A2B5AA] cursor-pointer"
                                title="Cancel rename"
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          ) : (
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-sm font-bold text-[#F4F8F5] truncate">
                                {proj.name}
                              </span>
                              <span className="text-[11px] font-mono tabular-nums text-[#42D9A0]">
                                v{proj.currentVersionNumber}
                              </span>
                              <code
                                className="rounded bg-[#0B1512] px-2 py-0.5 font-mono text-[11px] text-emerald-300 border border-[#19352A]"
                                title={`Full Project ID: ${proj.projectId}`}
                              >
                                ID: {abbreviateProjectId(proj.projectId)}
                              </code>
                              {isActive && (
                                <span className="text-[10px] font-semibold uppercase text-[#42D9A0]">
                                  Open
                                </span>
                              )}
                            </div>
                          )}

                          <p className="text-xs text-[#A2B5AA] truncate">{proj.description}</p>
                          <div className="text-[11px] text-[#A2B5AA] font-mono tabular-nums flex flex-wrap items-center gap-x-3 gap-y-1">
                            <span>{proj.aspectRatio}</span>
                            <span>{proj.fps} FPS</span>
                            <span>{formatDurationMs(proj.totalDurationMs)}</span>
                            <span>{proj.sceneCount} scenes</span>
                            <span>{proj.entryMode.toUpperCase()}</span>
                            <span>Updated {formatDateTime(proj.updatedAt)}</span>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => void handleOpenProject(proj.projectId, 'video-studio')}
                            className="px-3 py-1.5 rounded-lg bg-[#16A36A] hover:bg-[#16A36A]/90 text-xs font-semibold text-[#F4F8F5] whitespace-nowrap cursor-pointer"
                          >
                            Open Project
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleOpenProject(proj.projectId, 'live-production')}
                            className="px-2.5 py-1.5 rounded-lg bg-[#19352A] hover:bg-[#16A36A]/40 border border-[#16A36A]/40 text-xs font-semibold text-[#42D9A0] whitespace-nowrap cursor-pointer"
                          >
                            Live Production
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleCopyProjectId(proj.projectId)}
                            title={`Copy Full Project ID (${proj.projectId})`}
                            className="px-2.5 py-1.5 rounded-lg bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs font-medium text-[#42D9A0] inline-flex items-center gap-1 whitespace-nowrap cursor-pointer"
                          >
                            {copiedProjectId === proj.projectId ? (
                              <>
                                <Check className="w-3.5 h-3.5" />
                                <span>Copied!</span>
                              </>
                            ) : (
                              <>
                                <Copy className="w-3.5 h-3.5" />
                                <span>Copy Project ID</span>
                              </>
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setRenamingProjectId(proj.projectId);
                              setRenameDraft(proj.name);
                            }}
                            title="Rename project"
                            className="px-2.5 py-1.5 rounded-lg bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs text-[#A2B5AA] hover:text-[#F4F8F5] inline-flex items-center gap-1 cursor-pointer"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                            <span>Rename</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDuplicateProject(proj.projectId)}
                            title="Duplicate project"
                            className="px-2.5 py-1.5 rounded-lg bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs text-[#A2B5AA] hover:text-[#F4F8F5] inline-flex items-center gap-1 cursor-pointer"
                          >
                            <Copy className="w-3.5 h-3.5" />
                            <span>Duplicate</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleExportJson(proj.projectId, proj.name)}
                            title="Export JSON Manifest"
                            className="p-1.5 rounded-lg bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-[#A2B5AA] hover:text-[#42D9A0] cursor-pointer"
                          >
                            <FileJson className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleExportZip(proj.projectId, proj.name)}
                            title="Export ZIP Archive"
                            className="p-1.5 rounded-lg bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-[#A2B5AA] hover:text-[#42D9A0] cursor-pointer"
                          >
                            <Download className="w-3.5 h-3.5" />
                          </button>

                          {isDeleting ? (
                            <div className="flex items-center gap-1 ml-1">
                              <button
                                type="button"
                                onClick={() => void handleDeleteProject(proj.projectId)}
                                className="px-2 py-1 rounded bg-red-600 hover:bg-red-500 text-[11px] font-semibold text-white whitespace-nowrap cursor-pointer"
                              >
                                Confirm
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(null)}
                                className="px-2 py-1 rounded bg-[#0B1512] text-[11px] text-[#A2B5AA] cursor-pointer"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(proj.projectId)}
                              title="Delete project"
                              className="p-1.5 rounded-lg bg-[#0B1512] hover:bg-red-950/60 border border-[#19352A] text-[#A2B5AA] hover:text-red-300 cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}

          {/* 2B. LIVE AI PRODUCTION WORKSPACE (12-STAGE AUTONOMOUS PIPELINE & SELECTIVE REVISION) */}
          {activeSection === 'live-production' && (
            <ActiveProjectGate
              activeProject={activeProject}
              loading={loadingProject}
              onGoToProjects={() => setActiveSection('my-projects')}
            >
              {activeProject && (
                <ProductionLiveWorkspace
                  project={activeProject}
                  projectsList={projects}
                  assetDataMap={assetDataMap}
                  onProjectUpdated={(nextProj) => {
                    setActiveProject(nextProj);
                    syncDraftFromProject(nextProj);
                    void loadWorkspaceData();
                  }}
                  onSelectProjectById={async (pid) => {
                    await handleOpenProject(pid, 'live-production');
                  }}
                  onOpenVisualEditor={() => setActiveSection('visual-editor')}
                  onNotify={(msg, isErr) => showToast(isErr ? 'error' : 'ok', msg)}
                />
              )}
            </ActiveProjectGate>
          )}

          {/* 3. VIDEO STUDIO (PHASE 2 REAL-TIME SANDBOXED PREVIEW & TIMELINE PLAYER) */}
          {activeSection === 'video-studio' && (
            <ActiveProjectGate
              activeProject={activeProject}
              loading={loadingProject}
              onGoToProjects={() => setActiveSection('my-projects')}
            >
              {previewProject && (
                <div className="space-y-4">
                  <ProductionPreviewPlayer
                    project={previewProject}
                    assetDataMap={assetDataMap}
                    onUpdateProjectDraft={handlePlayerDraftPatch}
                    onOpenCodeEditor={() => setActiveSection('code-editor')}
                  />

                  {/* Project Metadata & Quick Snapshot Bar */}
                  <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 sm:p-5 space-y-3">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[11px] text-[#A2B5AA] mb-1">
                          Project Name
                        </label>
                        <input
                          type="text"
                          value={draftName}
                          onChange={(e) => {
                            setDraftName(e.target.value);
                            setHasUnsavedChanges(true);
                          }}
                          className="w-full px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5]"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-[#A2B5AA] mb-1">
                          Description
                        </label>
                        <input
                          type="text"
                          value={draftDescription}
                          onChange={(e) => {
                            setDraftDescription(e.target.value);
                            setHasUnsavedChanges(true);
                          }}
                          className="w-full px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5]"
                        />
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#19352A]">
                      <div className="text-[11px] text-[#A2B5AA] font-mono tabular-nums">
                        Tracks: {previewProject.timeline.tracks.length} · Subtitles:{' '}
                        {previewProject.subtitles.items.length} cues
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={savingProject}
                          onClick={() => void handleSaveProject(false)}
                          className="px-3.5 py-2 rounded-xl bg-[#19352A] hover:bg-[#16A36A]/30 border border-[#16A36A]/50 text-xs font-semibold text-[#F4F8F5] cursor-pointer disabled:opacity-50"
                        >
                          Save State
                        </button>
                        <button
                          type="button"
                          disabled={savingProject}
                          onClick={() => void handleSaveProject(true)}
                          className="px-3.5 py-2 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 text-xs font-semibold text-[#F4F8F5] cursor-pointer disabled:opacity-50"
                        >
                          Save Snapshot (v{previewProject.currentVersionNumber + 1})
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </ActiveProjectGate>
          )}

          {/* 4. CODE EDITOR (PHASE 5 SYNTAX HIGHLIGHTING, REAL-TIME VALIDATION & SYNC) */}
          {activeSection === 'code-editor' && (
            <ActiveProjectGate
              activeProject={activeProject}
              loading={loadingProject}
              onGoToProjects={() => setActiveSection('my-projects')}
            >
              {activeProject && (
                <ProductionCodeEditor
                  project={activeProject}
                  codeTab={codeTab}
                  onChangeCodeTab={setCodeTab}
                  draftEntryMode={draftEntryMode}
                  onChangeEntryMode={(mode) => {
                    setDraftEntryMode(mode);
                    setHasUnsavedChanges(true);
                  }}
                  draftReactCode={draftReactCode}
                  draftHtmlCode={draftHtmlCode}
                  draftCssCode={draftCssCode}
                  draftJsCode={draftJsCode}
                  draftSvgCode={draftSvgCode}
                  draftScenesJson={draftScenesJson}
                  onChangeReactCode={(val) => {
                    setDraftReactCode(val);
                    setHasUnsavedChanges(true);
                  }}
                  onChangeHtmlCode={(val) => {
                    setDraftHtmlCode(val);
                    setHasUnsavedChanges(true);
                  }}
                  onChangeCssCode={(val) => {
                    setDraftCssCode(val);
                    setHasUnsavedChanges(true);
                  }}
                  onChangeJsCode={(val) => {
                    setDraftJsCode(val);
                    setHasUnsavedChanges(true);
                  }}
                  onChangeSvgCode={(val) => {
                    setDraftSvgCode(val);
                    setHasUnsavedChanges(true);
                  }}
                  onChangeScenesJson={(val) => {
                    setDraftScenesJson(val);
                    setHasUnsavedChanges(true);
                  }}
                  onApplySyncedScenes={(nextScenes, nextSvgs) => {
                    setDraftScenesJson(JSON.stringify(nextScenes, null, 2));
                    setScenesJsonError(null);
                    setActiveProject((prev) =>
                      prev
                        ? {
                            ...prev,
                            scenes: nextScenes,
                            svgGraphics: nextSvgs || prev.svgGraphics
                          }
                        : prev
                    );
                    if (nextSvgs?.[0]?.svgMarkup) {
                      setDraftSvgCode(nextSvgs[0].svgMarkup);
                    }
                    setHasUnsavedChanges(true);
                  }}
                  snapshotMessage={snapshotMessage}
                  onChangeSnapshotMessage={setSnapshotMessage}
                  savingProject={savingProject}
                  onSaveProject={handleSaveProject}
                  onRestoreVersion={handleRestoreVersion}
                  onOpenPreview={() => setActiveSection('video-studio')}
                  onOpenVisualEditor={() => setActiveSection('visual-editor')}
                  onNotify={showToast}
                />
              )}
            </ActiveProjectGate>
          )}

          {/* 5. VISUAL EDITOR (PHASE 3 INTERACTIVE VISUAL CANVAS & LAYER ENGINE) */}
          {activeSection === 'visual-editor' && (
            <ActiveProjectGate
              activeProject={activeProject}
              loading={loadingProject}
              onGoToProjects={() => setActiveSection('my-projects')}
            >
              {previewProject && (
                <ProductionVisualEditor
                  project={previewProject}
                  assetDataMap={assetDataMap}
                  autosaveEnabled={studioSettings.autosaveEnabled}
                  savingProject={savingProject}
                  onCommitScenesChange={handleVisualEditorScenesCommit}
                  onAssetUploaded={handleVisualEditorAssetUploaded}
                  onSaveProject={handleSaveProject}
                  onSwitchToPreview={() => setActiveSection('video-studio')}
                />
              )}
            </ActiveProjectGate>
          )}

          {/* 6. ASSET MANAGER */}
          {activeSection === 'asset-manager' && (
            <ActiveProjectGate
              activeProject={activeProject}
              loading={loadingProject}
              onGoToProjects={() => setActiveSection('my-projects')}
            >
              {activeProject && (
                <ProductionAssetManager
                  project={activeProject}
                  assetDataMap={assetDataMap}
                  onProjectUpdated={handleAssetManagerProjectUpdated}
                  onUpdateSubtitleConfig={handleUpdateSubtitleConfig}
                  onAddAssetToCanvas={handleAddAssetToCanvas}
                  onAddAssetToTimeline={handleAddAssetToTimeline}
                  onNotify={showToast}
                />
              )}
            </ActiveProjectGate>
          )}

          {/* 7. RENDER CENTER */}
          {activeSection === 'render-center' && (
            <ActiveProjectGate
              activeProject={activeProject}
              loading={loadingProject}
              onGoToProjects={() => setActiveSection('my-projects')}
            >
              {activeProject && (
                <RenderCenterPanel
                  project={activeProject}
                  savingProject={savingProject}
                  onUpdateRenderConfig={(patch) => {
                    setActiveProject({
                      ...activeProject,
                      renderConfig: {
                        ...activeProject.renderConfig,
                        ...patch
                      }
                    });
                    setHasUnsavedChanges(true);
                  }}
                  onSaveRenderConfig={() => handleSaveProject(false)}
                  onNotify={showToast}
                />
              )}
            </ActiveProjectGate>
          )}

          {/* 8. AI BRIDGE (PHASE 5 MULTI-SOURCE INTERPRETER & REVISION WORKFLOW) */}
          {activeSection === 'ai-bridge' && (
            <ProductionAiBridge
              activeProject={activeProject}
              onProjectCreated={async (proj) => {
                setActiveProject(proj);
                syncDraftFromProject(proj);
                await loadWorkspaceData();
                setActiveSection('video-studio');
              }}
              onProjectUpdated={async (proj) => {
                setActiveProject(proj);
                syncDraftFromProject(proj);
                await loadWorkspaceData();
              }}
              onRestoreVersion={handleRestoreVersion}
              onNotify={showToast}
            />
          )}

          {/* 8B. CLAUDE DESKTOP-STYLE DEVELOPER MODE & UNIVERSAL AI AGENT WORKSPACE */}
          {activeSection === 'developer-mode' && (
            <DeveloperModeWorkspace
              activeProject={activeProject}
              onProjectUpdated={async (proj) => {
                setActiveProject(proj);
                syncDraftFromProject(proj);
                await loadWorkspaceData();
              }}
              onRestoreVersion={handleRestoreVersion}
              onNotify={showToast}
            />
          )}

          {/* 9. RENDER & VERSION HISTORY */}
          {activeSection === 'render-history' && (
            <ActiveProjectGate
              activeProject={activeProject}
              loading={loadingProject}
              onGoToProjects={() => setActiveSection('my-projects')}
            >
              {activeProject && (
                <div className="space-y-4">
                  {/* Exported Final Videos Catalog */}
                  {Array.isArray(activeProject.exportedVideos) &&
                    activeProject.exportedVideos.length > 0 && (
                      <div className="bg-[#12231D] border border-emerald-500/30 rounded-2xl p-4 sm:p-5 space-y-3">
                        <div>
                          <h2 className="text-sm font-bold text-[#F4F8F5]">
                            Exported Final Videos ({activeProject.exportedVideos.length})
                          </h2>
                          <p className="text-xs text-[#A2B5AA]">
                            Final MP4/WebM renders linked permanently to Project ID{' '}
                            <code className="font-mono text-emerald-300">
                              {activeProject.projectId}
                            </code>
                          </p>
                        </div>
                        <div className="divide-y divide-[#19352A]">
                          {activeProject.exportedVideos.map((exp) => (
                            <div
                              key={exp.exportId}
                              className="py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs"
                            >
                              <div>
                                <div className="font-semibold text-[#F4F8F5]">
                                  {exp.format.toUpperCase()} · {exp.width}×{exp.height} @ {exp.fps}fps
                                  (v{exp.versionNumber})
                                </div>
                                <div className="text-[11px] text-[#A2B5AA] font-mono">
                                  Job: {exp.jobId} · {formatDurationMs(exp.durationMs)} ·{' '}
                                  {Math.round((exp.sizeBytes || 0) / 1024)} KB ·{' '}
                                  {formatDateTime(exp.createdAt)}
                                </div>
                              </div>
                              <a
                                href={exp.downloadUrl}
                                download
                                className="px-3 py-1.5 rounded-lg bg-[#16A36A] hover:bg-[#16A36A]/90 text-xs font-semibold text-[#F4F8F5] inline-flex items-center gap-1.5"
                              >
                                <Download className="w-3.5 h-3.5" />
                                <span>Download Video</span>
                              </a>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                  {/* Version Comparison Report Panel */}
                  {comparisonReport && (
                    <div className="bg-[#12231D] border border-[#16A36A]/50 rounded-2xl p-4 sm:p-5 space-y-3 text-xs">
                      <div className="flex items-center justify-between">
                        <div>
                          <h3 className="text-sm font-bold text-[#42D9A0]">
                            Version Comparison: v{comparisonReport.fromVersionNumber} vs Current v
                            {comparisonReport.toVersionNumber}
                          </h3>
                          <p className="text-[11px] text-[#A2B5AA]">
                            Comparing &ldquo;{comparisonReport.fromMessage}&rdquo; against active
                            workspace
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => setComparisonReport(null)}
                          className="p-1 rounded bg-[#0B1512] text-[#A2B5AA] hover:text-[#F4F8F5]"
                        >
                          <X className="w-4 h-4" />
                        </button>
                      </div>

                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                        <div className="rounded-lg bg-[#0B1512] p-2.5 border border-[#19352A]">
                          <div className="text-[10px] text-[#A2B5AA]">Modified Scenes</div>
                          <div className="text-sm font-bold text-amber-300">
                            {comparisonReport.modifiedScenes.length}
                          </div>
                        </div>
                        <div className="rounded-lg bg-[#0B1512] p-2.5 border border-[#19352A]">
                          <div className="text-[10px] text-[#A2B5AA]">Preserved Unchanged</div>
                          <div className="text-sm font-bold text-emerald-300">
                            {comparisonReport.preservedScenes.length}
                          </div>
                        </div>
                        <div className="rounded-lg bg-[#0B1512] p-2.5 border border-[#19352A]">
                          <div className="text-[10px] text-[#A2B5AA]">Duration Delta</div>
                          <div className="text-sm font-bold text-[#F4F8F5]">
                            {comparisonReport.totalDurationDeltaMs >= 0 ? '+' : ''}
                            {comparisonReport.totalDurationDeltaMs}ms
                          </div>
                        </div>
                        <div className="rounded-lg bg-[#0B1512] p-2.5 border border-[#19352A]">
                          <div className="text-[10px] text-[#A2B5AA]">Added / Removed</div>
                          <div className="text-sm font-bold text-[#F4F8F5]">
                            +{comparisonReport.addedScenes.length} / -
                            {comparisonReport.removedScenes.length}
                          </div>
                        </div>
                      </div>

                      {comparisonReport.modifiedScenes.length > 0 && (
                        <div className="space-y-1.5">
                          <div className="font-semibold text-[#F4F8F5]">Modified Scenes Detail:</div>
                          {comparisonReport.modifiedScenes.map((ms) => (
                            <div
                              key={ms.sceneId}
                              className="rounded bg-[#0B1512] p-2 border border-amber-500/30"
                            >
                              <span className="font-bold text-amber-300">{ms.title}</span> (
                              {ms.sceneId}): {ms.changes.join(' · ')}
                            </div>
                          ))}
                        </div>
                      )}

                      {comparisonReport.preservedScenes.length > 0 && (
                        <div className="text-[#A2B5AA]">
                          Preserved Unchanged Scenes:{' '}
                          <span className="text-emerald-300">
                            {comparisonReport.preservedScenes.map((s) => s.title).join(', ')}
                          </span>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Version Snapshots List */}
                  <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 sm:p-5 space-y-4">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <h2 className="text-sm font-bold text-[#F4F8F5]">
                          Version Snapshots ({activeProject.versions.length})
                        </h2>
                        <p className="text-xs text-[#A2B5AA]">
                          Compare any snapshot with the current workspace or restore a previous
                          version cleanly.
                        </p>
                      </div>
                    </div>

                    <div className="divide-y divide-[#19352A]">
                      {activeProject.versions.map((ver) => (
                        <div
                          key={ver.versionId}
                          className="py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs"
                        >
                          <div className="min-w-0">
                            <div className="font-semibold text-[#F4F8F5] flex items-center gap-2">
                              <span className="font-mono tabular-nums text-[#42D9A0]">
                                v{ver.versionNumber}
                              </span>
                              {ver.category && (
                                <span className="rounded bg-[#19352A] px-1.5 py-0.5 text-[10px] font-mono text-emerald-300">
                                  {ver.category}
                                </span>
                              )}
                              <span className="truncate">{ver.message}</span>
                            </div>
                            <div className="text-[11px] text-[#A2B5AA] font-mono tabular-nums">
                              {formatDateTime(ver.createdAt)}
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              disabled={loadingComparisonId === ver.versionId}
                              onClick={() => void handleCompareVersion(ver.versionId)}
                              className="px-2.5 py-1.5 rounded-lg bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs font-medium text-[#42D9A0] inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                            >
                              {loadingComparisonId === ver.versionId ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <Layers className="w-3.5 h-3.5" />
                              )}
                              <span>Compare</span>
                            </button>
                            <button
                              type="button"
                              disabled={savingProject}
                              onClick={() => void handleRestoreVersion(ver.versionId)}
                              className="px-3 py-1.5 rounded-lg bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs font-medium text-[#F4F8F5] inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-50"
                            >
                              <RotateCcw className="w-3.5 h-3.5 text-[#42D9A0]" />
                              <span>Restore</span>
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </ActiveProjectGate>
          )}

          {/* 10. STUDIO SETTINGS */}
          {activeSection === 'studio-settings' && (
            <div className="space-y-4">
              <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 sm:p-5 space-y-4">
                <div>
                  <h2 className="text-sm font-bold text-[#F4F8F5]">Studio Preferences</h2>
                  <p className="text-xs text-[#A2B5AA]">
                    Default canvas dimensions, frame rate, language, and hybrid target for new projects.
                  </p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div>
                    <label className="block text-[11px] text-[#A2B5AA] mb-1">
                      Default Aspect Ratio
                    </label>
                    <select
                      value={studioSettings.defaultAspectRatio}
                      onChange={(e) =>
                        setStudioSettings({
                          ...studioSettings,
                          defaultAspectRatio: e.target.value as ProductionAspectRatio
                        })
                      }
                      className="w-full px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] text-[#F4F8F5]"
                    >
                      <option value="16:9">16:9 Landscape</option>
                      <option value="9:16">9:16 Vertical Shorts</option>
                      <option value="1:1">1:1 Square</option>
                      <option value="4:5">4:5 Portrait</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] text-[#A2B5AA] mb-1">Default FPS</label>
                    <select
                      value={studioSettings.defaultFps}
                      onChange={(e) =>
                        setStudioSettings({
                          ...studioSettings,
                          defaultFps: Number(e.target.value) as 24 | 30 | 60
                        })
                      }
                      className="w-full px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] text-[#F4F8F5]"
                    >
                      <option value={24}>24 FPS</option>
                      <option value={30}>30 FPS</option>
                      <option value={60}>60 FPS</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] text-[#A2B5AA] mb-1">
                      Preferred Language
                    </label>
                    <select
                      value={studioSettings.preferredLanguage}
                      onChange={(e) =>
                        setStudioSettings({
                          ...studioSettings,
                          preferredLanguage: e.target.value as 'bn' | 'en' | 'hi'
                        })
                      }
                      className="w-full px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] text-[#F4F8F5]"
                    >
                      <option value="bn">Bengali (বাংলা)</option>
                      <option value="en">English</option>
                      <option value="hi">Hindi (हिन्दी)</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] text-[#A2B5AA] mb-1">
                      Default Render Target
                    </label>
                    <select
                      value={studioSettings.defaultRenderTarget}
                      onChange={(e) =>
                        setStudioSettings({
                          ...studioSettings,
                          defaultRenderTarget: e.target.value as ProductionRenderTarget
                        })
                      }
                      className="w-full px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] text-[#F4F8F5]"
                    >
                      <option value="browser">Browser WebCodecs (Free)</option>
                      <option value="cloud">Free Cloud FFmpeg</option>
                      <option value="android">Android Device</option>
                      <option value="computer">Personal Computer</option>
                    </select>
                  </div>
                </div>

                <div className="flex justify-end pt-2 border-t border-[#19352A]">
                  <button
                    type="button"
                    onClick={() => void handleSaveStudioSettings(studioSettings)}
                    className="px-4 py-2 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 text-xs font-semibold text-[#F4F8F5] cursor-pointer"
                  >
                    Save Studio Settings
                  </button>
                </div>
              </div>
              <UsageReliabilityPanel onNotify={showToast} />
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

const ActiveProjectGate: React.FC<{
  activeProject: ProductionProject | null;
  loading: boolean;
  onGoToProjects: () => void;
  children: React.ReactNode;
}> = ({ activeProject, loading, onGoToProjects, children }) => {
  if (loading) {
    return (
      <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-8 flex items-center justify-center gap-2 text-xs text-[#A2B5AA]">
        <Loader2 className="w-4 h-4 animate-spin text-[#42D9A0]" />
        <span>Loading project workspace...</span>
      </div>
    );
  }
  if (!activeProject) {
    return (
      <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-6 sm:p-8 text-center space-y-3">
        <FileCode2 className="w-8 h-8 text-[#42D9A0] mx-auto" />
        <div className="text-sm font-bold text-[#F4F8F5]">No Project Selected</div>
        <p className="text-xs text-[#A2B5AA] max-w-md mx-auto">
          Select or create a Code-to-Video project from My Projects to edit code, inspect scenes, or manage version history.
        </p>
        <button
          type="button"
          onClick={onGoToProjects}
          className="px-4 py-2 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 text-xs font-semibold text-[#F4F8F5] cursor-pointer"
        >
          Open My Projects
        </button>
      </div>
    );
  }
  return <>{children}</>;
};
