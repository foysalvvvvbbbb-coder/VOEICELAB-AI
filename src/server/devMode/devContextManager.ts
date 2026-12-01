import type {
  DevAgentContextOptions,
  DevAgentContextSummary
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

export function buildSelectiveProjectContext(
  project: ProductionProject | null,
  options: DevAgentContextOptions
): { contextText: string; summary: DevAgentContextSummary } {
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
        includedSlices: ['none']
      }
    };
  }

  const slices: string[] = ['project-summary', 'scenes-index'];
  const lines: string[] = [];

  lines.push(`=== ACTIVE PRODUCTION STUDIO PROJECT (SELECTIVE CONTEXT) ===`);
  lines.push(`Project ID: ${project.projectId}`);
  lines.push(`Name: ${project.name}`);
  lines.push(`Version: v${project.currentVersionNumber} (updated ${project.updatedAt})`);
  lines.push(`Entry Mode: ${project.sourceCode.entryMode}`);
  if (
    options.changedSinceVersion !== null &&
    options.changedSinceVersion !== undefined &&
    options.changedSinceVersion === project.currentVersionNumber
  ) {
    lines.push(
      `Incremental Note: Project version v${project.currentVersionNumber} unchanged since previous turn; reuse prior context and call read tools only if verifying details.`
    );
    slices.push('incremental-unchanged');
  }

  // Scene overview + focused scene layer details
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

  const contextText = lines.join('\n');
  return {
    contextText,
    summary: {
      projectId: project.projectId,
      projectName: project.name,
      currentVersionNumber: project.currentVersionNumber,
      estimatedChars: contextText.length,
      estimatedTokensApprox: Math.ceil(contextText.length / 4),
      includedSlices: slices
    }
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
