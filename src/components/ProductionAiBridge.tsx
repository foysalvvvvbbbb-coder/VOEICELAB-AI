import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  Bot,
  Check,
  CheckCircle2,
  Eye,
  FileCode2,
  GitCompare,
  Layers,
  Loader2,
  RotateCcw,
  ShieldCheck,
  Upload,
  X
} from 'lucide-react';
import type {
  ProductionAiProviderAdapterInfo,
  ProductionAiProviderId,
  ProductionAiRevision,
  ProductionAiRevisionMode,
  ProductionAiRevisionPatch,
  ProductionAiSourceFormat,
  ProductionAspectRatio,
  ProductionInterpretedResult,
  ProductionMcpToolSpec,
  ProductionProject
} from '../types/productionStudio';
import { fetchApiJson } from '../utils/apiClient';

interface ProductionAiBridgeProps {
  activeProject: ProductionProject | null;
  onProjectCreated: (project: ProductionProject) => Promise<void>;
  onProjectUpdated: (project: ProductionProject) => Promise<void>;
  onRestoreVersion: (versionId: string) => Promise<void>;
  onNotify: (type: 'ok' | 'error', text: string) => void;
}

export const ProductionAiBridge: React.FC<ProductionAiBridgeProps> = ({
  activeProject,
  onProjectCreated,
  onProjectUpdated,
  onRestoreVersion,
  onNotify
}) => {
  const [bridgeMode, setBridgeMode] = useState<'import-new' | 'revision-patch'>(
    activeProject ? 'import-new' : 'import-new'
  );
  const [providers, setProviders] = useState<ProductionAiProviderAdapterInfo[]>([]);
  const [mcpTools, setMcpTools] = useState<ProductionMcpToolSpec[]>([]);
  const [showAdapterInfo, setShowAdapterInfo] = useState(false);

  // Import New Project state
  const [sourceFormat, setSourceFormat] = useState<ProductionAiSourceFormat>('auto');
  const [providerId, setProviderId] = useState<ProductionAiProviderId>('manual-bridge');
  const [importName, setImportName] = useState('');
  const [aspectRatio, setAspectRatio] = useState<ProductionAspectRatio>('16:9');
  const [fps, setFps] = useState<24 | 30 | 60>(30);
  const [rawInput, setRawInput] = useState('');
  const [htmlInput, setHtmlInput] = useState('');
  const [cssInput, setCssInput] = useState('');
  const [jsInput, setJsInput] = useState('');

  const [interpreting, setInterpreting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importingZip, setImportingZip] = useState(false);
  const [interpretPreview, setInterpretPreview] = useState<ProductionInterpretedResult | null>(
    null
  );

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const zipInputRef = useRef<HTMLInputElement | null>(null);

  // Revision Workflow state
  const [revMode, setRevMode] = useState<ProductionAiRevisionMode>('text-update');
  const [revSourceLabel, setRevSourceLabel] = useState('AI Revision');
  const [targetSceneId, setTargetSceneId] = useState('');
  const [targetLayerId, setTargetLayerId] = useState('');
  const [targetAssetId, setTargetAssetId] = useState('');
  const [patchTextValue, setPatchTextValue] = useState('');
  const [patchFontSize, setPatchFontSize] = useState<number>(64);
  const [patchTextColor, setPatchTextColor] = useState('#F4F8F5');
  const [patchAnimationName, setPatchAnimationName] = useState('kinetic-typography');
  const [patchJsonRaw, setPatchJsonRaw] = useState('');
  const [revisions, setRevisions] = useState<ProductionAiRevision[]>([]);
  const [loadingRevisions, setLoadingRevisions] = useState(false);
  const [submittingRevision, setSubmittingRevision] = useState(false);
  const [resolvingRevId, setResolvingRevId] = useState<string | null>(null);

  // Sync scene/layer selection defaults when activeProject changes
  useEffect(() => {
    if (!activeProject) return;
    const firstScene = activeProject.scenes[0];
    if (firstScene) {
      setTargetSceneId((prev) =>
        activeProject.scenes.some((s) => s.sceneId === prev) ? prev : firstScene.sceneId
      );
    }
  }, [activeProject]);

  const activeTargetScene = activeProject?.scenes.find((s) => s.sceneId === targetSceneId) || activeProject?.scenes[0];
  useEffect(() => {
    if (!activeTargetScene) return;
    if (!activeTargetScene.layers.some((l) => l.layerId === targetLayerId)) {
      const firstText = activeTargetScene.layers.find((l) => l.type === 'text');
      const fallback = firstText || activeTargetScene.layers[0];
      setTargetLayerId(fallback?.layerId || '');
      if (fallback?.type === 'text') {
        setPatchTextValue(String(fallback.props?.text || ''));
      }
    }
  }, [activeTargetScene, targetLayerId]);

  // Load AI Bridge provider adapters + MCP contract
  useEffect(() => {
    fetchApiJson<{
      providers: ProductionAiProviderAdapterInfo[];
      mcpTools: ProductionMcpToolSpec[];
    }>('/api/production-studio/ai-bridge/adapters')
      .then((res) => {
        if (Array.isArray(res?.providers)) setProviders(res.providers);
        if (Array.isArray(res?.mcpTools)) setMcpTools(res.mcpTools);
      })
      .catch(() => {});
  }, []);

  const loadRevisions = useCallback(async () => {
    if (!activeProject) {
      setRevisions([]);
      return;
    }
    setLoadingRevisions(true);
    try {
      const res = await fetchApiJson<{ revisions: ProductionAiRevision[] }>(
        `/api/production-studio/projects/${encodeURIComponent(activeProject.projectId)}/revisions`
      );
      setRevisions(Array.isArray(res?.revisions) ? res.revisions : []);
    } catch {
      setRevisions([]);
    } finally {
      setLoadingRevisions(false);
    }
  }, [activeProject]);

  useEffect(() => {
    void loadRevisions();
  }, [loadRevisions]);

  const buildInterpreterPayload = () => ({
    format: sourceFormat,
    providerId,
    name: importName.trim() || undefined,
    aspectRatio,
    fps,
    rawInput: sourceFormat === 'html-css-js' ? undefined : rawInput,
    htmlCode: sourceFormat === 'html-css-js' ? htmlInput || rawInput : undefined,
    cssCode: sourceFormat === 'html-css-js' ? cssInput : undefined,
    jsCode: sourceFormat === 'html-css-js' ? jsInput : undefined
  });

  const handleValidateAndInterpret = async () => {
    setInterpreting(true);
    try {
      const res = await fetchApiJson<{ interpreted: ProductionInterpretedResult }>(
        '/api/production-studio/ai-bridge/interpret',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(buildInterpreterPayload())
        }
      );
      setInterpretPreview(res.interpreted);
      if (res.interpreted.valid) {
        onNotify(
          'ok',
          `Validated as ${res.interpreted.detectedFormat} (${res.interpreted.sceneSummaries.length} scenes, ${res.interpreted.extractedLayerCount} layers).`
        );
      } else {
        onNotify(
          'error',
          res.interpreted.errors[0] || 'Validation reported errors.'
        );
      }
    } catch (err: any) {
      onNotify('error', err?.message || 'Interpretation failed.');
    } finally {
      setInterpreting(false);
    }
  };

  const handleImportProject = async () => {
    setImporting(true);
    try {
      const res = await fetchApiJson<{
        project: ProductionProject;
        interpreted: ProductionInterpretedResult;
      }>('/api/production-studio/ai-bridge/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildInterpreterPayload())
      });
      setInterpretPreview(res.interpreted);
      setRawInput('');
      setHtmlInput('');
      setCssInput('');
      setJsInput('');
      setImportName('');
      await onProjectCreated(res.project);
      onNotify('ok', `Imported editable project "${res.project.name}".`);
    } catch (err: any) {
      onNotify('error', err?.message || 'AI Bridge import failed.');
    } finally {
      setImporting(false);
    }
  };

  const handleZipSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setImportingZip(true);
    try {
      const formData = new FormData();
      formData.append('archive', file);
      if (importName.trim()) {
        formData.append('overrideName', importName.trim());
      }
      const res = await fetchApiJson<{ project: ProductionProject }>(
        '/api/production-studio/projects/import/zip',
        {
          method: 'POST',
          body: formData
        }
      );
      await onProjectCreated(res.project);
      onNotify('ok', `Imported ZIP bundle "${res.project.name}".`);
    } catch (err: any) {
      onNotify('error', err?.message || 'ZIP bundle import failed.');
    } finally {
      setImportingZip(false);
    }
  };

  const handleCodeFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const lower = file.name.toLowerCase();
      if (!importName.trim()) {
        setImportName(file.name.replace(/\.(json|tsx|jsx|html|svg|srt|vtt|js|ts)$/i, ''));
      }
      if (lower.endsWith('.html')) {
        setSourceFormat('html-css-js');
        setHtmlInput(text);
      } else if (lower.endsWith('.tsx') || lower.endsWith('.jsx')) {
        setSourceFormat('react-tsx');
        setRawInput(text);
      } else if (lower.endsWith('.svg')) {
        setSourceFormat('svg-graphic');
        setRawInput(text);
      } else if (lower.endsWith('.srt') || lower.endsWith('.vtt')) {
        setSourceFormat('srt-subtitle');
        setRawInput(text);
      } else if (lower.endsWith('.json')) {
        setSourceFormat('manifest-json');
        setRawInput(text);
      } else {
        setSourceFormat('auto');
        setRawInput(text);
      }
      setInterpretPreview(null);
    } catch {
      onNotify('error', 'Failed to read selected file.');
    }
  };

  const handleProposeRevision = async () => {
    if (!activeProject) return;
    let patch: ProductionAiRevisionPatch;

    if (patchJsonRaw.trim()) {
      try {
        const parsed = JSON.parse(patchJsonRaw.trim());
        patch = parsed.patch ? parsed.patch : parsed;
      } catch (err: any) {
        onNotify('error', `Invalid patch JSON: ${err?.message || 'Syntax error'}`);
        return;
      }
    } else if (revMode === 'text-update') {
      if (!patchTextValue.trim()) {
        onNotify('error', 'Enter replacement headline/text content.');
        return;
      }
      patch = {
        mode: 'text-update',
        targetSceneId,
        targetLayerId,
        textPatch: {
          text: patchTextValue,
          fontSize: patchFontSize,
          color: patchTextColor
        }
      };
    } else if (revMode === 'animation-update') {
      patch = {
        mode: 'animation-update',
        targetSceneId,
        targetLayerId,
        animationPatch: {
          animation: patchAnimationName
        }
      };
    } else if (revMode === 'asset-replace') {
      patch = {
        mode: 'asset-replace',
        targetAssetId: targetAssetId.trim() || 'svg_1',
        codePatch: rawInput.trim().startsWith('<svg') ? { svgMarkup: rawInput.trim() } : undefined
      };
    } else {
      onNotify(
        'error',
        'Paste a valid Scene/Layer/Code JSON Patch in the patch editor below.'
      );
      return;
    }

    setSubmittingRevision(true);
    try {
      await fetchApiJson<{ revision: ProductionAiRevision }>(
        `/api/production-studio/projects/${encodeURIComponent(
          activeProject.projectId
        )}/revisions/preview`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sourceLabel: revSourceLabel.trim() || 'AI Revision',
            providerId,
            patch
          })
        }
      );
      await loadRevisions();
      onNotify('ok', 'Revision change preview generated. Review and Accept or Reject below.');
    } catch (err: any) {
      onNotify('error', err?.message || 'Failed to generate revision preview.');
    } finally {
      setSubmittingRevision(false);
    }
  };

  const handleAcceptRevision = async (revisionId: string) => {
    if (!activeProject) return;
    setResolvingRevId(revisionId);
    try {
      const res = await fetchApiJson<{
        project: ProductionProject;
        revision: ProductionAiRevision;
      }>(
        `/api/production-studio/projects/${encodeURIComponent(
          activeProject.projectId
        )}/revisions/${encodeURIComponent(revisionId)}/accept`,
        { method: 'POST' }
      );
      await onProjectUpdated(res.project);
      await loadRevisions();
      onNotify(
        'ok',
        `Revision applied (v${res.revision.appliedVersionNumber}). Backup saved at v${res.revision.preApplyVersionNumber}.`
      );
    } catch (err: any) {
      onNotify('error', err?.message || 'Failed to apply revision.');
    } finally {
      setResolvingRevId(null);
    }
  };

  const handleRejectRevision = async (revisionId: string) => {
    if (!activeProject) return;
    setResolvingRevId(revisionId);
    try {
      await fetchApiJson(
        `/api/production-studio/projects/${encodeURIComponent(
          activeProject.projectId
        )}/revisions/${encodeURIComponent(revisionId)}/reject`,
        { method: 'POST' }
      );
      await loadRevisions();
      onNotify('ok', 'Revision rejected. Project remains unchanged.');
    } catch (err: any) {
      onNotify('error', err?.message || 'Failed to reject revision.');
    } finally {
      setResolvingRevId(null);
    }
  };

  const selectedProvider = providers.find((p) => p.id === providerId);

  return (
    <div className="space-y-4">
      <input
        ref={fileInputRef}
        type="file"
        accept=".json,.tsx,.jsx,.html,.svg,.srt,.vtt,.js,.ts"
        className="hidden"
        onChange={handleCodeFileSelected}
      />
      <input
        ref={zipInputRef}
        type="file"
        accept=".zip,application/zip"
        className="hidden"
        onChange={handleZipSelected}
      />

      {/* Header + Mode Switcher */}
      <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 sm:p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-bold text-[#F4F8F5] flex items-center gap-2">
              <Bot className="w-4 h-4 text-[#42D9A0]" />
              <span>AI Bridge &amp; Code-to-Video Interpreter</span>
            </h2>
            <p className="text-xs text-[#A2B5AA] mt-0.5">
              Import AI-generated JSON, ZIP bundles, HTML/CSS/JS, React/TSX, SVG, or SRT — or apply targeted AI Revisions with Diff Preview &amp; Auto Rollback.
            </p>
          </div>

          <div className="flex items-center gap-2 flex-wrap shrink-0">
            <button
              type="button"
              onClick={() => setBridgeMode('import-new')}
              className={`min-h-[42px] px-3.5 py-2 rounded-xl text-xs font-semibold whitespace-nowrap cursor-pointer ${
                bridgeMode === 'import-new'
                  ? 'bg-[#16A36A] text-[#F4F8F5]'
                  : 'bg-[#0B1512] border border-[#19352A] text-[#A2B5AA] hover:text-[#F4F8F5]'
              }`}
            >
              Import AI Project
            </button>
            <button
              type="button"
              onClick={() => setBridgeMode('revision-patch')}
              className={`min-h-[42px] px-3.5 py-2 rounded-xl text-xs font-semibold whitespace-nowrap cursor-pointer ${
                bridgeMode === 'revision-patch'
                  ? 'bg-[#16A36A] text-[#F4F8F5]'
                  : 'bg-[#0B1512] border border-[#19352A] text-[#A2B5AA] hover:text-[#F4F8F5]'
              }`}
            >
              AI Revision Patch ({revisions.filter((r) => r.status === 'pending').length})
            </button>
          </div>
        </div>

        {/* Provider & MCP Bar */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 bg-[#0B1512] border border-[#19352A] rounded-xl px-3 py-2.5 text-xs">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[#A2B5AA]">Source Adapter:</span>
            <select
              value={providerId}
              onChange={(e) => setProviderId(e.target.value as ProductionAiProviderId)}
              className="min-h-[38px] px-2.5 py-1 rounded-lg bg-[#12231D] border border-[#19352A] text-xs text-[#F4F8F5]"
            >
              {providers.length > 0 ? (
                providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))
              ) : (
                <option value="manual-bridge">Direct Code / JSON / ZIP Bridge (Free)</option>
              )}
            </select>
          </div>

          <button
            type="button"
            onClick={() => setShowAdapterInfo((v) => !v)}
            className="min-h-[38px] px-3 py-1 rounded-lg bg-[#12231D] hover:bg-[#19352A] border border-[#19352A] text-xs text-[#42D9A0] whitespace-nowrap cursor-pointer self-start sm:self-auto"
          >
            {showAdapterInfo ? 'Hide Adapter & MCP Contract' : 'Provider & MCP Contract'}
          </button>
        </div>

        {selectedProvider && (
          <div className="text-[11px] text-[#A2B5AA] px-1">
            {selectedProvider.notes}
          </div>
        )}

        {showAdapterInfo && (
          <div className="bg-[#0B1512] border border-[#19352A] rounded-xl p-3.5 space-y-3 text-xs">
            <div className="font-semibold text-[#F4F8F5]">
              Provider-Independent &amp; Modular MCP Endpoints
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
              {mcpTools.map((tool) => (
                <div
                  key={tool.toolName}
                  className="bg-[#12231D] border border-[#19352A] rounded-lg p-2.5 space-y-1"
                >
                  <div className="font-mono text-[#42D9A0] font-semibold">
                    {tool.method} {tool.endpoint}
                  </div>
                  <div className="text-[11px] text-[#A2B5AA]">{tool.description}</div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* MODE 1: MULTI-SOURCE AI IMPORT */}
      {bridgeMode === 'import-new' && (
        <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 sm:p-5 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
            <div>
              <label className="block text-[11px] text-[#A2B5AA] mb-1">Input Format</label>
              <select
                value={sourceFormat}
                onChange={(e) => {
                  setSourceFormat(e.target.value as ProductionAiSourceFormat);
                  setInterpretPreview(null);
                }}
                className="w-full min-h-[42px] px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] text-[#F4F8F5]"
              >
                <option value="auto">Auto-Detect Input</option>
                <option value="manifest-json">JSON Project Manifest</option>
                <option value="react-tsx">React / TSX Scene</option>
                <option value="html-css-js">HTML / CSS / JS Bundle</option>
                <option value="svg-graphic">SVG Vector Graphic</option>
                <option value="srt-subtitle">SRT Subtitle Track</option>
                <option value="scene-json">Scenes JSON Array</option>
              </select>
            </div>

            <div>
              <label className="block text-[11px] text-[#A2B5AA] mb-1">Project Name</label>
              <input
                type="text"
                value={importName}
                onChange={(e) => setImportName(e.target.value)}
                placeholder="Optional project title"
                className="w-full min-h-[42px] px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] text-[#F4F8F5]"
              />
            </div>

            <div>
              <label className="block text-[11px] text-[#A2B5AA] mb-1">Aspect Ratio</label>
              <select
                value={aspectRatio}
                onChange={(e) => setAspectRatio(e.target.value as ProductionAspectRatio)}
                className="w-full min-h-[42px] px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] text-[#F4F8F5]"
              >
                <option value="16:9">16:9 (1920×1080)</option>
                <option value="9:16">9:16 (1080×1920)</option>
                <option value="1:1">1:1 (1080×1080)</option>
                <option value="4:5">4:5 (1080×1350)</option>
              </select>
            </div>

            <div>
              <label className="block text-[11px] text-[#A2B5AA] mb-1">Frame Rate</label>
              <select
                value={fps}
                onChange={(e) => setFps(Number(e.target.value) as 24 | 30 | 60)}
                className="w-full min-h-[42px] px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] font-mono text-[#F4F8F5]"
              >
                <option value={24}>24 FPS</option>
                <option value={30}>30 FPS</option>
                <option value={60}>60 FPS</option>
              </select>
            </div>
          </div>

          {/* File & ZIP Quick Upload Row */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="min-h-[42px] px-3.5 py-2 rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs font-medium text-[#F4F8F5] inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5 text-[#42D9A0]" />
              <span>Load Code / JSON / SVG / SRT File</span>
            </button>

            <button
              type="button"
              disabled={importingZip}
              onClick={() => zipInputRef.current?.click()}
              className="min-h-[42px] px-3.5 py-2 rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs font-medium text-[#F4F8F5] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {importingZip ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[#42D9A0]" />
              ) : (
                <Archive className="w-3.5 h-3.5 text-[#42D9A0]" />
              )}
              <span>Upload AI ZIP Bundle</span>
            </button>
          </div>

          {sourceFormat === 'html-css-js' ? (
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
              <div>
                <label className="block text-[11px] font-mono text-[#42D9A0] mb-1">
                  index.html
                </label>
                <textarea
                  rows={8}
                  spellCheck={false}
                  value={htmlInput}
                  onChange={(e) => {
                    setHtmlInput(e.target.value);
                    setInterpretPreview(null);
                  }}
                  placeholder='<div class="stage"><h1>বাংলা শিরোনাম</h1></div>'
                  className="w-full p-3 rounded-xl bg-[#0B1512] border border-[#19352A] text-xs font-mono text-[#F4F8F5]"
                />
              </div>
              <div>
                <label className="block text-[11px] font-mono text-[#42D9A0] mb-1">
                  styles.css
                </label>
                <textarea
                  rows={8}
                  spellCheck={false}
                  value={cssInput}
                  onChange={(e) => {
                    setCssInput(e.target.value);
                    setInterpretPreview(null);
                  }}
                  placeholder=".stage { background: #0B1512; color: #F4F8F5; }"
                  className="w-full p-3 rounded-xl bg-[#0B1512] border border-[#19352A] text-xs font-mono text-[#F4F8F5]"
                />
              </div>
              <div>
                <label className="block text-[11px] font-mono text-[#42D9A0] mb-1">
                  script.js (onFrame hook)
                </label>
                <textarea
                  rows={8}
                  spellCheck={false}
                  value={jsInput}
                  onChange={(e) => {
                    setJsInput(e.target.value);
                    setInterpretPreview(null);
                  }}
                  placeholder="export function onFrame({ frame, fps }) { return { frame }; }"
                  className="w-full p-3 rounded-xl bg-[#0B1512] border border-[#19352A] text-xs font-mono text-[#F4F8F5]"
                />
              </div>
            </div>
          ) : (
            <textarea
              rows={10}
              spellCheck={false}
              value={rawInput}
              onChange={(e) => {
                setRawInput(e.target.value);
                setInterpretPreview(null);
              }}
              placeholder="Paste AI-generated JSON Manifest, React/TSX MainComposition, HTML/CSS/JS, SVG markup, or SRT subtitle text here..."
              className="w-full p-3.5 rounded-xl bg-[#0B1512] border border-[#19352A] focus:border-[#16A36A] outline-none text-xs font-mono text-[#F4F8F5] leading-relaxed"
            />
          )}

          {/* Interpret Preview Report */}
          {interpretPreview && (
            <div
              className={`rounded-xl border p-3.5 space-y-2 text-xs ${
                interpretPreview.valid
                  ? 'bg-[#0B1512] border-[#16A36A]/60'
                  : 'bg-red-950/40 border-red-700/60'
              }`}
            >
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2 font-semibold">
                  {interpretPreview.valid ? (
                    <CheckCircle2 className="w-4 h-4 text-[#42D9A0]" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 text-red-400" />
                  )}
                  <span className="text-[#F4F8F5]">
                    {interpretPreview.valid
                      ? `Ready to Import · Format: ${interpretPreview.detectedFormat} · Entry: ${interpretPreview.entryMode}`
                      : `Validation Failed (${interpretPreview.errors.length} error)`}
                  </span>
                </div>
                <span className="font-mono tabular-nums text-[11px] text-[#A2B5AA]">
                  {interpretPreview.sceneSummaries.length} Scene(s) ·{' '}
                  {interpretPreview.extractedLayerCount} Editable Layer(s)
                </span>
              </div>

              {interpretPreview.errors.length > 0 && (
                <div className="space-y-1 font-mono text-[11px] text-red-200">
                  {interpretPreview.errors.map((err, i) => (
                    <div key={i}>• {err}</div>
                  ))}
                </div>
              )}

              {interpretPreview.warnings.length > 0 && (
                <div className="space-y-1 text-[11px] text-amber-200">
                  {interpretPreview.warnings.map((w, i) => (
                    <div key={i}>Note: {w}</div>
                  ))}
                </div>
              )}

              {interpretPreview.sceneSummaries.length > 0 && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                  {interpretPreview.sceneSummaries.map((sc) => (
                    <div
                      key={sc.sceneId}
                      className="bg-[#12231D] border border-[#19352A] rounded-lg px-3 py-2 flex items-center justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <div className="font-medium text-[#F4F8F5] truncate">{sc.title}</div>
                        <div className="text-[11px] text-[#A2B5AA] font-mono">
                          {sc.layerCount} layers ({sc.layerTypes.join(', ')})
                        </div>
                      </div>
                      <span className="font-mono tabular-nums text-[11px] text-[#42D9A0] shrink-0">
                        {(sc.durationMs / 1000).toFixed(1)}s
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={interpreting}
              onClick={() => void handleValidateAndInterpret()}
              className="min-h-[44px] px-4 py-2 rounded-xl bg-[#19352A] hover:bg-[#16A36A]/30 border border-[#16A36A]/50 text-xs font-semibold text-[#F4F8F5] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {interpreting ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <ShieldCheck className="w-3.5 h-3.5 text-[#42D9A0]" />
              )}
              <span>Validate &amp; Interpret Preview</span>
            </button>

            <button
              type="button"
              disabled={importing}
              onClick={() => void handleImportProject()}
              className="min-h-[44px] px-4 py-2 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 text-xs font-semibold text-[#F4F8F5] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {importing ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <FileCode2 className="w-3.5 h-3.5" />
              )}
              <span>Import Editable Project</span>
            </button>
          </div>
        </div>
      )}

      {/* MODE 2: AI REVISION WORKFLOW (TARGETED PATCH + DIFF PREVIEW + ACCEPT/REJECT + ROLLBACK) */}
      {bridgeMode === 'revision-patch' && (
        <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 sm:p-5 space-y-4">
          {!activeProject ? (
            <div className="text-xs text-[#A2B5AA] py-6 text-center">
              Open or import a project first to apply targeted Scene, Layer, Text, Animation, or Code AI Revisions.
            </div>
          ) : (
            <>
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2 border-b border-[#19352A]">
                <div className="text-xs">
                  <span className="text-[#A2B5AA]">Active Target Project: </span>
                  <span className="font-semibold text-[#F4F8F5]">{activeProject.name}</span>
                  <span className="font-mono text-[#42D9A0] ml-2">
                    v{activeProject.currentVersionNumber}
                  </span>
                </div>
                <div className="text-[11px] text-[#A2B5AA]">
                  Untouched scenes, layers, audio &amp; subtitles remain preserved.
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                <div>
                  <label className="block text-[11px] text-[#A2B5AA] mb-1">Revision Type</label>
                  <select
                    value={revMode}
                    onChange={(e) => setRevMode(e.target.value as ProductionAiRevisionMode)}
                    className="w-full min-h-[42px] px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] text-[#F4F8F5]"
                  >
                    <option value="text-update">Text / Typography Update</option>
                    <option value="animation-update">Animation Update</option>
                    <option value="asset-replace">Asset / SVG Replacement</option>
                    <option value="scene-patch">Scene Patch (JSON)</option>
                    <option value="layer-patch">Layer Patch (JSON)</option>
                    <option value="code-update">Code Update (JSON)</option>
                    <option value="full-import">Full Refresh (JSON)</option>
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] text-[#A2B5AA] mb-1">Target Scene</label>
                  <select
                    value={targetSceneId}
                    onChange={(e) => setTargetSceneId(e.target.value)}
                    className="w-full min-h-[42px] px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] text-[#F4F8F5]"
                  >
                    {activeProject.scenes.map((sc, i) => (
                      <option key={sc.sceneId} value={sc.sceneId}>
                        Scene {i + 1}: {sc.title}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] text-[#A2B5AA] mb-1">Target Layer</label>
                  <select
                    value={targetLayerId}
                    onChange={(e) => setTargetLayerId(e.target.value)}
                    className="w-full min-h-[42px] px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] text-[#F4F8F5]"
                  >
                    {(activeTargetScene?.layers || []).map((ly) => (
                      <option key={ly.layerId} value={ly.layerId}>
                        {ly.name} ({ly.type})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {revMode === 'text-update' && !patchJsonRaw.trim() && (
                <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs">
                  <div className="sm:col-span-2">
                    <label className="block text-[11px] text-[#A2B5AA] mb-1">
                      Updated Layer Text
                    </label>
                    <input
                      type="text"
                      value={patchTextValue}
                      onChange={(e) => setPatchTextValue(e.target.value)}
                      placeholder="নতুন বাংলা বা ইংরেজি শিরোনাম লিখুন"
                      className="w-full min-h-[42px] px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] text-[#F4F8F5]"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-[#A2B5AA] mb-1">Font Size (px)</label>
                    <input
                      type="number"
                      min={16}
                      max={180}
                      value={patchFontSize}
                      onChange={(e) => setPatchFontSize(Number(e.target.value) || 64)}
                      className="w-full min-h-[42px] px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] font-mono text-[#F4F8F5]"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-[#A2B5AA] mb-1">Text Color</label>
                    <input
                      type="text"
                      value={patchTextColor}
                      onChange={(e) => setPatchTextColor(e.target.value)}
                      className="w-full min-h-[42px] px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] font-mono text-[#F4F8F5]"
                    />
                  </div>
                </div>
              )}

              {revMode === 'animation-update' && !patchJsonRaw.trim() && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div>
                    <label className="block text-[11px] text-[#A2B5AA] mb-1">
                      Animation Preset
                    </label>
                    <select
                      value={patchAnimationName}
                      onChange={(e) => setPatchAnimationName(e.target.value)}
                      className="w-full min-h-[42px] px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] text-[#F4F8F5]"
                    >
                      <option value="kinetic-typography">Kinetic Typography</option>
                      <option value="typewriter">Typewriter Reveal</option>
                      <option value="fade-in">Smooth Fade In</option>
                      <option value="slide-up">Slide Up</option>
                      <option value="scale-in">Spring Scale In</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] text-[#A2B5AA] mb-1">Revision Note</label>
                    <input
                      type="text"
                      value={revSourceLabel}
                      onChange={(e) => setRevSourceLabel(e.target.value)}
                      className="w-full min-h-[42px] px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] text-[#F4F8F5]"
                    />
                  </div>
                </div>
              )}

              {revMode === 'asset-replace' && !patchJsonRaw.trim() && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div>
                    <label className="block text-[11px] text-[#A2B5AA] mb-1">
                      Target Asset / SVG ID
                    </label>
                    <input
                      type="text"
                      value={targetAssetId}
                      onChange={(e) => setTargetAssetId(e.target.value)}
                      placeholder="e.g. svg_studio_emblem"
                      className="w-full min-h-[42px] px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] font-mono text-[#F4F8F5]"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-[#A2B5AA] mb-1">
                      Replacement SVG Markup (optional)
                    </label>
                    <input
                      type="text"
                      value={rawInput}
                      onChange={(e) => setRawInput(e.target.value)}
                      placeholder="<svg ...>...</svg>"
                      className="w-full min-h-[42px] px-3 py-2 rounded-lg bg-[#0B1512] border border-[#19352A] font-mono text-[#F4F8F5]"
                    />
                  </div>
                </div>
              )}

              <div>
                <label className="block text-[11px] text-[#A2B5AA] mb-1">
                  Advanced AI Revision JSON Patch (optional override for Scene / Layer / Code patches)
                </label>
                <textarea
                  rows={5}
                  spellCheck={false}
                  value={patchJsonRaw}
                  onChange={(e) => setPatchJsonRaw(e.target.value)}
                  placeholder='{"mode":"layer-patch","targetSceneId":"scene_intro","targetLayerId":"layer_title_1","layerPatch":{"x":120,"props":{"text":"Updated Title"}}}'
                  className="w-full p-3 rounded-xl bg-[#0B1512] border border-[#19352A] text-xs font-mono text-[#F4F8F5]"
                />
              </div>

              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={submittingRevision}
                  onClick={() => void handleProposeRevision()}
                  className="min-h-[44px] px-4 py-2 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 text-xs font-semibold text-[#F4F8F5] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  {submittingRevision ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <GitCompare className="w-3.5 h-3.5" />
                  )}
                  <span>Generate Change Preview</span>
                </button>
              </div>

              {/* Pending & Resolved Revisions List */}
              <div className="pt-3 border-t border-[#19352A] space-y-2.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-[#F4F8F5] flex items-center gap-1.5">
                    <Layers className="w-3.5 h-3.5 text-[#42D9A0]" />
                    <span>Revision Proposals &amp; Change Previews ({revisions.length})</span>
                  </span>
                  {loadingRevisions && (
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-[#42D9A0]" />
                  )}
                </div>

                {revisions.length === 0 ? (
                  <div className="text-xs text-[#A2B5AA] bg-[#0B1512] border border-[#19352A] rounded-xl p-4 text-center">
                    No AI revision proposals yet. Generate a change preview above before modifying your project.
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {revisions.map((rev) => {
                      const preApplyVer = rev.preApplyVersionNumber
                        ? activeProject.versions.find(
                            (v) => v.versionNumber === rev.preApplyVersionNumber
                          )
                        : undefined;
                      return (
                        <div
                          key={rev.revisionId}
                          className="bg-[#0B1512] border border-[#19352A] rounded-xl p-3.5 space-y-2.5 text-xs"
                        >
                          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                            <div className="min-w-0">
                              <div className="font-semibold text-[#F4F8F5] flex items-center gap-2 flex-wrap">
                                <span>{rev.sourceLabel}</span>
                                <span className="font-mono text-[11px] text-[#42D9A0]">
                                  [{rev.mode}]
                                </span>
                                <span
                                  className={`font-mono text-[11px] uppercase ${
                                    rev.status === 'accepted'
                                      ? 'text-[#42D9A0]'
                                      : rev.status === 'rejected'
                                      ? 'text-red-300'
                                      : 'text-amber-300'
                                  }`}
                                >
                                  {rev.status}
                                </span>
                              </div>
                              <div className="text-[11px] text-[#A2B5AA] mt-0.5">
                                {rev.providerLabel}
                              </div>
                            </div>

                            {rev.status === 'pending' && (
                              <div className="flex items-center gap-2 shrink-0">
                                <button
                                  type="button"
                                  disabled={resolvingRevId === rev.revisionId}
                                  onClick={() => void handleRejectRevision(rev.revisionId)}
                                  className="min-h-[38px] px-3 py-1.5 rounded-lg bg-[#12231D] hover:bg-red-950/60 border border-[#19352A] text-xs font-medium text-red-200 inline-flex items-center gap-1 cursor-pointer"
                                >
                                  <X className="w-3.5 h-3.5" />
                                  <span>Reject</span>
                                </button>
                                <button
                                  type="button"
                                  disabled={resolvingRevId === rev.revisionId}
                                  onClick={() => void handleAcceptRevision(rev.revisionId)}
                                  className="min-h-[38px] px-3 py-1.5 rounded-lg bg-[#16A36A] hover:bg-[#16A36A]/90 text-xs font-semibold text-[#F4F8F5] inline-flex items-center gap-1 cursor-pointer"
                                >
                                  <Check className="w-3.5 h-3.5" />
                                  <span>Accept &amp; Apply</span>
                                </button>
                              </div>
                            )}

                            {rev.status === 'accepted' && preApplyVer && (
                              <button
                                type="button"
                                onClick={() => void onRestoreVersion(preApplyVer.versionId)}
                                className="min-h-[38px] px-3 py-1.5 rounded-lg bg-[#12231D] hover:bg-[#19352A] border border-[#19352A] text-xs text-[#F4F8F5] inline-flex items-center gap-1 shrink-0 cursor-pointer"
                              >
                                <RotateCcw className="w-3.5 h-3.5 text-[#42D9A0]" />
                                <span>Rollback to v{preApplyVer.versionNumber}</span>
                              </button>
                            )}
                          </div>

                          {/* Diff Entries */}
                          <div className="space-y-1.5">
                            {rev.diffEntries.map((d, di) => (
                              <div
                                key={di}
                                className="bg-[#12231D] border border-[#19352A] rounded-lg px-3 py-2 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[11px]"
                              >
                                <div className="font-medium text-[#F4F8F5]">
                                  <span className="font-mono text-[#42D9A0] uppercase mr-1.5">
                                    {d.action}
                                  </span>
                                  {d.label}
                                </div>
                                <div className="font-mono text-[#A2B5AA] flex items-center gap-2 flex-wrap">
                                  <span className="line-through opacity-75">{d.beforeSummary}</span>
                                  <Eye className="w-3 h-3 text-[#42D9A0] shrink-0" />
                                  <span className="text-[#F4F8F5]">{d.afterSummary}</span>
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
};
