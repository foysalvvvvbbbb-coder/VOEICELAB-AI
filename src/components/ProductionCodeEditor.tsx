import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  CheckCircle2,
  Clapperboard,
  Code2,
  History,
  Paintbrush,
  RotateCcw,
  Save,
  ShieldCheck
} from 'lucide-react';
import type {
  ProductionCodeValidationReport,
  ProductionEntryMode,
  ProductionProject,
  ProductionScene
} from '../types/productionStudio';
import { fetchApiJson } from '../utils/apiClient';
import {
  buildCodeWithVisualSceneSyncComment,
  extractEditableScenesFromCode,
  validateProductionCodeBundle
} from '../utils/productionAiInterpreter';

export type CodeEditorTab = 'react' | 'html' | 'css' | 'js' | 'svg' | 'scenes';

interface ProductionCodeEditorProps {
  project: ProductionProject;
  codeTab: CodeEditorTab;
  onChangeCodeTab: (tab: CodeEditorTab) => void;
  draftEntryMode: ProductionEntryMode;
  onChangeEntryMode: (mode: ProductionEntryMode) => void;
  draftReactCode: string;
  draftHtmlCode: string;
  draftCssCode: string;
  draftJsCode: string;
  draftSvgCode: string;
  draftScenesJson: string;
  onChangeReactCode: (val: string) => void;
  onChangeHtmlCode: (val: string) => void;
  onChangeCssCode: (val: string) => void;
  onChangeJsCode: (val: string) => void;
  onChangeSvgCode: (val: string) => void;
  onChangeScenesJson: (val: string) => void;
  onApplySyncedScenes: (scenes: ProductionScene[], svgGraphics?: ProductionProject['svgGraphics']) => void;
  snapshotMessage: string;
  onChangeSnapshotMessage: (msg: string) => void;
  savingProject: boolean;
  onSaveProject: (createSnapshot: boolean) => Promise<void>;
  onRestoreVersion: (versionId: string) => Promise<void>;
  onOpenPreview: () => void;
  onOpenVisualEditor: () => void;
  onNotify: (type: 'ok' | 'error', text: string) => void;
}

const KEYWORD_SET = new Set([
  'import',
  'from',
  'export',
  'default',
  'const',
  'let',
  'var',
  'function',
  'return',
  'if',
  'else',
  'for',
  'while',
  'type',
  'interface',
  'typeof',
  'true',
  'false',
  'null',
  'undefined',
  'async',
  'await'
]);

/**
 * Pure React JSX syntax highlighter (zero dangerouslySetInnerHTML).
 * Highlights comments, strings, tags, numbers, and keywords cleanly.
 */
function renderHighlightedLine(lineText: string, mode: CodeEditorTab): React.ReactNode {
  if (!lineText) return '\u00A0';

  if (mode === 'scenes') {
    const tokens = lineText.split(/("(?:[^"\\]|\\.)*"|\b\d+(?:\.\d+)?\b|\btrue\b|\bfalse\b|\bnull\b)/g);
    return tokens.map((tok, idx) => {
      if (!tok) return null;
      if (tok.startsWith('"')) {
        const isKey = lineText.includes(`${tok}:`);
        return (
          <span key={idx} className={isKey ? 'text-[#42D9A0]' : 'text-amber-200'}>
            {tok}
          </span>
        );
      }
      if (/^\d/.test(tok)) {
        return (
          <span key={idx} className="text-cyan-300">
            {tok}
          </span>
        );
      }
      if (tok === 'true' || tok === 'false' || tok === 'null') {
        return (
          <span key={idx} className="text-purple-300">
            {tok}
          </span>
        );
      }
      return <span key={idx}>{tok}</span>;
    });
  }

  const trimmed = lineText.trimStart();
  if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
    return <span className="text-[#5F7A6E] italic">{lineText}</span>;
  }

  const tokenRegex =
    /(\/\/.*$|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`|<\/?[A-Za-z0-9_.-]+|\b[A-Za-z_][A-Za-z0-9_]*\b|\b\d+(?:\.\d+)?\b)/g;
  const parts: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;

  while ((match = tokenRegex.exec(lineText)) !== null) {
    if (match.index > lastIndex) {
      parts.push(lineText.slice(lastIndex, match.index));
    }
    const tok = match[0];
    if (tok.startsWith('//')) {
      parts.push(
        <span key={keyIdx++} className="text-[#5F7A6E] italic">
          {tok}
        </span>
      );
    } else if (tok.startsWith("'") || tok.startsWith('"') || tok.startsWith('`')) {
      parts.push(
        <span key={keyIdx++} className="text-amber-200">
          {tok}
        </span>
      );
    } else if (tok.startsWith('<')) {
      parts.push(
        <span key={keyIdx++} className="text-sky-300">
          {tok}
        </span>
      );
    } else if (/^\d/.test(tok)) {
      parts.push(
        <span key={keyIdx++} className="text-cyan-300">
          {tok}
        </span>
      );
    } else if (KEYWORD_SET.has(tok)) {
      parts.push(
        <span key={keyIdx++} className="text-[#42D9A0] font-semibold">
          {tok}
        </span>
      );
    } else {
      parts.push(tok);
    }
    lastIndex = match.index + tok.length;
  }
  if (lastIndex < lineText.length) {
    parts.push(lineText.slice(lastIndex));
  }
  return parts;
}

export const ProductionCodeEditor: React.FC<ProductionCodeEditorProps> = ({
  project,
  codeTab,
  onChangeCodeTab,
  draftEntryMode,
  onChangeEntryMode,
  draftReactCode,
  draftHtmlCode,
  draftCssCode,
  draftJsCode,
  draftSvgCode,
  draftScenesJson,
  onChangeReactCode,
  onChangeHtmlCode,
  onChangeCssCode,
  onChangeJsCode,
  onChangeSvgCode,
  onChangeScenesJson,
  onApplySyncedScenes,
  snapshotMessage,
  onChangeSnapshotMessage,
  savingProject,
  onSaveProject,
  onRestoreVersion,
  onOpenPreview,
  onOpenVisualEditor,
  onNotify
}) => {
  const [selectedSceneId, setSelectedSceneId] = useState<string>('all');
  const [validationReport, setValidationReport] = useState<ProductionCodeValidationReport | null>(
    null
  );
  const [validatingServer, setValidatingServer] = useState(false);
  const [showVersionDrawer, setShowVersionDrawer] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const highlightPreRef = useRef<HTMLPreElement | null>(null);
  const lineGutterRef = useRef<HTMLDivElement | null>(null);

  const parsedScenes = useMemo<ProductionScene[]>(() => {
    try {
      const parsed = JSON.parse(draftScenesJson || '[]');
      return Array.isArray(parsed) ? (parsed as ProductionScene[]) : project.scenes;
    } catch {
      return project.scenes;
    }
  }, [draftScenesJson, project.scenes]);

  // Real-time debounced client-side Sucrase + security validation
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const rep = validateProductionCodeBundle({
        entryMode: draftEntryMode,
        reactCode: draftReactCode,
        htmlCode: draftHtmlCode,
        cssCode: draftCssCode,
        jsCode: draftJsCode,
        svgMarkup: draftSvgCode,
        scenesJson: draftScenesJson,
        reactComponents: project.reactComponents
      });
      setValidationReport(rep);
    }, 220);
    return () => window.clearTimeout(timer);
  }, [
    draftEntryMode,
    draftReactCode,
    draftHtmlCode,
    draftCssCode,
    draftJsCode,
    draftSvgCode,
    draftScenesJson,
    project.reactComponents
  ]);

  const activeEditorValue = useMemo(() => {
    if (codeTab === 'react') return draftReactCode;
    if (codeTab === 'html') return draftHtmlCode;
    if (codeTab === 'css') return draftCssCode;
    if (codeTab === 'js') return draftJsCode;
    if (codeTab === 'svg') return draftSvgCode;
    if (selectedSceneId !== 'all') {
      const focused = parsedScenes.find((s) => s.sceneId === selectedSceneId);
      if (focused) return JSON.stringify(focused, null, 2);
    }
    return draftScenesJson;
  }, [
    codeTab,
    draftReactCode,
    draftHtmlCode,
    draftCssCode,
    draftJsCode,
    draftSvgCode,
    draftScenesJson,
    selectedSceneId,
    parsedScenes
  ]);

  const handleEditorTextChange = useCallback(
    (val: string) => {
      if (codeTab === 'react') onChangeReactCode(val);
      else if (codeTab === 'html') onChangeHtmlCode(val);
      else if (codeTab === 'css') onChangeCssCode(val);
      else if (codeTab === 'js') onChangeJsCode(val);
      else if (codeTab === 'svg') onChangeSvgCode(val);
      else if (selectedSceneId !== 'all') {
        try {
          const singleScene = JSON.parse(val) as ProductionScene;
          if (singleScene && typeof singleScene === 'object' && !Array.isArray(singleScene)) {
            const merged = parsedScenes.map((s) =>
              s.sceneId === selectedSceneId ? { ...singleScene, sceneId: selectedSceneId } : s
            );
            onChangeScenesJson(JSON.stringify(merged, null, 2));
            return;
          }
        } catch {
          // Wait until valid JSON before merging single scene back; switch to 'all' or show error
        }
        // Keep full draftScenesJson untouched unless valid single scene, or notify via scenes validation
      } else {
        onChangeScenesJson(val);
      }
    },
    [
      codeTab,
      selectedSceneId,
      parsedScenes,
      onChangeReactCode,
      onChangeHtmlCode,
      onChangeCssCode,
      onChangeJsCode,
      onChangeSvgCode,
      onChangeScenesJson
    ]
  );

  // Separate editable buffer when inspecting a single scene in scenes.json so typing partial JSON works cleanly
  const [singleSceneText, setSingleSceneText] = useState('');
  const [singleSceneParseErr, setSingleSceneParseErr] = useState<string | null>(null);
  useEffect(() => {
    if (codeTab === 'scenes' && selectedSceneId !== 'all') {
      const sc = parsedScenes.find((s) => s.sceneId === selectedSceneId);
      setSingleSceneText(sc ? JSON.stringify(sc, null, 2) : '');
      setSingleSceneParseErr(null);
    }
  }, [codeTab, selectedSceneId, project.projectId]);

  const displayedText =
    codeTab === 'scenes' && selectedSceneId !== 'all' ? singleSceneText : activeEditorValue;

  const lines = useMemo(() => displayedText.split('\n'), [displayedText]);

  const handleScrollSync = () => {
    const ta = textareaRef.current;
    if (!ta) return;
    if (highlightPreRef.current) {
      highlightPreRef.current.scrollTop = ta.scrollTop;
      highlightPreRef.current.scrollLeft = ta.scrollLeft;
    }
    if (lineGutterRef.current) {
      lineGutterRef.current.scrollTop = ta.scrollTop;
    }
  };

  const handleServerValidate = async () => {
    setValidatingServer(true);
    try {
      const res = await fetchApiJson<{ report: ProductionCodeValidationReport }>(
        `/api/production-studio/projects/${encodeURIComponent(project.projectId)}/code/validate`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            entryMode: draftEntryMode,
            reactCode: draftReactCode,
            htmlCode: draftHtmlCode,
            cssCode: draftCssCode,
            jsCode: draftJsCode,
            svgMarkup: draftSvgCode,
            scenesJson: draftScenesJson
          })
        }
      );
      setValidationReport(res.report);
      if (res.report.valid) {
        onNotify(
          'ok',
          `Server Validation Passed (${res.report.compiledJsLength} chars compiled safely).`
        );
      } else {
        onNotify('error', `Validation found ${res.report.issues.length} issue(s).`);
      }
    } catch (err: any) {
      onNotify('error', err?.message || 'Server code validation failed.');
    } finally {
      setValidatingServer(false);
    }
  };

  const handleSyncCodeToVisual = () => {
    const { scenes, svgGraphics } = extractEditableScenesFromCode({
      entryMode: draftEntryMode,
      reactCode: draftReactCode,
      htmlCode: draftHtmlCode,
      cssCode: draftCssCode,
      jsCode: draftJsCode,
      svgGraphics: project.svgGraphics,
      existingScenes: parsedScenes,
      compWidth: project.renderConfig.width || 1920,
      compHeight: project.renderConfig.height || 1080
    });
    onApplySyncedScenes(scenes, svgGraphics);
    onNotify(
      'ok',
      `Synced ${scenes[0]?.layers.length || 0} layers into Visual Scenes while preserving existing visual/media layers.`
    );
  };

  const handleSyncVisualToCode = () => {
    if (draftEntryMode === 'html') {
      onChangeJsCode(buildCodeWithVisualSceneSyncComment(draftJsCode, parsedScenes));
      onChangeCodeTab('js');
    } else {
      onChangeReactCode(buildCodeWithVisualSceneSyncComment(draftReactCode, parsedScenes));
      onChangeCodeTab('react');
    }
    onNotify('ok', 'Synced Visual Editor scenes/layers metadata into source code safely.');
  };

  const errorIssues = useMemo(
    () => (validationReport?.issues || []).filter((i) => i.severity === 'error'),
    [validationReport]
  );

  return (
    <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 sm:p-5 space-y-4">
      {/* Top Toolbar: File Tabs + Scene Selector + Mode */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
          {(['react', 'html', 'css', 'js', 'svg', 'scenes'] as const).map((tab) => {
            const label =
              tab === 'react'
                ? 'App.tsx'
                : tab === 'html'
                ? 'index.html'
                : tab === 'css'
                ? 'styles.css'
                : tab === 'js'
                ? 'script.js'
                : tab === 'svg'
                ? 'emblem.svg'
                : 'scenes.json';
            const hasFileErr = errorIssues.some((iss) => iss.file === label);
            return (
              <button
                key={tab}
                type="button"
                onClick={() => onChangeCodeTab(tab)}
                className={`min-h-[40px] px-3 py-1.5 rounded-lg text-xs font-mono cursor-pointer whitespace-nowrap inline-flex items-center gap-1.5 shrink-0 ${
                  codeTab === tab
                    ? 'bg-[#19352A] text-[#42D9A0] border border-[#16A36A]/60'
                    : 'bg-[#0B1512] text-[#A2B5AA] border border-transparent hover:text-[#F4F8F5]'
                }`}
              >
                <span>{label}</span>
                {hasFileErr && <span className="w-1.5 h-1.5 rounded-full bg-red-400 shrink-0" />}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <select
            value={selectedSceneId}
            onChange={(e) => setSelectedSceneId(e.target.value)}
            aria-label="Target Scene Selector"
            className="min-h-[40px] px-3 py-1.5 rounded-lg bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5]"
          >
            <option value="all">All Scenes ({parsedScenes.length})</option>
            {parsedScenes.map((sc, idx) => (
              <option key={sc.sceneId} value={sc.sceneId}>
                Scene {idx + 1}: {sc.title}
              </option>
            ))}
          </select>

          <select
            value={draftEntryMode}
            onChange={(e) => onChangeEntryMode(e.target.value as ProductionEntryMode)}
            aria-label="Entry Mode"
            className="min-h-[40px] px-3 py-1.5 rounded-lg bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5]"
          >
            <option value="react">Mode: React / TSX</option>
            <option value="html">Mode: HTML / CSS / JS</option>
            <option value="scene-json">Mode: Scene JSON</option>
          </select>
        </div>
      </div>

      {/* Sync & Action Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 bg-[#0B1512] border border-[#19352A] rounded-xl px-3 py-2">
        <div className="flex items-center gap-2 text-xs min-w-0">
          {errorIssues.length === 0 && !singleSceneParseErr ? (
            <span className="inline-flex items-center gap-1.5 text-[#42D9A0] font-medium">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span className="truncate font-mono tabular-nums">
                Valid · {validationReport?.compiledJsLength ?? 0}B compiled
              </span>
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 text-red-300 font-medium">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span className="truncate">
                {singleSceneParseErr || `${errorIssues.length} validation error(s)`}
              </span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            disabled={validatingServer}
            onClick={() => void handleServerValidate()}
            className="min-h-[38px] px-3 py-1.5 rounded-lg bg-[#12231D] hover:bg-[#19352A] border border-[#19352A] text-xs font-medium text-[#F4F8F5] inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
          >
            <ShieldCheck className="w-3.5 h-3.5 text-[#42D9A0]" />
            <span>{validatingServer ? 'Checking...' : 'Validate Code'}</span>
          </button>

          <button
            type="button"
            onClick={handleSyncCodeToVisual}
            className="min-h-[38px] px-3 py-1.5 rounded-lg bg-[#12231D] hover:bg-[#19352A] border border-[#19352A] text-xs font-medium text-[#F4F8F5] inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
          >
            <ArrowLeftRight className="w-3.5 h-3.5 text-[#42D9A0]" />
            <span>Code → Visual Layers</span>
          </button>

          <button
            type="button"
            onClick={handleSyncVisualToCode}
            className="min-h-[38px] px-3 py-1.5 rounded-lg bg-[#12231D] hover:bg-[#19352A] border border-[#19352A] text-xs font-medium text-[#F4F8F5] inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
          >
            <Code2 className="w-3.5 h-3.5 text-[#42D9A0]" />
            <span>Visual → Code</span>
          </button>

          <button
            type="button"
            onClick={onOpenVisualEditor}
            className="min-h-[38px] px-3 py-1.5 rounded-lg bg-[#12231D] hover:bg-[#19352A] border border-[#19352A] text-xs font-medium text-[#F4F8F5] inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
          >
            <Paintbrush className="w-3.5 h-3.5 text-[#42D9A0]" />
            <span>Visual Editor</span>
          </button>

          <button
            type="button"
            onClick={onOpenPreview}
            className="min-h-[38px] px-3 py-1.5 rounded-lg bg-[#19352A] hover:bg-[#16A36A] text-xs font-semibold text-[#F4F8F5] inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
          >
            <Clapperboard className="w-3.5 h-3.5" />
            <span>Live Preview</span>
          </button>
        </div>
      </div>

      {/* Real-time Issue List */}
      {(errorIssues.length > 0 || singleSceneParseErr) && (
        <div className="px-3.5 py-2.5 rounded-xl bg-red-950/50 border border-red-700/60 space-y-1 text-xs font-mono text-red-200">
          {singleSceneParseErr && <div>scene.json: {singleSceneParseErr}</div>}
          {errorIssues.map((iss, idx) => (
            <div key={idx}>
              [{iss.code || 'ERROR'}] {iss.file}
              {iss.line ? `:${iss.line}` : ''}: {iss.message}
            </div>
          ))}
        </div>
      )}

      {/* Line-numbered Syntax Highlighted Code Editor */}
      <div className="relative h-[380px] rounded-xl bg-[#0B1512] border border-[#19352A] focus-within:border-[#16A36A] overflow-hidden flex font-mono text-xs leading-5">
        <div
          ref={lineGutterRef}
          aria-hidden="true"
          className="w-11 shrink-0 py-3 px-2 text-right select-none overflow-hidden bg-[#09120F] border-r border-[#19352A] text-[#567064] tabular-nums"
        >
          {lines.map((_, idx) => (
            <div key={idx} className="h-5 leading-5">
              {idx + 1}
            </div>
          ))}
        </div>

        <div className="relative flex-1 min-w-0 overflow-hidden">
          <pre
            ref={highlightPreRef}
            aria-hidden="true"
            className="absolute inset-0 m-0 p-3 font-mono text-xs leading-5 text-[#F4F8F5] whitespace-pre overflow-hidden pointer-events-none"
          >
            {lines.map((ln, idx) => (
              <div key={idx} className="h-5 leading-5">
                {renderHighlightedLine(ln, codeTab)}
              </div>
            ))}
          </pre>

          <textarea
            ref={textareaRef}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            wrap="off"
            value={displayedText}
            onScroll={handleScrollSync}
            onChange={(e) => {
              const val = e.target.value;
              if (codeTab === 'scenes' && selectedSceneId !== 'all') {
                setSingleSceneText(val);
                try {
                  const parsedOne = JSON.parse(val) as ProductionScene;
                  if (parsedOne && typeof parsedOne === 'object' && !Array.isArray(parsedOne)) {
                    setSingleSceneParseErr(null);
                    const merged = parsedScenes.map((s) =>
                      s.sceneId === selectedSceneId
                        ? { ...parsedOne, sceneId: selectedSceneId }
                        : s
                    );
                    onChangeScenesJson(JSON.stringify(merged, null, 2));
                  } else {
                    setSingleSceneParseErr('Single scene must be a JSON object.');
                  }
                } catch (err: any) {
                  setSingleSceneParseErr(err?.message || 'Invalid Scene JSON');
                }
              } else {
                handleEditorTextChange(val);
              }
            }}
            className="relative z-10 w-full h-full m-0 p-3 bg-transparent text-transparent caret-[#42D9A0] selection:bg-[#16A36A]/35 font-mono text-xs leading-5 resize-none outline-none overflow-auto whitespace-pre"
          />
        </div>
      </div>

      {/* Save + Snapshot + Quick Version Restore Footer */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2 border-t border-[#19352A]">
        <div className="flex items-center gap-2 flex-1 min-w-0">
          <input
            type="text"
            value={snapshotMessage}
            onChange={(e) => onChangeSnapshotMessage(e.target.value)}
            placeholder="Snapshot note (e.g. Updated intro typography)"
            className="flex-1 min-w-0 min-h-[42px] px-3 py-1.5 rounded-lg bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5]"
          />
        </div>

        <div className="flex items-center gap-2 flex-wrap shrink-0">
          <button
            type="button"
            onClick={() => setShowVersionDrawer((v) => !v)}
            className="min-h-[42px] px-3 py-2 rounded-xl bg-[#0B1512] hover:bg-[#19352A] border border-[#19352A] text-xs font-medium text-[#F4F8F5] inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
          >
            <History className="w-3.5 h-3.5 text-[#42D9A0]" />
            <span>Versions ({project.versions.length})</span>
          </button>

          <button
            type="button"
            disabled={savingProject}
            onClick={() => void onSaveProject(false)}
            className="min-h-[42px] px-3.5 py-2 rounded-xl bg-[#19352A] hover:bg-[#16A36A]/30 border border-[#16A36A]/50 text-xs font-semibold text-[#F4F8F5] inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-50"
          >
            <Save className="w-3.5 h-3.5" />
            <span>Save Draft</span>
          </button>

          <button
            type="button"
            disabled={savingProject}
            onClick={() => void onSaveProject(true)}
            className="min-h-[42px] px-4 py-2 rounded-xl bg-[#16A36A] hover:bg-[#16A36A]/90 text-xs font-semibold text-[#F4F8F5] whitespace-nowrap cursor-pointer disabled:opacity-50"
          >
            Save Snapshot (v{project.currentVersionNumber + 1})
          </button>
        </div>
      </div>

      {/* Inline Version Restore Drawer */}
      {showVersionDrawer && (
        <div className="bg-[#0B1512] border border-[#19352A] rounded-xl p-3 space-y-2">
          <div className="text-xs font-semibold text-[#F4F8F5]">
            Restore Code &amp; Scene Snapshot
          </div>
          <div className="max-h-44 overflow-y-auto divide-y divide-[#19352A]">
            {project.versions.map((ver) => (
              <div
                key={ver.versionId}
                className="py-2 flex items-center justify-between gap-2 text-xs"
              >
                <div className="min-w-0">
                  <span className="font-mono tabular-nums text-[#42D9A0] mr-2">
                    v{ver.versionNumber}
                  </span>
                  <span className="text-[#F4F8F5] truncate">{ver.message}</span>
                </div>
                <button
                  type="button"
                  disabled={savingProject}
                  onClick={() => void onRestoreVersion(ver.versionId)}
                  className="px-2.5 py-1.5 rounded-lg bg-[#12231D] hover:bg-[#19352A] border border-[#19352A] text-xs text-[#F4F8F5] inline-flex items-center gap-1 shrink-0 cursor-pointer"
                >
                  <RotateCcw className="w-3 h-3 text-[#42D9A0]" />
                  <span>Restore</span>
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
