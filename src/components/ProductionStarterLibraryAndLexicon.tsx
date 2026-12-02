import React, { useCallback, useEffect, useState } from 'react';
import {
  BookOpen,
  Check,
  Loader2,
  Plus,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  Wand2
} from 'lucide-react';
import type { ProductionProject } from '../types/productionStudio';
import { fetchApiJson } from '../utils/apiClient';

interface SharedLibraryAssetItem {
  libraryAssetId: string;
  category: string;
  name: string;
  title?: string;
  description: string;
  tags: string[];
  width: number;
  height: number;
  license: string;
  deletableByAgent: boolean;
  svgMarkup: string;
}

interface PronunciationEntryItem {
  entryId: string;
  originalWord: string;
  preferredPronunciation: string;
  phoneticGuide?: string;
  language: string;
  category: string;
  context?: string;
  preferredSpelling?: string;
  notes?: string;
  isSystemSeed?: boolean;
}

const ASSET_CATEGORIES = [
  { id: 'all', label: 'All Categories' },
  { id: 'backgrounds', label: 'Backgrounds' },
  { id: 'gradients-textures', label: 'Gradients & Textures' },
  { id: 'motion-graphics', label: 'Motion Graphics' },
  { id: 'title-templates', label: 'Title Templates' },
  { id: 'lower-thirds', label: 'Lower-Thirds' },
  { id: 'icons-indicators', label: 'Icons' },
  { id: 'decorative-elements', label: 'Decorative' },
  { id: 'transition-overlays', label: 'Transitions' },
  { id: 'scene-templates', label: 'Scene Templates' },
  { id: 'typography-styles', label: 'Typography' },
  { id: 'intro-outro', label: 'Intro & Outro' }
];

const LEXICON_CATEGORIES = [
  'all',
  'bengali',
  'arabic',
  'islamic',
  'english',
  'hindi',
  'name',
  'technical',
  'custom'
];

export const SharedStarterLibraryPanel: React.FC<{
  project: ProductionProject;
  onProjectUpdated: (nextProject: ProductionProject) => void;
  onNotify: (type: 'ok' | 'error', text: string) => void;
}> = ({ project, onProjectUpdated, onNotify }) => {
  const [assets, setAssets] = useState<SharedLibraryAssetItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [category, setCategory] = useState('all');
  const [query, setQuery] = useState('');
  const [targetSceneId, setTargetSceneId] = useState<string>(project.scenes[0]?.sceneId || '');
  const [importingId, setImportingId] = useState<string | null>(null);

  useEffect(() => {
    if (!targetSceneId && project.scenes[0]?.sceneId) {
      setTargetSceneId(project.scenes[0].sceneId);
    }
  }, [project.scenes, targetSceneId]);

  const loadAssets = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (category !== 'all') qs.set('category', category);
      if (query.trim()) qs.set('query', query.trim());
      const res = await fetchApiJson<{ assets: SharedLibraryAssetItem[] }>(
        `/api/production-studio/asset-library?${qs.toString()}`
      );
      setAssets(res.assets || []);
    } catch (err: any) {
      onNotify('error', err?.message || 'Failed to load Shared Starter Asset Library.');
    } finally {
      setLoading(false);
    }
  }, [category, query, onNotify]);

  useEffect(() => {
    void loadAssets();
  }, [loadAssets]);

  const handleImport = async (libraryAssetId: string, attachToScene: boolean) => {
    setImportingId(libraryAssetId);
    try {
      const res = await fetchApiJson<{
        project: ProductionProject;
        asset: { name: string };
        attachedLayerId: string | null;
      }>(
        `/api/production-studio/projects/${encodeURIComponent(project.projectId)}/asset-library/import`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            libraryAssetId,
            attachToSceneId: attachToScene ? targetSceneId || project.scenes[0]?.sceneId : undefined,
            rasterizePng: true
          })
        }
      );
      if (res.project) onProjectUpdated(res.project);
      onNotify(
        'ok',
        res.attachedLayerId
          ? `Copied "${res.asset.name}" into project & attached to scene.`
          : `Copied "${res.asset.name}" into isolated project assets.`
      );
    } catch (err: any) {
      onNotify('error', err?.message || 'Could not copy shared asset into project.');
    } finally {
      setImportingId(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-[#F4F8F5] flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-[#42D9A0]" />
              <span>Shared Starter Asset Library (Royalty-Free / Original)</span>
            </h3>
            <p className="text-xs text-[#A2B5AA] mt-0.5">
              Reusable backgrounds, motion graphics, lower-thirds, titles, icons, transitions &amp; intro/outro plates. Shared originals are read-only and copied safely into your project.
            </p>
          </div>
          <div className="flex items-center gap-2 text-[11px] text-[#42D9A0] bg-[#0B1512] border border-[#19352A] rounded-lg px-2.5 py-1.5">
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>Originals Protected · CC0 License</span>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-[#A2B5AA] absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search backgrounds, Islamic, lower-third..."
              className="w-full min-h-[40px] pl-8 pr-3 rounded-xl bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5] placeholder-[#6B8477]"
            />
          </div>
          <select
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            className="min-h-[40px] px-3 rounded-xl bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5]"
          >
            {ASSET_CATEGORIES.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label}
              </option>
            ))}
          </select>
          <select
            value={targetSceneId}
            onChange={(e) => setTargetSceneId(e.target.value)}
            className="min-h-[40px] px-3 rounded-xl bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5]"
          >
            {project.scenes.map((sc, i) => (
              <option key={sc.sceneId} value={sc.sceneId}>
                Target Scene {i + 1}: {sc.title.slice(0, 32)}
              </option>
            ))}
          </select>
        </div>
      </div>

      {loading ? (
        <div className="py-12 flex items-center justify-center text-xs text-[#A2B5AA] gap-2">
          <Loader2 className="w-4 h-4 animate-spin text-[#42D9A0]" />
          <span>Loading Starter Asset Library...</span>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          {assets.map((item) => {
            const svgDataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(item.svgMarkup)}`;
            const busy = importingId === item.libraryAssetId;
            return (
              <div
                key={item.libraryAssetId}
                className="bg-[#0B1512] border border-[#19352A] rounded-xl overflow-hidden flex flex-col"
              >
                <div className="aspect-video bg-[#060C0A] border-b border-[#19352A] flex items-center justify-center p-2 overflow-hidden">
                  <img
                    src={svgDataUrl}
                    alt={item.name || item.title || item.libraryAssetId}
                    className="max-h-full max-w-full object-contain rounded"
                  />
                </div>
                <div className="p-3 space-y-2 flex-1 flex flex-col justify-between">
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-mono uppercase text-[#42D9A0]">
                        {item.category}
                      </span>
                      <span className="text-[10px] text-[#A2B5AA]">
                        {item.width}×{item.height}
                      </span>
                    </div>
                    <h4 className="text-xs font-bold text-[#F4F8F5] mt-0.5">
                      {item.name || item.title}
                    </h4>
                    <p className="text-[11px] text-[#A2B5AA] line-clamp-2 mt-0.5">
                      {item.description}
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5 pt-1">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleImport(item.libraryAssetId, false)}
                      className="flex-1 min-h-[34px] px-2 rounded-lg bg-[#12231D] hover:bg-[#19352A] border border-[#19352A] text-[11px] font-semibold text-[#F4F8F5] cursor-pointer disabled:opacity-50"
                    >
                      {busy ? 'Copying...' : 'Copy to Project'}
                    </button>
                    <button
                      type="button"
                      disabled={busy || project.scenes.length === 0}
                      onClick={() => void handleImport(item.libraryAssetId, true)}
                      className="flex-1 min-h-[34px] px-2 rounded-lg bg-[#42D9A0] hover:bg-[#35C48D] text-[11px] font-bold text-[#06110D] cursor-pointer disabled:opacity-50"
                    >
                      Attach to Scene
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

export const PronunciationLexiconPanel: React.FC<{
  onNotify: (type: 'ok' | 'error', text: string) => void;
}> = ({ onNotify }) => {
  const [entries, setEntries] = useState<PronunciationEntryItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [category, setCategory] = useState('all');
  const [query, setQuery] = useState('');

  // Add entry form
  const [originalWord, setOriginalWord] = useState('');
  const [preferredPronunciation, setPreferredPronunciation] = useState('');
  const [phoneticGuide, setPhoneticGuide] = useState('');
  const [language, setLanguage] = useState('bn');
  const [entryCategory, setEntryCategory] = useState('custom');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);

  // Live preview tester
  const [testScript, setTestScript] = useState(
    'আসসালামু আলাইকুম, VoiceLab AI স্টুডিওতে আপনাকে স্বাগতম। আজ আমরা AI ও কুরআন শিক্ষার পদ্ধতি দেখবো।'
  );
  const [testResult, setTestResult] = useState<{
    originalScript: string;
    spokenScript: string;
    appliedEntries: Array<{ originalWord: string; preferredPronunciation: string }>;
    suggestedMissingEntries: Array<{ term: string; reason: string }>;
  } | null>(null);

  const loadEntries = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (category !== 'all') qs.set('category', category);
      if (query.trim()) qs.set('query', query.trim());
      const res = await fetchApiJson<{ entries: PronunciationEntryItem[] }>(
        `/api/production-studio/pronunciation-dictionary?${qs.toString()}`
      );
      setEntries(res.entries || []);
    } catch (err: any) {
      onNotify('error', err?.message || 'Failed to load Pronunciation Dictionary.');
    } finally {
      setLoading(false);
    }
  }, [category, query, onNotify]);

  useEffect(() => {
    void loadEntries();
  }, [loadEntries]);

  const handleSaveEntry = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!originalWord.trim() || !preferredPronunciation.trim()) {
      onNotify('error', 'Both Original Word and Preferred Pronunciation are required.');
      return;
    }
    setSaving(true);
    try {
      await fetchApiJson('/api/production-studio/pronunciation-dictionary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          originalWord: originalWord.trim(),
          preferredPronunciation: preferredPronunciation.trim(),
          phoneticGuide: phoneticGuide.trim() || undefined,
          language,
          category: entryCategory,
          notes: notes.trim() || undefined
        })
      });
      setOriginalWord('');
      setPreferredPronunciation('');
      setPhoneticGuide('');
      setNotes('');
      onNotify('ok', 'Pronunciation rule saved and active for TTS & Production Agent.');
      await loadEntries();
    } catch (err: any) {
      onNotify('error', err?.message || 'Failed to save pronunciation rule.');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteEntry = async (entryId: string) => {
    try {
      await fetchApiJson(
        `/api/production-studio/pronunciation-dictionary/${encodeURIComponent(entryId)}`,
        { method: 'DELETE' }
      );
      onNotify('ok', 'Custom pronunciation entry deleted.');
      await loadEntries();
    } catch (err: any) {
      onNotify('error', err?.message || 'Failed to delete entry.');
    }
  };

  const handleTestApply = async () => {
    if (!testScript.trim()) return;
    try {
      const res = await fetchApiJson<typeof testResult>(
        '/api/production-studio/pronunciation-dictionary/apply',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ scriptText: testScript })
        }
      );
      setTestResult(res);
    } catch (err: any) {
      onNotify('error', err?.message || 'Failed to preview pronunciation mapping.');
    }
  };

  return (
    <div className="space-y-4">
      <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 space-y-3">
        <div>
          <h3 className="text-sm font-bold text-[#F4F8F5] flex items-center gap-2">
            <BookOpen className="w-4 h-4 text-[#42D9A0]" />
            <span>Shared Pronunciation Dictionary &amp; Voice Lexicon</span>
          </h3>
          <p className="text-xs text-[#A2B5AA] mt-0.5">
            Consulted automatically before TTS &amp; Voice-Over narration. Applies spoken overrides ONLY to voice synthesis while keeping original script &amp; subtitle spelling 100% intact.
          </p>
        </div>

        <form onSubmit={handleSaveEntry} className="grid grid-cols-1 sm:grid-cols-7 gap-2">
          <input
            type="text"
            value={originalWord}
            onChange={(e) => setOriginalWord(e.target.value)}
            placeholder="Original word (e.g. কুরআন)"
            className="sm:col-span-2 min-h-[38px] px-3 rounded-lg bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5]"
          />
          <input
            type="text"
            value={preferredPronunciation}
            onChange={(e) => setPreferredPronunciation(e.target.value)}
            placeholder="Spoken pronunciation (e.g. কুর-আন)"
            className="sm:col-span-2 min-h-[38px] px-3 rounded-lg bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5]"
          />
          <select
            value={language}
            onChange={(e) => setLanguage(e.target.value)}
            className="min-h-[38px] px-2.5 rounded-lg bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5]"
          >
            <option value="bn">bn</option>
            <option value="ar">ar</option>
            <option value="en">en</option>
            <option value="hi">hi</option>
            <option value="mixed">mixed</option>
          </select>
          <select
            value={entryCategory}
            onChange={(e) => setEntryCategory(e.target.value)}
            className="min-h-[38px] px-2.5 rounded-lg bg-[#0B1512] border border-[#19352A] text-xs text-[#F4F8F5]"
          >
            {LEXICON_CATEGORIES.filter((c) => c !== 'all').map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
          <button
            type="submit"
            disabled={saving}
            className="min-h-[38px] px-3 rounded-lg bg-[#42D9A0] hover:bg-[#35C48D] text-xs font-bold text-[#06110D] inline-flex items-center justify-center gap-1 cursor-pointer disabled:opacity-50"
          >
            <Plus className="w-3.5 h-3.5" /> Add Rule
          </button>
        </form>

        {/* Live Pronunciation Preview Tester */}
        <div className="rounded-xl bg-[#0B1512] border border-[#19352A] p-3 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-[#42D9A0]">
              Live Original vs. Spoken TTS Tester
            </span>
            <button
              type="button"
              onClick={() => void handleTestApply()}
              className="px-2.5 py-1 rounded-lg bg-[#19352A] hover:bg-[#224739] text-[11px] font-semibold text-[#F4F8F5] inline-flex items-center gap-1 cursor-pointer"
            >
              <Wand2 className="w-3 h-3 text-[#42D9A0]" /> Test Lexicon
            </button>
          </div>
          <textarea
            value={testScript}
            onChange={(e) => setTestScript(e.target.value)}
            rows={2}
            className="w-full p-2 rounded-lg bg-[#060C0A] border border-[#19352A] text-xs text-[#F4F8F5]"
          />
          {testResult && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px]">
              <div className="p-2 rounded-lg bg-[#060C0A] border border-[#19352A]">
                <div className="text-[10px] font-mono text-[#A2B5AA] mb-0.5">
                  ORIGINAL DISPLAY / SUBTITLE SCRIPT (UNMODIFIED)
                </div>
                <div className="text-[#F4F8F5]">{testResult.originalScript}</div>
              </div>
              <div className="p-2 rounded-lg bg-[#060C0A] border border-emerald-500/30">
                <div className="text-[10px] font-mono text-[#42D9A0] mb-0.5">
                  TTS SPOKEN SCRIPT ({testResult.appliedEntries.length} RULES APPLIED)
                </div>
                <div className="text-[#E6F4EC]">{testResult.spokenScript}</div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Filter & Entries Table */}
      <div className="bg-[#0B1512] border border-[#19352A] rounded-2xl p-4 space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter entries..."
            className="flex-1 min-w-[180px] min-h-[36px] px-3 rounded-lg bg-[#12231D] border border-[#19352A] text-xs text-[#F4F8F5]"
          />
          <select
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            className="min-h-[36px] px-2.5 rounded-lg bg-[#12231D] border border-[#19352A] text-xs text-[#F4F8F5]"
          >
            {LEXICON_CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {c === 'all' ? 'All Categories' : c}
              </option>
            ))}
          </select>
        </div>

        {loading ? (
          <div className="py-8 text-center text-xs text-[#A2B5AA]">Loading dictionary...</div>
        ) : (
          <div className="space-y-1.5 max-h-[420px] overflow-y-auto">
            {entries.map((entry) => (
              <div
                key={entry.entryId}
                className="p-2.5 rounded-xl bg-[#12231D] border border-[#19352A] flex items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-bold text-[#F4F8F5]">{entry.originalWord}</span>
                    <span className="text-xs text-[#42D9A0]">→ {entry.preferredPronunciation}</span>
                    <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[#0B1512] text-[#A2B5AA] border border-[#19352A]">
                      {entry.category} · {entry.language}
                    </span>
                    {entry.isSystemSeed && (
                      <span className="text-[10px] text-emerald-300 inline-flex items-center gap-0.5">
                        <Check className="w-3 h-3" /> built-in
                      </span>
                    )}
                  </div>
                  {(entry.phoneticGuide || entry.notes) && (
                    <div className="text-[11px] text-[#A2B5AA] mt-0.5 truncate">
                      {entry.phoneticGuide ? `[${entry.phoneticGuide}] ` : ''}
                      {entry.notes || ''}
                    </div>
                  )}
                </div>
                {!entry.isSystemSeed && (
                  <button
                    type="button"
                    onClick={() => void handleDeleteEntry(entry.entryId)}
                    className="p-1.5 rounded-lg text-rose-300 hover:bg-rose-500/20 cursor-pointer shrink-0"
                    title="Delete custom entry"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
