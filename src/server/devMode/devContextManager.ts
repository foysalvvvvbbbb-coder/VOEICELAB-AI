import crypto from 'crypto';
import type {
  DevAgentContextOptions,
  DevAgentContextSummary,
  DevAgentConversation
} from '../../types/productionDevMode.ts';
import type { ProductionProject } from '../../types/productionStudio.ts';

export const DEFAULT_CONTEXT_OPTIONS: DevAgentContextOptions = {
  focusSceneId: null,
  includeCodeSummary: true,
  includeFullCodeFiles: false,
  includeAssets: true,
  includeSubtitles: true,
  includeRenderConfig: true,
  changedSinceVersion: null
};

export interface ContextSnapshotHashes {
  contextHash: string;
  projectVersion: number;
  sceneHashes: Record<string, string>;
  codeHashes: {
    react: string;
    html: string;
    css: string;
    js: string;
    subtitles: string;
    renderConfig: string;
  };
}

function shortSha(input: unknown): string {
  const str = typeof input === 'string' ? input : JSON.stringify(input ?? '');
  return crypto.createHash('sha256').update(str).digest('hex').slice(0, 16);
}

export function computeProjectSnapshotHashes(project: ProductionProject): ContextSnapshotHashes {
  const sceneHashes: Record<string, string> = {};
  for (const sc of project.scenes) {
    sceneHashes[sc.sceneId] = shortSha(sc);
  }
  const codeHashes = {
    react: shortSha(project.sourceCode.reactCode || ''),
    html: shortSha(project.sourceCode.htmlCode || ''),
    css: shortSha(project.sourceCode.cssCode || ''),
    js: shortSha(project.sourceCode.jsCode || ''),
    subtitles: shortSha(project.subtitles),
    renderConfig: shortSha(project.renderConfig)
  };
  const contextHash = shortSha({
    projectId: project.projectId,
    entryMode: project.sourceCode.entryMode,
    sceneHashes,
    codeHashes,
    assetsCount:
      project.images.length +
      project.videoAssets.length +
      project.audioAssets.length +
      project.svgGraphics.length
  });
  return {
    contextHash,
    projectVersion: project.currentVersionNumber,
    sceneHashes,
    codeHashes
  };
}

export function sanitizeContextOptions(
  raw?: Partial<DevAgentContextOptions>
): DevAgentContextOptions {
  return {
    focusSceneId: typeof raw?.focusSceneId === 'string' && raw.focusSceneId.trim() ? raw.focusSceneId.trim() : null,
    includeCodeSummary: raw?.includeCodeSummary !== false,
    includeFullCodeFiles: Boolean(raw?.includeFullCodeFiles),
    includeAssets: raw?.includeAssets !== false,
    includeSubtitles: raw?.includeSubtitles !== false,
    includeRenderConfig: raw?.includeRenderConfig !== false,
    changedSinceVersion:
      typeof raw?.changedSinceVersion === 'number' && Number.isFinite(raw.changedSinceVersion)
        ? raw.changedSinceVersion
        : null
  };
}

function buildFullContextText(
  project: ProductionProject,
  options: DevAgentContextOptions
): { contextText: string; slices: string[] } {
  const slices: string[] = ['project-summary', 'scenes-index'];
  const lines: string[] = [];

  lines.push(`=== ACTIVE PRODUCTION STUDIO PROJECT (SELECTIVE CONTEXT) ===`);
  lines.push(`Project ID: ${project.projectId}`);
  lines.push(`Name: ${project.name}`);
  lines.push(`Version: v${project.currentVersionNumber} (updated ${project.updatedAt})`);
  lines.push(`Entry Mode: ${project.sourceCode.entryMode}`);

  const focusedSceneId =
    options.focusSceneId && project.scenes.some((s) => s.sceneId === options.focusSceneId)
      ? options.focusSceneId
      : project.scenes[0]?.sceneId || null;

  lines.push(`\n--- SCENES (${project.scenes.length} total, Total Timeline ${(project.timeline.totalDurationMs / 1000).toFixed(2)}s @ ${project.timeline.fps}fps) ---`);
  for (const sc of project.scenes) {
    const isFocused = sc.sceneId === focusedSceneId;
    lines.push(
      `• Scene "${sc.title}" (sceneId=${sc.sceneId}, order=${sc.order}, durationMs=${sc.durationMs}, bg=${sc.backgroundColor}, layers=${sc.layers.length})${isFocused ? ' [FOCUSED]' : ''}`
    );
    if (isFocused) {
      slices.push(`focused-scene:${sc.sceneId}`);
      for (const ly of sc.layers.slice(0, 40)) {
        const textPreview =
          typeof ly.props?.text === 'string' && ly.props.text
            ? ` text="${ly.props.text.slice(0, 80)}"`
            : '';
        lines.push(
          `   - Layer "${ly.name}" (layerId=${ly.layerId}, type=${ly.type}, x=${ly.x}, y=${ly.y}, ${ly.width}x${ly.height}, start=${ly.startMs}ms, end=${ly.endMs}ms, visible=${ly.visible}, locked=${ly.locked})${textPreview}`
        );
      }
    }
  }

  if (options.includeRenderConfig) {
    slices.push('render-config');
    lines.push(
      `\n--- RENDER CONFIG ---\nRatio=${project.renderConfig.aspectRatio}, ${project.renderConfig.width}x${project.renderConfig.height}, ${project.renderConfig.fps}fps, format=${project.renderConfig.format}, codec=${project.renderConfig.codec}, target=${project.renderConfig.targetExecutor}`
    );
  }

  if (options.includeSubtitles) {
    slices.push('subtitles-summary');
    lines.push(
      `\n--- SUBTITLES ---\nenabled=${project.subtitles.enabled}, preset=${project.subtitles.stylePreset}, cues=${project.subtitles.items.length}, font=${project.subtitles.fontFamily}`
    );
    if (project.subtitles.items.length > 0) {
      lines.push(
        `Sample cues: ${project.subtitles.items
          .slice(0, 5)
          .map((c) => `[${c.startTimeMs}-${c.endTimeMs}ms] "${c.text.slice(0, 60)}"`)
          .join(' | ')}`
      );
    }
  }

  if (options.includeAssets) {
    slices.push('assets-metadata');
    const allAssets = [
      ...project.images,
      ...project.videoAssets,
      ...project.audioAssets,
      ...(project.fontAssets || []),
      ...(project.subtitleAssets || [])
    ];
    lines.push(`\n--- ASSETS (${allAssets.length} total, SVG graphics=${project.svgGraphics.length}) ---`);
    for (const a of allAssets.slice(0, 25)) {
      lines.push(
        `• assetId=${a.assetId} kind=${a.kind} name="${a.name}" mime=${a.mimeType}${a.durationSec ? ` dur=${a.durationSec.toFixed(1)}s` : ''}${a.width ? ` ${a.width}x${a.height}` : ''}`
      );
    }
  }

  if (options.includeCodeSummary) {
    slices.push('code-summary');
    lines.push(`\n--- SOURCE CODE FILES SUMMARY ---`);
    lines.push(
      `reactCode: ${project.sourceCode.reactCode.length} chars | htmlCode: ${project.sourceCode.htmlCode.length} chars | cssCode: ${project.sourceCode.cssCode.length} chars | jsCode: ${project.sourceCode.jsCode.length} chars | primarySvg: ${(project.svgGraphics[0]?.svgMarkup || '').length} chars`
    );
    lines.push(`Tip: Use studio_read_source_code tool to inspect specific code files on demand.`);
  }

  if (options.includeFullCodeFiles) {
    slices.push('full-code-files');
    const appendCapped = (label: string, code: string) => {
      if (!code.trim()) return;
      const capped = code.length > 10_000 ? `${code.slice(0, 10_000)}\n/* ...truncated... */` : code;
      lines.push(`\n[${label}]\n${capped}`);
    };
    if (project.sourceCode.entryMode === 'react') {
      appendCapped('reactCode', project.sourceCode.reactCode);
    } else if (project.sourceCode.entryMode === 'html') {
      appendCapped('htmlCode', project.sourceCode.htmlCode);
      appendCapped('cssCode', project.sourceCode.cssCode);
      appendCapped('jsCode', project.sourceCode.jsCode);
    }
  }

  return { contextText: lines.join('\n'), slices };
}

export function buildSelectiveProjectContext(
  project: ProductionProject | null,
  options: DevAgentContextOptions,
  previousSnapshot?: Pick<
    DevAgentConversation,
    'projectId' | 'lastSentProjectVersion' | 'lastSentContextHash' | 'lastSentSceneHashes' | 'lastSentCodeHashes'
  > | null
): {
  contextText: string;
  summary: DevAgentContextSummary;
  snapshotHashes: ContextSnapshotHashes | null;
} {
  if (!project) {
    return {
      contextText:
        'No Production Studio project is currently selected. Ask the user to select a project or discuss general Production Studio tasks.',
      summary: {
        projectId: null,
        projectName: null,
        currentVersionNumber: null,
        estimatedChars: 120,
        estimatedTokensApprox: 30,
        includedSlices: ['none'],
        deltaMode: 'full',
        changedSlices: [],
        baselineFullChars: 120,
        savedChars: 0,
        savedTokensApprox: 0,
        compressionRatioPct: 0
      },
      snapshotHashes: null
    };
  }

  const snapshotHashes = computeProjectSnapshotHashes(project);
  const full = buildFullContextText(project, options);
  const baselineFullChars = full.contextText.length;

  const sameProject = previousSnapshot && previousSnapshot.projectId === project.projectId;
  const sameHash =
    sameProject &&
    previousSnapshot?.lastSentContextHash &&
    previousSnapshot.lastSentContextHash === snapshotHashes.contextHash;
  const sameVersion =
    options.changedSinceVersion !== null &&
    options.changedSinceVersion !== undefined &&
    options.changedSinceVersion === project.currentVersionNumber;

  if (sameHash || (sameProject && sameVersion && !previousSnapshot?.lastSentContextHash)) {
    const compactMarker = [
      `=== INCREMENTAL CONTEXT (UNCHANGED DELTA SKIP) ===`,
      `Project: "${project.name}" (${project.projectId}), Version: v${project.currentVersionNumber}, Hash: ${snapshotHashes.contextHash}`,
      `Scenes (${project.scenes.length}), code files, subtitles, assets, and renderConfig are IDENTICAL to the previous turn in this conversation.`,
      `Reuse prior conversation context directly; call studio_read_* tools only if deep verification is needed.`
    ].join('\n');

    const savedChars = Math.max(0, baselineFullChars - compactMarker.length);
    const savedTokensApprox = Math.ceil(savedChars / 4);
    const compressionRatioPct =
      baselineFullChars > 0 ? Math.round((savedChars / baselineFullChars) * 100) : 0;

    return {
      contextText: compactMarker,
      summary: {
        projectId: project.projectId,
        projectName: project.name,
        currentVersionNumber: project.currentVersionNumber,
        estimatedChars: compactMarker.length,
        estimatedTokensApprox: Math.ceil(compactMarker.length / 4),
        includedSlices: ['incremental-unchanged-marker'],
        contextHash: snapshotHashes.contextHash,
        deltaMode: 'unchanged-skip',
        changedSlices: [],
        baselineFullChars,
        savedChars,
        savedTokensApprox,
        compressionRatioPct
      },
      snapshotHashes
    };
  }

  // Incremental diff when prior hashes exist for same project
  if (sameProject && previousSnapshot?.lastSentSceneHashes && !options.includeFullCodeFiles) {
    const prevScenes = previousSnapshot.lastSentSceneHashes || {};
    const prevCode = previousSnapshot.lastSentCodeHashes || {};
    const changedScenes = project.scenes.filter(
      (sc) => prevScenes[sc.sceneId] !== snapshotHashes.sceneHashes[sc.sceneId]
    );
    const deletedSceneIds = Object.keys(prevScenes).filter(
      (id) => !snapshotHashes.sceneHashes[id]
    );
    const changedSlices: string[] = [];
    const lines: string[] = [
      `=== INCREMENTAL PROJECT DELTA (v${previousSnapshot.lastSentProjectVersion ?? '?'} -> v${project.currentVersionNumber}) ===`,
      `Project: "${project.name}" (${project.projectId}) | Hash: ${snapshotHashes.contextHash}`
    ];

    if (changedScenes.length > 0 || deletedSceneIds.length > 0) {
      changedSlices.push('scenes-delta');
      lines.push(
        `Changed Scenes (${changedScenes.length}), Removed Scenes (${deletedSceneIds.length}), Unchanged Scenes (${Math.max(0, project.scenes.length - changedScenes.length)} skipped):`
      );
      for (const sc of changedScenes) {
        lines.push(
          `• [MODIFIED] Scene "${sc.title}" (${sc.sceneId}, dur=${sc.durationMs}ms, bg=${sc.backgroundColor}, layers=${sc.layers.length})`
        );
        for (const ly of sc.layers.slice(0, 25)) {
          lines.push(
            `   - Layer "${ly.name}" (${ly.layerId}, ${ly.type}, x=${ly.x}, y=${ly.y}, ${ly.width}x${ly.height}, visible=${ly.visible})`
          );
        }
      }
      if (deletedSceneIds.length > 0) {
        lines.push(`• Removed Scene IDs: ${deletedSceneIds.join(', ')}`);
      }
    } else {
      lines.push(`All ${project.scenes.length} scenes unchanged.`);
    }

    const codeChanged: string[] = [];
    (['react', 'html', 'css', 'js'] as const).forEach((k) => {
      if (prevCode[k] !== snapshotHashes.codeHashes[k]) {
        codeChanged.push(k);
        const keyMap = {
          react: project.sourceCode.reactCode,
          html: project.sourceCode.htmlCode,
          css: project.sourceCode.cssCode,
          js: project.sourceCode.jsCode
        };
        const snippet = String(keyMap[k] || '').slice(0, 3500);
        lines.push(`\n[UPDATED ${k.toUpperCase()} CODE]\n${snippet}`);
      }
    });
    if (codeChanged.length > 0) changedSlices.push(...codeChanged.map((c) => `code:${c}`));

    if (prevCode.subtitles !== snapshotHashes.codeHashes.subtitles) {
      changedSlices.push('subtitles');
      lines.push(
        `\n[UPDATED SUBTITLES] enabled=${project.subtitles.enabled}, cues=${project.subtitles.items.length}`
      );
    }
    if (prevCode.renderConfig !== snapshotHashes.codeHashes.renderConfig) {
      changedSlices.push('renderConfig');
      lines.push(
        `\n[UPDATED RENDER CONFIG] ${project.renderConfig.width}x${project.renderConfig.height}@${project.renderConfig.fps}fps ${project.renderConfig.format}`
      );
    }

    const deltaText = lines.join('\n');
    if (deltaText.length < baselineFullChars) {
      const savedChars = Math.max(0, baselineFullChars - deltaText.length);
      return {
        contextText: deltaText,
        summary: {
          projectId: project.projectId,
          projectName: project.name,
          currentVersionNumber: project.currentVersionNumber,
          estimatedChars: deltaText.length,
          estimatedTokensApprox: Math.ceil(deltaText.length / 4),
          includedSlices: ['incremental-delta', ...changedSlices],
          contextHash: snapshotHashes.contextHash,
          deltaMode: 'incremental-delta',
          changedSlices,
          baselineFullChars,
          savedChars,
          savedTokensApprox: Math.ceil(savedChars / 4),
          compressionRatioPct:
            baselineFullChars > 0 ? Math.round((savedChars / baselineFullChars) * 100) : 0
        },
        snapshotHashes
      };
    }
  }

  return {
    contextText: full.contextText,
    summary: {
      projectId: project.projectId,
      projectName: project.name,
      currentVersionNumber: project.currentVersionNumber,
      estimatedChars: full.contextText.length,
      estimatedTokensApprox: Math.ceil(full.contextText.length / 4),
      includedSlices: full.slices,
      contextHash: snapshotHashes.contextHash,
      deltaMode: 'full',
      changedSlices: full.slices,
      baselineFullChars,
      savedChars: 0,
      savedTokensApprox: 0,
      compressionRatioPct: 0
    },
    snapshotHashes
  };
}

export function extractCodeBlocksFromMarkdown(
  markdown: string
): Array<{ language: string; filename?: string; code: string }> {
  const blocks: Array<{ language: string; filename?: string; code: string }> = [];
  const regex = /```([a-zA-Z0-9_+-]*)(?:[ \t]+([^\r\n]+))?\r?\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(markdown)) !== null) {
    const lang = (match[1] || 'text').trim().toLowerCase();
    const meta = (match[2] || '').trim();
    const code = (match[3] || '').trimEnd();
    if (!code.trim()) continue;
    blocks.push({
      language: lang || 'text',
      filename: meta || undefined,
      code
    });
    if (blocks.length >= 12) break;
  }
  return blocks;
}
