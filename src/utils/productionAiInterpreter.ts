import { transform } from 'sucrase';
import type {
  ProductionAiRevisionMode,
  ProductionAiRevisionPatch,
  ProductionAiSourceFormat,
  ProductionAspectRatio,
  ProductionCodeValidationIssue,
  ProductionCodeValidationReport,
  ProductionEntryMode,
  ProductionInterpretedResult,
  ProductionInterpretedSceneSummary,
  ProductionInterpreterInput,
  ProductionLayer,
  ProductionManifestV1,
  ProductionProject,
  ProductionReactComponentFile,
  ProductionRevisionDiffEntry,
  ProductionScene,
  ProductionSecurityFinding,
  ProductionSourceCode,
  ProductionSvgGraphic,
  ProductionTimeline
} from '../types/productionStudio.ts';
import { createSubtitleTextLayersFromCues, parseSrtContent } from './productionSrtUtils.ts';

const ALLOWED_REACT_IMPORTS = new Set([
  'react',
  'react/jsx-runtime',
  'react-dom',
  'remotion',
  '@voicelab/studio'
]);

const BLOCKED_NODE_MODULES = new Set([
  'fs',
  'fs/promises',
  'path',
  'child_process',
  'os',
  'net',
  'http',
  'https',
  'dgram',
  'dns',
  'tls',
  'vm',
  'worker_threads',
  'cluster',
  'module',
  'crypto',
  'process',
  'readline',
  'stream'
]);

function dimensionsForRatio(ratio: ProductionAspectRatio): { width: number; height: number } {
  switch (ratio) {
    case '9:16':
      return { width: 1080, height: 1920 };
    case '1:1':
      return { width: 1080, height: 1080 };
    case '4:5':
      return { width: 1080, height: 1350 };
    default:
      return { width: 1920, height: 1080 };
  }
}

function getLineNumberAt(source: string, index: number): number {
  if (index <= 0) return 1;
  return source.slice(0, index).split('\n').length;
}

/**
 * Static security scanner for imported AI code (React/TSX, JS, HTML, CSS, SVG).
 * Rejects Node builtins, remote ES imports, eval/Function, token/storage access,
 * unrestricted network requests, external <script src>, and SVG XSS.
 */
export function scanUntrustedStudioCode(
  source: string,
  fileLabel: string,
  kind: 'code' | 'html' | 'css' | 'svg' = 'code'
): ProductionSecurityFinding[] {
  const findings: ProductionSecurityFinding[] = [];
  const text = String(source || '');
  if (!text.trim()) return findings;

  if (kind === 'code') {
    // 1. Validate ES module import targets
    const importRegex = /^\s*import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/gm;
    let m: RegExpExecArray | null;
    while ((m = importRegex.exec(text)) !== null) {
      const target = m[1].trim();
      const line = getLineNumberAt(text, m.index);
      const bare = target.replace(/^node:/i, '');
      if (BLOCKED_NODE_MODULES.has(bare)) {
        findings.push({
          severity: 'error',
          code: 'UNSAFE_NODE_IMPORT',
          file: fileLabel,
          line,
          message: `Blocked server/Node module import "${target}" in sandboxed code.`
        });
      } else if (/^(https?:)?\/\//i.test(target) || target.startsWith('data:')) {
        findings.push({
          severity: 'error',
          code: 'REMOTE_MODULE_IMPORT_BLOCKED',
          file: fileLabel,
          line,
          message: `Blocked remote ES module import "${target}". Only sandboxed local/built-in React & motion helpers are permitted.`
        });
      } else if (
        !target.startsWith('./') &&
        !target.startsWith('../') &&
        !ALLOWED_REACT_IMPORTS.has(target)
      ) {
        findings.push({
          severity: 'error',
          code: 'UNSUPPORTED_PACKAGE_IMPORT',
          file: fileLabel,
          line,
          message: `Unsupported external package "${target}". Supported imports: react, remotion (interpolate/spring), or relative local files.`
        });
      }
    }

    // 2. Dynamic require() calls
    const requireRegex = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    while ((m = requireRegex.exec(text)) !== null) {
      findings.push({
        severity: 'error',
        code: 'REQUIRE_BLOCKED',
        file: fileLabel,
        line: getLineNumberAt(text, m.index),
        message: `CommonJS require("${m[1]}") is not allowed in sandboxed Production Studio code.`
      });
    }

    // 3. Dynamic execution primitives
    const dynamicPatterns: Array<{ rx: RegExp; code: string; msg: string }> = [
      {
        rx: /\beval\s*\(/g,
        code: 'EVAL_BLOCKED',
        msg: 'Dynamic eval() execution is blocked for sandbox security.'
      },
      {
        rx: /\bnew\s+Function\s*\(/g,
        code: 'NEW_FUNCTION_BLOCKED',
        msg: 'Dynamic new Function() construction is blocked inside user code.'
      },
      {
        rx: /\b(?:process\.env|process\.exit|globalThis\.process|child_process)\b/g,
        code: 'PROCESS_ACCESS_BLOCKED',
        msg: 'Server process / environment access is prohibited inside video code.'
      },
      {
        rx: /\b(?:document\.cookie|window\.parent|window\.top|localStorage|sessionStorage|indexedDB)\b/g,
        code: 'BROWSER_STORAGE_ESCAPE_BLOCKED',
        msg: 'Accessing cookies, parent frames, or browser storage is blocked inside the video sandbox.'
      },
      {
        rx: /(?:X-VoiceLab-Session|Authorization\s*:)/gi,
        code: 'CREDENTIAL_REFERENCE_BLOCKED',
        msg: 'Auth headers or session token references are not permitted inside imported code.'
      },
      {
        rx: /\b(?:fetch\s*\(|new\s+XMLHttpRequest\b|new\s+WebSocket\b|new\s+EventSource\b|navigator\.sendBeacon\b)/g,
        code: 'NETWORK_CALL_BLOCKED',
        msg: 'Unrestricted network calls (fetch/XHR/WebSocket/EventSource/sendBeacon) are blocked in sandboxed video compositions.'
      },
      {
        rx: /(?:(?:window|globalThis|self)\s*\[\s*['"](?:eval|Function|fetch|XMLHttpRequest|WebSocket|localStorage|sessionStorage|cookie|parent|top|import)['"]\s*\]|Reflect\.construct\s*\(|\bimport\s*\()/g,
        code: 'DYNAMIC_ESCAPE_BLOCKED',
        msg: 'Computed property escapes (window["eval"]/globalThis["fetch"]), Reflect.construct, and dynamic import() are blocked.'
      },
      {
        rx: /(?:window\.parent|window\.top|self\.parent|self\.top)\.postMessage\b/g,
        code: 'PARENT_POSTMESSAGE_BLOCKED',
        msg: 'Direct parent/top postMessage calls are blocked from user video composition code.'
      },
      {
        rx: /dangerouslySetInnerHTML/g,
        code: 'RAW_HTML_INJECTION_BLOCKED',
        msg: 'dangerouslySetInnerHTML is blocked in sandboxed React scenes.'
      }
    ];

    for (const pat of dynamicPatterns) {
      let match: RegExpExecArray | null;
      while ((match = pat.rx.exec(text)) !== null) {
        findings.push({
          severity: 'error',
          code: pat.code,
          file: fileLabel,
          line: getLineNumberAt(text, match.index),
          message: pat.msg
        });
      }
    }
  }

  if (kind === 'html') {
    const extScript = /<script\b[^>]*\bsrc\s*=/gi;
    let m: RegExpExecArray | null;
    while ((m = extScript.exec(text)) !== null) {
      findings.push({
        severity: 'error',
        code: 'EXTERNAL_SCRIPT_BLOCKED',
        file: fileLabel,
        line: getLineNumberAt(text, m.index),
        message: 'External <script src="..."> tags are blocked. Embed deterministic frame logic directly in script.js instead.'
      });
    }
    const unsafeHtml = [
      { rx: /<iframe\b/gi, code: 'HTML_IFRAME_BLOCKED', msg: 'Nested <iframe> tags are blocked inside HTML scenes.' },
      { rx: /<object\b|<embed\b/gi, code: 'HTML_OBJECT_BLOCKED', msg: '<object>/<embed> tags are blocked inside HTML scenes.' },
      { rx: /<meta\b[^>]*http-equiv\s*=/gi, code: 'HTML_META_REFRESH_BLOCKED', msg: '<meta http-equiv> overrides are blocked inside HTML scenes.' },
      { rx: /\bon[a-z]+\s*=\s*['"]/gi, code: 'HTML_INLINE_HANDLER_BLOCKED', msg: 'Inline HTML event handlers (onclick/onload/etc.) are blocked.' },
      { rx: /(?:javascript|vbscript|data\s*:\s*text\/html)\s*:/gi, code: 'JAVASCRIPT_URI_BLOCKED', msg: 'Executable URIs (javascript:/vbscript:/data:text/html) are blocked inside HTML scenes.' }
    ];
    for (const pat of unsafeHtml) {
      let match: RegExpExecArray | null;
      while ((match = pat.rx.exec(text)) !== null) {
        findings.push({
          severity: 'error',
          code: pat.code,
          file: fileLabel,
          line: getLineNumberAt(text, match.index),
          message: pat.msg
        });
      }
    }
  }

  if (kind === 'css') {
    const cssUnsafe = [
      { rx: /@import\s+(?:url\s*\()?\s*['"]?https?:/gi, code: 'CSS_REMOTE_IMPORT_BLOCKED', msg: 'Remote CSS @import URLs are blocked by sandbox CSP.' },
      { rx: /expression\s*\(|javascript\s*:/gi, code: 'CSS_EXPRESSION_BLOCKED', msg: 'CSS expression() and javascript: URLs are blocked.' }
    ];
    for (const pat of cssUnsafe) {
      let match: RegExpExecArray | null;
      while ((match = pat.rx.exec(text)) !== null) {
        findings.push({
          severity: 'error',
          code: pat.code,
          file: fileLabel,
          line: getLineNumberAt(text, match.index),
          message: pat.msg
        });
      }
    }
  }

  if (kind === 'svg') {
    const svgUnsafe = [
      { rx: /<script\b/gi, code: 'SVG_SCRIPT_BLOCKED', msg: 'SVG <script> elements are strictly blocked.' },
      { rx: /<foreignObject\b/gi, code: 'SVG_FOREIGN_OBJECT_BLOCKED', msg: 'SVG <foreignObject> elements are blocked for XSS protection.' },
      { rx: /<iframe\b|<object\b|<embed\b/gi, code: 'SVG_EMBED_BLOCKED', msg: 'Embedded frames/objects inside SVG are blocked.' },
      { rx: /\son[a-z]+\s*=/gi, code: 'SVG_EVENT_HANDLER_BLOCKED', msg: 'Inline event attributes (onload/onclick/etc.) inside SVG are blocked.' },
      { rx: /(?:javascript|vbscript)\s*:/gi, code: 'SVG_JAVASCRIPT_URI_BLOCKED', msg: 'javascript:/vbscript: links inside SVG are blocked.' },
      { rx: /<(?:use|animate|set)\b[^>]*(?:href|xlink:href)\s*=\s*['"]\s*(?:https?:|javascript:)/gi, code: 'SVG_REMOTE_REF_BLOCKED', msg: 'Remote or executable <use>/<animate> SVG href references are blocked.' }
    ];
    for (const pat of svgUnsafe) {
      let match: RegExpExecArray | null;
      while ((match = pat.rx.exec(text)) !== null) {
        findings.push({
          severity: 'error',
          code: pat.code,
          file: fileLabel,
          line: getLineNumberAt(text, match.index),
          message: pat.msg
        });
      }
    }
  }

  return findings;
}

function preprocessCodeForSucraseValidation(rawSource: string): string {
  const withoutImports = rawSource
    .replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '')
    .replace(/^\s*import\s+['"][^'"]+['"];?\s*$/gm, '');
  return withoutImports
    .replace(/export\s+default\s+function\s+([A-Za-z0-9_]+)/g, 'const __DEFAULT_EXPORT__ = function $1')
    .replace(/export\s+default\s+function\s*\(/g, 'const __DEFAULT_EXPORT__ = function (')
    .replace(/export\s+default\s+/g, 'const __DEFAULT_EXPORT__ = ')
    .replace(/export\s+(const|let|var|function|class)\s+/g, '$1 ');
}

function parseSucraseErrorLocation(message: string): { line?: number; column?: number } {
  const locMatch = message.match(/\((\d+):(\d+)\)/);
  if (!locMatch) return {};
  return {
    line: Number(locMatch[1]),
    column: Number(locMatch[2])
  };
}

/**
 * Validates all project source code files using Sucrase static AST/transpile parsing
 * and security scanning — NEVER executes untrusted code on the server.
 */
export function validateProductionCodeBundle(params: {
  entryMode?: ProductionEntryMode;
  reactCode?: string;
  htmlCode?: string;
  cssCode?: string;
  jsCode?: string;
  svgMarkup?: string;
  scenesJson?: string;
  reactComponents?: ProductionReactComponentFile[];
}): ProductionCodeValidationReport {
  const entryMode: ProductionEntryMode =
    params.entryMode === 'html' || params.entryMode === 'scene-json' ? params.entryMode : 'react';

  const issues: ProductionCodeValidationIssue[] = [];
  const securityFindings: ProductionSecurityFinding[] = [];
  let compiledJsLength = 0;

  // 1. Security scan across all code tabs
  if (params.reactCode) {
    securityFindings.push(...scanUntrustedStudioCode(params.reactCode, 'App.tsx', 'code'));
  }
  for (const cmp of params.reactComponents || []) {
    if (cmp.code && cmp.code !== params.reactCode) {
      securityFindings.push(
        ...scanUntrustedStudioCode(cmp.code, cmp.filePath || `${cmp.name}.tsx`, 'code')
      );
    }
  }
  if (params.jsCode) {
    securityFindings.push(...scanUntrustedStudioCode(params.jsCode, 'script.js', 'code'));
  }
  if (params.htmlCode) {
    securityFindings.push(...scanUntrustedStudioCode(params.htmlCode, 'index.html', 'html'));
  }
  if (params.cssCode) {
    securityFindings.push(...scanUntrustedStudioCode(params.cssCode, 'styles.css', 'css'));
  }
  if (params.svgMarkup) {
    securityFindings.push(...scanUntrustedStudioCode(params.svgMarkup, 'emblem.svg', 'svg'));
  }

  for (const sf of securityFindings) {
    issues.push({
      file: sf.file || 'code',
      severity: sf.severity,
      message: sf.message,
      line: sf.line,
      code: sf.code
    });
  }

  // 2. Validate React / TSX compilation via Sucrase
  if (params.reactCode && params.reactCode.trim()) {
    try {
      const prepared = preprocessCodeForSucraseValidation(params.reactCode);
      const out = transform(prepared, { transforms: ['typescript', 'jsx'] });
      if (entryMode === 'react') {
        compiledJsLength += out.code.length;
      }
    } catch (err: any) {
      const msg = err?.message ? String(err.message) : 'Invalid React/TSX syntax.';
      const loc = parseSucraseErrorLocation(msg);
      issues.push({
        file: 'App.tsx',
        severity: 'error',
        message: msg,
        line: loc.line,
        column: loc.column,
        code: 'TSX_SYNTAX_ERROR'
      });
    }
  }

  for (const cmp of params.reactComponents || []) {
    if (!cmp.code || !cmp.code.trim() || cmp.code.trim() === (params.reactCode || '').trim()) {
      continue;
    }
    try {
      const prepared = preprocessCodeForSucraseValidation(cmp.code);
      const out = transform(prepared, { transforms: ['typescript', 'jsx'] });
      if (entryMode === 'react') {
        compiledJsLength += out.code.length;
      }
    } catch (err: any) {
      const msg = err?.message ? String(err.message) : 'Invalid component TSX syntax.';
      const loc = parseSucraseErrorLocation(msg);
      issues.push({
        file: cmp.filePath || `${cmp.name}.tsx`,
        severity: 'error',
        message: msg,
        line: loc.line,
        column: loc.column,
        code: 'COMPONENT_SYNTAX_ERROR'
      });
    }
  }

  // 3. Validate JS hook compilation via Sucrase
  if (params.jsCode && params.jsCode.trim()) {
    try {
      const prepared = preprocessCodeForSucraseValidation(params.jsCode);
      const out = transform(prepared, { transforms: ['typescript'] });
      if (entryMode === 'html') {
        compiledJsLength += out.code.length;
      }
    } catch (err: any) {
      const msg = err?.message ? String(err.message) : 'Invalid JavaScript/TypeScript syntax.';
      const loc = parseSucraseErrorLocation(msg);
      issues.push({
        file: 'script.js',
        severity: 'error',
        message: msg,
        line: loc.line,
        column: loc.column,
        code: 'JS_SYNTAX_ERROR'
      });
    }
  }

  // 4. Validate SVG root tag when provided
  if (params.svgMarkup && params.svgMarkup.trim()) {
    const trimmedSvg = params.svgMarkup.trim();
    if (!/<svg[\s>]/i.test(trimmedSvg) || !/<\/svg>/i.test(trimmedSvg)) {
      issues.push({
        file: 'emblem.svg',
        severity: 'error',
        message: 'SVG markup must contain valid opening <svg ...> and closing </svg> tags.',
        code: 'INVALID_SVG_STRUCTURE'
      });
    }
  }

  // 5. Validate scenes.json structure if provided
  if (params.scenesJson !== undefined && params.scenesJson.trim()) {
    try {
      const parsed = JSON.parse(params.scenesJson);
      if (!Array.isArray(parsed)) {
        issues.push({
          file: 'scenes.json',
          severity: 'error',
          message: 'scenes.json root value must be a JSON array of scene objects.',
          code: 'SCENES_NOT_ARRAY'
        });
      } else {
        parsed.forEach((sc, idx) => {
          if (!sc || typeof sc !== 'object') {
            issues.push({
              file: 'scenes.json',
              severity: 'error',
              message: `Scene at index ${idx} must be an object.`,
              code: 'SCENE_INVALID'
            });
            return;
          }
          if (!sc.sceneId || typeof sc.sceneId !== 'string') {
            issues.push({
              file: 'scenes.json',
              severity: 'error',
              message: `Scene #${idx + 1} is missing a valid string "sceneId".`,
              code: 'SCENE_ID_MISSING'
            });
          }
          if (typeof sc.durationMs !== 'number' || sc.durationMs < 100) {
            issues.push({
              file: 'scenes.json',
              severity: 'error',
              message: `Scene "${sc.sceneId || idx + 1}" requires numeric durationMs >= 100.`,
              code: 'SCENE_DURATION_INVALID'
            });
          }
          if (!Array.isArray(sc.layers)) {
            issues.push({
              file: 'scenes.json',
              severity: 'error',
              message: `Scene "${sc.sceneId || idx + 1}" requires a "layers" array.`,
              code: 'SCENE_LAYERS_MISSING'
            });
          }
        });
      }
    } catch (err: any) {
      issues.push({
        file: 'scenes.json',
        severity: 'error',
        message: err?.message ? String(err.message) : 'Invalid scenes.json syntax.',
        code: 'SCENES_JSON_PARSE_ERROR'
      });
    }
  }

  const hasError = issues.some((i) => i.severity === 'error');
  return {
    valid: !hasError,
    entryMode,
    compiledJsLength,
    issues,
    securityFindings,
    checkedAt: new Date().toISOString()
  };
}

function stripTagsClean(raw: string): string {
  return raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function extractColorFromCode(text: string, fallback: string): string {
  const bgMatch =
    text.match(/background(?:Color)?\s*:\s*['"`](#[0-9a-fA-F]{3,8}|rgba?\([^)]+\))['"`]/) ||
    text.match(/background(?:-color)?\s*:\s*(#[0-9a-fA-F]{3,8}|rgba?\([^)]+\))/i);
  return bgMatch?.[1]?.trim() || fallback;
}

function extractSvgBlocksFromHtml(html: string): string[] {
  const out: string[] = [];
  const rx = /<svg\b[\s\S]*?<\/svg>/gi;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(html)) !== null) {
    out.push(m[0]);
    if (out.length >= 10) break;
  }
  return out;
}

function extractTextBlocksFromMarkup(markup: string): Array<{ tag: string; text: string; fontSize: number }> {
  const results: Array<{ tag: string; text: string; fontSize: number }> = [];
  const seen = new Set<string>();

  const collectFromRegex = (rx: RegExp, fallbackTag?: string) => {
    let m: RegExpExecArray | null;
    while ((m = rx.exec(markup)) !== null) {
      const tag = (fallbackTag || m[1]).toLowerCase();
      const inner = fallbackTag ? m[1] : m[2];
      if (/<(div|section|h1|h2|p)\b/i.test(inner)) continue;
      const text = stripTagsClean(inner.replace(/\{[^}]*\}/g, ' ').trim());
      if (!text || text.length < 2 || text.length > 260) continue;
      if (seen.has(text)) continue;
      seen.add(text);
      const fontSize = tag === 'h1' ? 72 : tag === 'h2' ? 54 : tag === 'h3' ? 42 : 34;
      results.push({ tag, text, fontSize });
      if (results.length >= 6) break;
    }
  };

  // Pass 1: Semantic text elements (never swallowed by outer layout <div> wrappers)
  collectFromRegex(/<(h1|h2|h3|p|span)\b[^>]*>([\s\S]*?)<\/\1>/gi);

  // Pass 2: Leaf <div> text nodes if needed
  if (results.length < 6) {
    collectFromRegex(/<div\b[^>]*>([^<]+)<\/div>/gi, 'div');
  }

  return results;
}

/**
 * Extracts or updates editable ProductionScenes & Layers from HTML/CSS/JS or React/TSX code
 * while strictly preserving existing Visual Editor non-code layers (images, audio, video, user layers).
 */
export function extractEditableScenesFromCode(params: {
  entryMode: ProductionEntryMode;
  reactCode?: string;
  htmlCode?: string;
  cssCode?: string;
  jsCode?: string;
  svgGraphics?: ProductionSvgGraphic[];
  existingScenes?: ProductionScene[];
  compWidth: number;
  compHeight: number;
}): { scenes: ProductionScene[]; svgGraphics: ProductionSvgGraphic[] } {
  const nowIso = new Date().toISOString();
  const { compWidth, compHeight } = params;
  const existing = Array.isArray(params.existingScenes) ? params.existingScenes : [];
  const nextSvgs: ProductionSvgGraphic[] = [...(params.svgGraphics || [])];

  // Check for explicit @voicelab-scenes JSON annotation block inside code
  const combinedSource =
    params.entryMode === 'html'
      ? `${params.htmlCode || ''}\n${params.cssCode || ''}\n${params.jsCode || ''}`
      : `${params.reactCode || ''}`;

  const annotationMatch = combinedSource.match(
    /\/\*\s*@voicelab-scenes\s*([\s\S]*?)@end-voicelab-scenes\s*\*\//
  );
  if (annotationMatch?.[1]) {
    try {
      const parsed = JSON.parse(annotationMatch[1].trim());
      if (Array.isArray(parsed) && parsed.length > 0) {
        return {
          scenes: parsed as ProductionScene[],
          svgGraphics: nextSvgs
        };
      }
    } catch {
      // Fall through to heuristic extraction
    }
  }

  const primaryMarkup =
    params.entryMode === 'html' ? params.htmlCode || '' : params.reactCode || '';
  const bg = extractColorFromCode(
    `${params.cssCode || ''}\n${primaryMarkup}`,
    existing[0]?.backgroundColor || '#0B1512'
  );

  // Extract inline SVGs from HTML if present
  if (params.entryMode === 'html' && params.htmlCode) {
    const inlineSvgs = extractSvgBlocksFromHtml(params.htmlCode);
    inlineSvgs.forEach((markup, idx) => {
      const already = nextSvgs.some((s) => s.svgMarkup.trim() === markup.trim());
      if (!already) {
        nextSvgs.push({
          id: `svg_extracted_${idx + 1}_${Date.now().toString(36)}`,
          name: `Inline SVG #${idx + 1}`,
          svgMarkup: markup,
          width: 140,
          height: 140,
          updatedAt: nowIso
        });
      }
    });
  }

  const extractedTexts = extractTextBlocksFromMarkup(primaryMarkup);
  const baseScene = existing[0];
  const baseDuration = baseScene?.durationMs || 5000;

  // Preserve user-created or media layers from Visual Editor when re-syncing from code
  const preservedVisualLayers = (baseScene?.layers || []).filter(
    (l) => !String(l.props?.codeSynced || '') && l.type !== 'react-component'
  );

  const syncedLayers: ProductionLayer[] = [];
  let zCursor = 1;

  // Background layer
  syncedLayers.push({
    layerId: 'layer_code_bg',
    type: 'background',
    name: 'Code Stage Background',
    visible: true,
    locked: false,
    x: 0,
    y: 0,
    width: compWidth,
    height: compHeight,
    rotationDeg: 0,
    opacity: 1,
    zIndex: zCursor++,
    startMs: 0,
    endMs: baseDuration,
    props: {
      backgroundColor: bg,
      codeSynced: true
    }
  });

  if (params.entryMode === 'react') {
    syncedLayers.push({
      layerId: 'layer_code_react_root',
      type: 'react-component',
      name: 'React Composition Root',
      visible: true,
      locked: false,
      x: 0,
      y: 0,
      width: compWidth,
      height: compHeight,
      rotationDeg: 0,
      opacity: 1,
      zIndex: zCursor++,
      startMs: 0,
      endMs: baseDuration,
      props: {
        componentName: 'MainComposition',
        codeSynced: true
      }
    });
  }

  extractedTexts.forEach((item, idx) => {
    const yPos = Math.round(compHeight * 0.24) + idx * Math.round(item.fontSize * 1.65);
    syncedLayers.push({
      layerId: `layer_code_text_${idx + 1}`,
      type: 'text',
      name: `Code ${item.tag.toUpperCase()} #${idx + 1}`,
      visible: true,
      locked: false,
      x: Math.round(compWidth * 0.08),
      y: Math.min(compHeight - 160, yPos),
      width: Math.round(compWidth * 0.84),
      height: Math.round(item.fontSize * 1.9),
      rotationDeg: 0,
      opacity: 1,
      zIndex: zCursor++,
      startMs: 0,
      endMs: baseDuration,
      props: {
        text: item.text,
        fontSize: item.fontSize,
        fontWeight: item.tag === 'h1' || item.tag === 'h2' ? 700 : 500,
        color: idx === 0 ? '#F4F8F5' : '#A2B5AA',
        fontFamily: 'Hind Siliguri, Plus Jakarta Sans, sans-serif',
        textAlign: 'left',
        animation: 'fade-in',
        codeSynced: true
      }
    });
  });

  // Attach primary SVG if extracted and not already present in preservedVisualLayers
  if (nextSvgs.length > 0 && !preservedVisualLayers.some((l) => l.type === 'svg')) {
    syncedLayers.push({
      layerId: 'layer_code_svg_1',
      type: 'svg',
      name: nextSvgs[0].name || 'SVG Graphic',
      visible: true,
      locked: false,
      x: Math.round(compWidth * 0.08),
      y: Math.round(compHeight * 0.1),
      width: nextSvgs[0].width || 120,
      height: nextSvgs[0].height || 120,
      rotationDeg: 0,
      opacity: 1,
      zIndex: zCursor++,
      startMs: 0,
      endMs: baseDuration,
      props: {
        svgId: nextSvgs[0].id,
        svgMarkup: nextSvgs[0].svgMarkup,
        codeSynced: true
      }
    });
  }

  // Re-append preserved Visual Editor layers with higher zIndex so user edits never disappear
  for (const pl of preservedVisualLayers) {
    if (pl.type === 'background') continue;
    syncedLayers.push({
      ...pl,
      zIndex: Math.max(zCursor++, pl.zIndex || zCursor)
    });
  }

  const firstScene: ProductionScene = {
    sceneId: baseScene?.sceneId || 'scene_1',
    title: baseScene?.title || (params.entryMode === 'html' ? 'HTML/CSS/JS Scene' : 'React Code Scene'),
    order: 0,
    durationMs: baseDuration,
    backgroundColor: bg,
    layers: syncedLayers,
    transitionIn: baseScene?.transitionIn || {
      transitionId: 'tr_sync_in',
      type: 'fade',
      durationMs: 400,
      easing: 'ease-out'
    },
    transitionOut: baseScene?.transitionOut,
    notes: baseScene?.notes || 'Synchronized editable scene'
  };

  return {
    scenes: [firstScene, ...existing.slice(1)],
    svgGraphics: nextSvgs
  };
}

/**
 * Injects or updates a clean @voicelab-scenes sync annotation block in code
 * so Visual Editor changes round-trip cleanly alongside source code without breaking compilation.
 */
export function buildCodeWithVisualSceneSyncComment(
  rawCode: string,
  scenes: ProductionScene[]
): string {
  const cleanJson = JSON.stringify(
    scenes.map((sc) => ({
      sceneId: sc.sceneId,
      title: sc.title,
      order: sc.order,
      durationMs: sc.durationMs,
      backgroundColor: sc.backgroundColor,
      layers: sc.layers,
      transitionIn: sc.transitionIn,
      transitionOut: sc.transitionOut,
      notes: sc.notes
    })),
    null,
    2
  );
  const block = `/* @voicelab-scenes\n${cleanJson}\n@end-voicelab-scenes */`;
  const existingRx = /\/\*\s*@voicelab-scenes[\s\S]*?@end-voicelab-scenes\s*\*\//;
  if (existingRx.test(rawCode)) {
    return rawCode.replace(existingRx, block);
  }
  const trimmed = String(rawCode || '').trimEnd();
  return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
}

function buildTimelineFromScenes(
  scenes: ProductionScene[],
  fps: 24 | 30 | 60,
  width: number,
  height: number,
  existingTimeline?: ProductionTimeline
): ProductionTimeline {
  let cursorMs = 0;
  const videoClips = scenes.map((sc, idx) => {
    const dur = Math.max(250, Math.round(Number(sc.durationMs) || 4000));
    const clip = {
      clipId: `clip_${sc.sceneId}_${idx + 1}`,
      sceneId: sc.sceneId,
      label: sc.title || `Scene ${idx + 1}`,
      startMs: cursorMs,
      durationMs: dur
    };
    cursorMs += dur;
    return clip;
  });

  const nonVideoTracks = (existingTimeline?.tracks || []).filter((t) => t.kind !== 'video');
  return {
    fps,
    width,
    height,
    totalDurationMs: Math.max(250, cursorMs),
    tracks: [
      {
        trackId: 'track_video_main',
        name: 'Video Scenes',
        kind: 'video',
        muted: false,
        locked: false,
        clips: videoClips
      },
      ...(nonVideoTracks.length > 0
        ? nonVideoTracks
        : [
            {
              trackId: 'track_audio_voice',
              name: 'Voiceover & Music',
              kind: 'audio' as const,
              muted: false,
              locked: false,
              clips: []
            },
            {
              trackId: 'track_subtitles',
              name: 'Subtitles',
              kind: 'subtitle' as const,
              muted: false,
              locked: false,
              clips: []
            }
          ])
    ]
  };
}

function detectFormat(input: ProductionInterpreterInput): Exclude<ProductionAiSourceFormat, 'auto'> {
  if (input.format && input.format !== 'auto') {
    return input.format;
  }
  if (input.manifest && typeof input.manifest === 'object') {
    return 'manifest-json';
  }
  if (Array.isArray(input.scenes) && input.scenes.length > 0) {
    return 'scene-json';
  }
  if (input.svgMarkup && input.svgMarkup.trim()) {
    return 'svg-graphic';
  }
  if (input.srtContent && input.srtContent.trim()) {
    return 'srt-subtitle';
  }
  if (input.reactCode && input.reactCode.trim()) {
    return 'react-tsx';
  }
  if (input.htmlCode && input.htmlCode.trim()) {
    return 'html-css-js';
  }

  const raw = String(input.rawInput || '').trim();
  if (!raw) return 'manifest-json';

  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return 'scene-json';
      if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>;
        if (typeof obj.mode === 'string' && ('layerPatch' in obj || 'scenePatch' in obj || 'codePatch' in obj || 'textPatch' in obj || 'animationPatch' in obj)) {
          return 'ai-patch';
        }
        if (Array.isArray(obj.scenes) && !('sourceCode' in obj) && !('schemaVersion' in obj)) {
          return 'scene-json';
        }
      }
    } catch {
      // Let manifest-json report exact JSON parse error
    }
    return 'manifest-json';
  }
  if (/^\s*<svg[\s>]/i.test(raw)) {
    return 'svg-graphic';
  }
  if (/\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->/.test(raw)) {
    return 'srt-subtitle';
  }
  if (
    /^\s*(?:<!doctype\s+html|<html|<div|<section|<style|<main)/i.test(raw) &&
    !/\bexport\s+(?:const|default|function)\b/.test(raw)
  ) {
    return 'html-css-js';
  }
  return 'react-tsx';
}

function summarizeScenes(scenes: ProductionScene[]): ProductionInterpretedSceneSummary[] {
  return scenes.map((sc) => ({
    sceneId: sc.sceneId,
    title: sc.title,
    durationMs: sc.durationMs,
    layerCount: sc.layers.length,
    layerTypes: Array.from(new Set(sc.layers.map((l) => l.type)))
  }));
}

/**
 * Phase 5 AI Project Interpreter:
 * Analyzes AI-generated JSON, HTML/CSS/JS, React/TSX, SVG, SRT, or Scene JSON
 * and transforms it into a validated, editable Production Studio structure.
 * Never executes untrusted code and loudly reports unsupported/invalid inputs.
 */
export function interpretAiInputToStudioBundle(
  input: ProductionInterpreterInput
): ProductionInterpretedResult {
  const detectedFormat = detectFormat(input);
  const aspectRatio: ProductionAspectRatio = input.aspectRatio || '16:9';
  const fps: 24 | 30 | 60 = input.fps || 30;
  const dims = dimensionsForRatio(aspectRatio);
  const nowIso = new Date().toISOString();
  const warnings: string[] = [];
  const errors: string[] = [];
  const securityFindings: ProductionSecurityFinding[] = [];

  const projectName = String(input.name || '').trim();

  // 1. HTML / CSS / JS Interpreter
  if (detectedFormat === 'html-css-js') {
    const rawHtml = String(input.htmlCode ?? input.rawInput ?? '').trim();
    let htmlCode = rawHtml;
    let cssCode = String(input.cssCode || '');
    let jsCode = String(input.jsCode || '');

    if (!htmlCode && !cssCode && !jsCode) {
      return {
        valid: false,
        detectedFormat,
        entryMode: 'html',
        sceneSummaries: [],
        extractedLayerCount: 0,
        errors: ['HTML/CSS/JS input is empty.'],
        warnings: [],
        securityFindings: []
      };
    }

    // Separate embedded <style> and inline <script> cleanly if pasted in one document
    const externalScriptRx = /<script\b[^>]*\bsrc\s*=/i;
    if (externalScriptRx.test(htmlCode)) {
      securityFindings.push(...scanUntrustedStudioCode(htmlCode, 'index.html', 'html'));
      return {
        valid: false,
        detectedFormat,
        entryMode: 'html',
        sceneSummaries: [],
        extractedLayerCount: 0,
        errors: ['External <script src="..."> tags are unsupported and blocked for sandbox safety.'],
        warnings,
        securityFindings
      };
    }

    const styleBlocks: string[] = [];
    htmlCode = htmlCode.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (_, inner) => {
      if (inner.trim()) styleBlocks.push(inner.trim());
      return '';
    });
    if (styleBlocks.length > 0 && !cssCode.trim()) {
      cssCode = styleBlocks.join('\n\n');
    }

    const scriptBlocks: string[] = [];
    htmlCode = htmlCode.replace(/<script\b[^>]*>([\s\S]*?)<\/script>/gi, (_, inner) => {
      if (inner.trim()) scriptBlocks.push(inner.trim());
      return '';
    });
    if (scriptBlocks.length > 0 && !jsCode.trim()) {
      jsCode = scriptBlocks.join('\n\n');
    }

    // Strip outer <html>/<head>/<body> wrapper if user pasted full document
    const bodyMatch = htmlCode.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
    if (bodyMatch?.[1]) {
      htmlCode = bodyMatch[1].trim();
    }

    const val = validateProductionCodeBundle({
      entryMode: 'html',
      htmlCode,
      cssCode,
      jsCode
    });
    if (!val.valid) {
      return {
        valid: false,
        detectedFormat,
        entryMode: 'html',
        sceneSummaries: [],
        extractedLayerCount: 0,
        errors: val.issues.map((i) => `${i.file}${i.line ? `:${i.line}` : ''}: ${i.message}`),
        warnings,
        securityFindings: val.securityFindings
      };
    }

    const extracted = extractEditableScenesFromCode({
      entryMode: 'html',
      htmlCode,
      cssCode,
      jsCode,
      compWidth: dims.width,
      compHeight: dims.height
    });

    const scenes = extracted.scenes;
    const timeline = buildTimelineFromScenes(scenes, fps, dims.width, dims.height);
    const extractedLayerCount = scenes.reduce((acc, s) => acc + s.layers.length, 0);

    return {
      valid: true,
      detectedFormat,
      entryMode: 'html',
      sceneSummaries: summarizeScenes(scenes),
      extractedLayerCount,
      errors: [],
      warnings,
      securityFindings: val.securityFindings,
      projectPayload: {
        name: projectName || 'Imported HTML Motion Project',
        description:
          String(input.description || '').trim() ||
          'Interpreted from HTML/CSS/JS source with synchronized editable layers.',
        tags: ['ai-bridge', 'html-css-js'],
        sourceCode: {
          entryMode: 'html',
          reactCode: '',
          htmlCode,
          cssCode,
          jsCode
        },
        reactComponents: [],
        svgGraphics: extracted.svgGraphics,
        images: [],
        videoAssets: [],
        audioAssets: [],
        fonts: [
          { id: 'font_plus_jakarta', family: 'Plus Jakarta Sans', source: 'google', weights: [400, 600, 700] },
          { id: 'font_hind_siliguri', family: 'Hind Siliguri', source: 'google', weights: [400, 600, 700] }
        ],
        scenes,
        timeline,
        transitions: [],
        subtitles: {
          enabled: true,
          stylePreset: 'clean-bottom',
          fontFamily: 'Hind Siliguri',
          fontSizePx: 36,
          primaryColor: '#F4F8F5',
          backgroundColor: 'rgba(11, 21, 18, 0.78)',
          position: 'bottom',
          items: []
        },
        animationSettings: {
          easingPreset: 'smooth',
          defaultMotionDurationMs: 500,
          springDamping: 16,
          springStiffness: 180,
          enableMotionBlur: false
        },
        renderConfig: {
          aspectRatio,
          width: dims.width,
          height: dims.height,
          fps,
          format: 'mp4',
          quality: 'standard',
          targetExecutor: 'browser',
          codec: 'h264',
          audioBitrateKbps: 192
        },
        aiMetadata: {
          provider: input.providerLabel || 'AI Bridge',
          model: input.modelLabel || 'External AI',
          promptSummary: input.promptSummary || 'HTML/CSS/JS import',
          generatedAt: nowIso,
          importedVia: 'ai-bridge'
        }
      }
    };
  }

  // 2. React / TSX Scene Interpreter
  if (detectedFormat === 'react-tsx') {
    const reactCode = String(input.reactCode ?? input.rawInput ?? '').trim();
    if (!reactCode) {
      return {
        valid: false,
        detectedFormat,
        entryMode: 'react',
        sceneSummaries: [],
        extractedLayerCount: 0,
        errors: ['React/TSX code input is empty.'],
        warnings: [],
        securityFindings: []
      };
    }

    const val = validateProductionCodeBundle({
      entryMode: 'react',
      reactCode,
      cssCode: input.cssCode || ''
    });
    if (!val.valid) {
      return {
        valid: false,
        detectedFormat,
        entryMode: 'react',
        sceneSummaries: [],
        extractedLayerCount: 0,
        errors: val.issues.map((i) => `${i.file}${i.line ? `:${i.line}` : ''}: ${i.message}`),
        warnings,
        securityFindings: val.securityFindings
      };
    }

    if (!/MainComposition|export\s+default/i.test(reactCode)) {
      warnings.push(
        'No MainComposition or default export found — sandbox expects MainComposition or default export component.'
      );
    }

    const extracted = extractEditableScenesFromCode({
      entryMode: 'react',
      reactCode,
      cssCode: input.cssCode || '',
      compWidth: dims.width,
      compHeight: dims.height
    });
    const scenes = extracted.scenes;
    const timeline = buildTimelineFromScenes(scenes, fps, dims.width, dims.height);

    return {
      valid: true,
      detectedFormat,
      entryMode: 'react',
      sceneSummaries: summarizeScenes(scenes),
      extractedLayerCount: scenes.reduce((acc, s) => acc + s.layers.length, 0),
      errors: [],
      warnings,
      securityFindings: val.securityFindings,
      projectPayload: {
        name: projectName || 'Imported React Scene Project',
        description:
          String(input.description || '').trim() ||
          'Interpreted from React/TSX composition with editable Scene layers.',
        tags: ['ai-bridge', 'react-tsx'],
        sourceCode: {
          entryMode: 'react',
          reactCode,
          htmlCode: '',
          cssCode: String(input.cssCode || ''),
          jsCode: ''
        },
        reactComponents: [
          {
            id: 'cmp_main',
            name: 'MainComposition',
            filePath: 'src/App.tsx',
            code: reactCode,
            updatedAt: nowIso
          }
        ],
        svgGraphics: extracted.svgGraphics,
        images: [],
        videoAssets: [],
        audioAssets: [],
        fonts: [
          { id: 'font_plus_jakarta', family: 'Plus Jakarta Sans', source: 'google', weights: [400, 600, 700] },
          { id: 'font_hind_siliguri', family: 'Hind Siliguri', source: 'google', weights: [400, 600, 700] }
        ],
        scenes,
        timeline,
        transitions: [],
        subtitles: {
          enabled: true,
          stylePreset: 'clean-bottom',
          fontFamily: 'Hind Siliguri',
          fontSizePx: 36,
          primaryColor: '#F4F8F5',
          backgroundColor: 'rgba(11, 21, 18, 0.78)',
          position: 'bottom',
          items: []
        },
        animationSettings: {
          easingPreset: 'smooth',
          defaultMotionDurationMs: 500,
          springDamping: 16,
          springStiffness: 180,
          enableMotionBlur: false
        },
        renderConfig: {
          aspectRatio,
          width: dims.width,
          height: dims.height,
          fps,
          format: 'mp4',
          quality: 'standard',
          targetExecutor: 'browser',
          codec: 'h264',
          audioBitrateKbps: 192
        },
        aiMetadata: {
          provider: input.providerLabel || 'AI Bridge',
          model: input.modelLabel || 'External AI',
          promptSummary: input.promptSummary || 'React/TSX import',
          generatedAt: nowIso,
          importedVia: 'ai-bridge'
        }
      }
    };
  }

  // 3. SVG Graphics Interpreter
  if (detectedFormat === 'svg-graphic') {
    const svgMarkup = String(input.svgMarkup ?? input.rawInput ?? '').trim();
    const val = validateProductionCodeBundle({
      entryMode: 'scene-json',
      svgMarkup
    });
    if (!val.valid) {
      return {
        valid: false,
        detectedFormat,
        entryMode: 'scene-json',
        sceneSummaries: [],
        extractedLayerCount: 0,
        errors: val.issues.map((i) => `${i.file}: ${i.message}`),
        warnings,
        securityFindings: val.securityFindings
      };
    }

    const svgId = `svg_import_${Date.now().toString(36)}`;
    const scenes: ProductionScene[] = [
      {
        sceneId: 'scene_svg_1',
        title: 'SVG Vector Scene',
        order: 0,
        durationMs: 5000,
        backgroundColor: '#0B1512',
        layers: [
          {
            layerId: 'layer_svg_bg',
            type: 'background',
            name: 'Stage Background',
            visible: true,
            locked: false,
            x: 0,
            y: 0,
            width: dims.width,
            height: dims.height,
            rotationDeg: 0,
            opacity: 1,
            zIndex: 1,
            startMs: 0,
            endMs: 5000,
            props: { backgroundColor: '#0B1512' }
          },
          {
            layerId: 'layer_svg_main',
            type: 'svg',
            name: projectName || 'Imported SVG Vector',
            visible: true,
            locked: false,
            x: Math.round(dims.width * 0.25),
            y: Math.round(dims.height * 0.2),
            width: Math.round(dims.width * 0.5),
            height: Math.round(dims.height * 0.6),
            rotationDeg: 0,
            opacity: 1,
            zIndex: 2,
            startMs: 0,
            endMs: 5000,
            props: {
              svgId,
              svgMarkup,
              animation: 'scale-in'
            }
          }
        ]
      }
    ];
    const timeline = buildTimelineFromScenes(scenes, fps, dims.width, dims.height);

    return {
      valid: true,
      detectedFormat,
      entryMode: 'scene-json',
      sceneSummaries: summarizeScenes(scenes),
      extractedLayerCount: 2,
      errors: [],
      warnings,
      securityFindings: [],
      projectPayload: {
        name: projectName || 'Imported SVG Vector Scene',
        description: String(input.description || '').trim() || 'Editable SVG graphic scene imported via AI Bridge.',
        tags: ['ai-bridge', 'svg'],
        sourceCode: {
          entryMode: 'scene-json',
          reactCode: '',
          htmlCode: '',
          cssCode: '',
          jsCode: ''
        },
        reactComponents: [],
        svgGraphics: [
          {
            id: svgId,
            name: projectName || 'Imported SVG',
            svgMarkup,
            width: 512,
            height: 512,
            updatedAt: nowIso
          }
        ],
        images: [],
        videoAssets: [],
        audioAssets: [],
        fonts: [
          { id: 'font_plus_jakarta', family: 'Plus Jakarta Sans', source: 'google', weights: [400, 600, 700] }
        ],
        scenes,
        timeline,
        transitions: [],
        subtitles: {
          enabled: false,
          stylePreset: 'clean-bottom',
          fontFamily: 'Plus Jakarta Sans',
          fontSizePx: 36,
          primaryColor: '#F4F8F5',
          backgroundColor: 'rgba(11, 21, 18, 0.78)',
          position: 'bottom',
          items: []
        },
        animationSettings: {
          easingPreset: 'smooth',
          defaultMotionDurationMs: 500,
          springDamping: 16,
          springStiffness: 180,
          enableMotionBlur: false
        },
        renderConfig: {
          aspectRatio,
          width: dims.width,
          height: dims.height,
          fps,
          format: 'mp4',
          quality: 'standard',
          targetExecutor: 'browser',
          codec: 'h264',
          audioBitrateKbps: 192
        },
        aiMetadata: {
          provider: input.providerLabel || 'AI Bridge',
          model: input.modelLabel || 'External AI',
          promptSummary: 'SVG graphic import',
          generatedAt: nowIso,
          importedVia: 'ai-bridge'
        }
      }
    };
  }

  // 4. SRT Subtitle Interpreter
  if (detectedFormat === 'srt-subtitle') {
    const rawSrt = String(input.srtContent ?? input.rawInput ?? '').trim();
    const cues = parseSrtContent(rawSrt);
    if (cues.length === 0) {
      return {
        valid: false,
        detectedFormat,
        entryMode: 'scene-json',
        sceneSummaries: [],
        extractedLayerCount: 0,
        errors: ['No valid SRT/VTT subtitle cues found. Expected timestamps like "00:00:01,000 --> 00:00:03,500".'],
        warnings: [],
        securityFindings: []
      };
    }

    const totalMs = Math.max(4000, cues[cues.length - 1].endTimeMs + 500);
    const subCfg = {
      enabled: true,
      stylePreset: 'bengali-caption' as const,
      fontFamily: 'Hind Siliguri',
      fontSizePx: 40,
      primaryColor: '#F4F8F5',
      backgroundColor: 'rgba(11, 21, 18, 0.82)',
      position: 'bottom' as const,
      sourceSrt: rawSrt,
      items: cues
    };

    const textLayers = createSubtitleTextLayersFromCues({
      cues,
      subtitleConfig: subCfg,
      sceneStartGlobalMs: 0,
      sceneDurationMs: totalMs,
      existingLayers: [],
      compWidth: dims.width,
      compHeight: dims.height
    });

    const scenes: ProductionScene[] = [
      {
        sceneId: 'scene_subtitles_1',
        title: 'Subtitle Narration Scene',
        order: 0,
        durationMs: totalMs,
        backgroundColor: '#0B1512',
        layers: [
          {
            layerId: 'layer_sub_bg',
            type: 'background',
            name: 'Subtitle Stage',
            visible: true,
            locked: false,
            x: 0,
            y: 0,
            width: dims.width,
            height: dims.height,
            rotationDeg: 0,
            opacity: 1,
            zIndex: 1,
            startMs: 0,
            endMs: totalMs,
            props: { backgroundColor: '#0B1512' }
          },
          ...textLayers
        ]
      }
    ];

    const timeline = buildTimelineFromScenes(scenes, fps, dims.width, dims.height);

    return {
      valid: true,
      detectedFormat,
      entryMode: 'scene-json',
      sceneSummaries: summarizeScenes(scenes),
      extractedLayerCount: scenes[0].layers.length,
      errors: [],
      warnings,
      securityFindings: [],
      projectPayload: {
        name: projectName || 'Imported Subtitle Video Project',
        description: `Imported ${cues.length} synchronized subtitle cues into editable text layers.`,
        tags: ['ai-bridge', 'subtitles'],
        sourceCode: {
          entryMode: 'scene-json',
          reactCode: '',
          htmlCode: '',
          cssCode: '',
          jsCode: ''
        },
        reactComponents: [],
        svgGraphics: [],
        images: [],
        videoAssets: [],
        audioAssets: [],
        fonts: [
          { id: 'font_hind_siliguri', family: 'Hind Siliguri', source: 'google', weights: [400, 600, 700] }
        ],
        scenes,
        timeline,
        transitions: [],
        subtitles: subCfg,
        animationSettings: {
          easingPreset: 'smooth',
          defaultMotionDurationMs: 400,
          springDamping: 16,
          springStiffness: 180,
          enableMotionBlur: false
        },
        renderConfig: {
          aspectRatio,
          width: dims.width,
          height: dims.height,
          fps,
          format: 'mp4',
          quality: 'standard',
          targetExecutor: 'browser',
          codec: 'h264',
          audioBitrateKbps: 192
        },
        aiMetadata: {
          provider: input.providerLabel || 'AI Bridge',
          model: input.modelLabel || 'External AI',
          promptSummary: `SRT import (${cues.length} cues)`,
          generatedAt: nowIso,
          importedVia: 'ai-bridge'
        }
      }
    };
  }

  // 5. Scene JSON or Manifest JSON
  let rawObj: unknown = input.manifest;
  if (!rawObj && Array.isArray(input.scenes)) {
    rawObj = { scenes: input.scenes };
  }
  if (!rawObj && input.rawInput) {
    try {
      rawObj = JSON.parse(input.rawInput);
    } catch (err: any) {
      return {
        valid: false,
        detectedFormat,
        entryMode: 'scene-json',
        sceneSummaries: [],
        extractedLayerCount: 0,
        errors: [`Invalid JSON syntax: ${err?.message || 'Unable to parse JSON input.'}`],
        warnings,
        securityFindings: []
      };
    }
  }

  if (!rawObj || typeof rawObj !== 'object') {
    return {
      valid: false,
      detectedFormat,
      entryMode: 'scene-json',
      sceneSummaries: [],
      extractedLayerCount: 0,
      errors: ['JSON input must be a valid project manifest object or scenes array.'],
      warnings,
      securityFindings: []
    };
  }

  // Normalize array of scenes or { scenes: [...] } or ProductionManifestV1
  const normalizedObj = Array.isArray(rawObj)
    ? { name: projectName || 'Imported Scene Timeline', scenes: rawObj }
    : (rawObj as Record<string, unknown>);

  const projBody = (
    normalizedObj.schemaVersion === 'voicelab-production-manifest-v1' &&
    normalizedObj.project &&
    typeof normalizedObj.project === 'object'
      ? normalizedObj.project
      : normalizedObj
  ) as Record<string, unknown>;

  const scenesRaw = projBody.scenes;
  const sourceCodeRaw = (projBody.sourceCode && typeof projBody.sourceCode === 'object'
    ? projBody.sourceCode
    : {}) as Partial<ProductionSourceCode>;

  // Validate structural integrity loudly (never fake success on empty/broken manifests)
  const hasScenes = Array.isArray(scenesRaw) && scenesRaw.length > 0;
  const hasCode = Boolean(
    sourceCodeRaw.reactCode?.trim() ||
      sourceCodeRaw.htmlCode?.trim() ||
      sourceCodeRaw.jsCode?.trim()
  );

  if (!hasScenes && !hasCode) {
    return {
      valid: false,
      detectedFormat,
      entryMode: 'scene-json',
      sceneSummaries: [],
      extractedLayerCount: 0,
      errors: ['Manifest/JSON must define at least one scene in "scenes" or valid "sourceCode".'],
      warnings,
      securityFindings: []
    };
  }

  // Validate scenes structure when present
  if (scenesRaw !== undefined) {
    if (!Array.isArray(scenesRaw)) {
      errors.push('"scenes" field must be an array.');
    } else {
      scenesRaw.forEach((sc: any, i: number) => {
        if (!sc || typeof sc !== 'object') {
          errors.push(`Scene at index ${i} is not an object.`);
          return;
        }
        if (!sc.sceneId || typeof sc.sceneId !== 'string') {
          errors.push(`Scene #${i + 1} is missing string "sceneId".`);
        }
        if (typeof sc.durationMs !== 'number' || sc.durationMs < 100) {
          errors.push(`Scene "${sc.sceneId || i + 1}" requires numeric durationMs >= 100.`);
        }
        if (!Array.isArray(sc.layers)) {
          errors.push(`Scene "${sc.sceneId || i + 1}" requires a "layers" array.`);
        }
      });
    }
  }

  const svgsRaw = Array.isArray(projBody.svgGraphics)
    ? (projBody.svgGraphics as ProductionSvgGraphic[])
    : [];

  const codeCheck = validateProductionCodeBundle({
    entryMode:
      sourceCodeRaw.entryMode ||
      (sourceCodeRaw.reactCode ? 'react' : sourceCodeRaw.htmlCode ? 'html' : 'scene-json'),
    reactCode: sourceCodeRaw.reactCode,
    htmlCode: sourceCodeRaw.htmlCode,
    cssCode: sourceCodeRaw.cssCode,
    jsCode: sourceCodeRaw.jsCode,
    svgMarkup: svgsRaw[0]?.svgMarkup,
    reactComponents: Array.isArray(projBody.reactComponents)
      ? (projBody.reactComponents as ProductionReactComponentFile[])
      : undefined
  });

  if (!codeCheck.valid) {
    errors.push(...codeCheck.issues.map((i) => `${i.file}${i.line ? `:${i.line}` : ''}: ${i.message}`));
    securityFindings.push(...codeCheck.securityFindings);
  }

  if (errors.length > 0) {
    return {
      valid: false,
      detectedFormat,
      entryMode: codeCheck.entryMode,
      sceneSummaries: [],
      extractedLayerCount: 0,
      errors,
      warnings,
      securityFindings
    };
  }

  const entryMode: ProductionEntryMode =
    sourceCodeRaw.entryMode === 'react' ||
    sourceCodeRaw.entryMode === 'html' ||
    sourceCodeRaw.entryMode === 'scene-json'
      ? sourceCodeRaw.entryMode
      : sourceCodeRaw.reactCode
      ? 'react'
      : sourceCodeRaw.htmlCode
      ? 'html'
      : 'scene-json';

  const finalScenes: ProductionScene[] = hasScenes
    ? (scenesRaw as ProductionScene[])
    : extractEditableScenesFromCode({
        entryMode,
        reactCode: sourceCodeRaw.reactCode,
        htmlCode: sourceCodeRaw.htmlCode,
        cssCode: sourceCodeRaw.cssCode,
        jsCode: sourceCodeRaw.jsCode,
        svgGraphics: svgsRaw,
        compWidth: dims.width,
        compHeight: dims.height
      }).scenes;

  const finalRenderConfig = {
    aspectRatio,
    width: dims.width,
    height: dims.height,
    fps,
    format: 'mp4' as const,
    quality: 'standard' as const,
    targetExecutor: 'browser' as const,
    codec: 'h264' as const,
    audioBitrateKbps: 192,
    ...(projBody.renderConfig && typeof projBody.renderConfig === 'object'
      ? (projBody.renderConfig as Partial<ProductionManifestV1['project']['renderConfig']>)
      : {})
  };

  const finalTimeline =
    projBody.timeline && typeof projBody.timeline === 'object'
      ? (projBody.timeline as ProductionTimeline)
      : buildTimelineFromScenes(
          finalScenes,
          finalRenderConfig.fps,
          finalRenderConfig.width,
          finalRenderConfig.height
        );

  const finalName =
    projectName ||
    (typeof projBody.name === 'string' ? projBody.name.trim() : '') ||
    'Imported AI Production Project';

  return {
    valid: true,
    detectedFormat: hasScenes && detectedFormat === 'scene-json' ? 'scene-json' : 'manifest-json',
    entryMode,
    sceneSummaries: summarizeScenes(finalScenes),
    extractedLayerCount: finalScenes.reduce((acc, s) => acc + s.layers.length, 0),
    errors: [],
    warnings,
    securityFindings: codeCheck.securityFindings,
    projectPayload: {
      name: finalName,
      description:
        (typeof projBody.description === 'string' && projBody.description.trim()) ||
        'Imported via AI Bridge Project Interpreter.',
      tags: Array.isArray(projBody.tags)
        ? projBody.tags.map((t) => String(t)).slice(0, 20)
        : ['ai-bridge', 'json'],
      sourceCode: {
        entryMode,
        reactCode: String(sourceCodeRaw.reactCode || ''),
        htmlCode: String(sourceCodeRaw.htmlCode || ''),
        cssCode: String(sourceCodeRaw.cssCode || ''),
        jsCode: String(sourceCodeRaw.jsCode || '')
      },
      reactComponents: Array.isArray(projBody.reactComponents)
        ? (projBody.reactComponents as ProductionReactComponentFile[])
        : [],
      svgGraphics: svgsRaw,
      images: Array.isArray(projBody.images) ? (projBody.images as any[]) : [],
      videoAssets: Array.isArray(projBody.videoAssets) ? (projBody.videoAssets as any[]) : [],
      audioAssets: Array.isArray(projBody.audioAssets) ? (projBody.audioAssets as any[]) : [],
      fonts: Array.isArray(projBody.fonts)
        ? (projBody.fonts as any[])
        : [
            { id: 'font_plus_jakarta', family: 'Plus Jakarta Sans', source: 'google', weights: [400, 600, 700] },
            { id: 'font_hind_siliguri', family: 'Hind Siliguri', source: 'google', weights: [400, 600, 700] }
          ],
      scenes: finalScenes,
      timeline: finalTimeline,
      transitions: Array.isArray(projBody.transitions) ? (projBody.transitions as any[]) : [],
      subtitles:
        projBody.subtitles && typeof projBody.subtitles === 'object'
          ? (projBody.subtitles as any)
          : {
              enabled: true,
              stylePreset: 'clean-bottom',
              fontFamily: 'Hind Siliguri',
              fontSizePx: 36,
              primaryColor: '#F4F8F5',
              backgroundColor: 'rgba(11, 21, 18, 0.78)',
              position: 'bottom',
              items: []
            },
      animationSettings:
        projBody.animationSettings && typeof projBody.animationSettings === 'object'
          ? (projBody.animationSettings as any)
          : {
              easingPreset: 'smooth',
              defaultMotionDurationMs: 500,
              springDamping: 16,
              springStiffness: 180,
              enableMotionBlur: false
            },
      renderConfig: finalRenderConfig,
      aiMetadata: {
        provider: input.providerLabel || 'AI Bridge',
        model: input.modelLabel || 'External AI',
        promptSummary: input.promptSummary || 'JSON/Manifest import',
        generatedAt: nowIso,
        importedVia: 'ai-bridge'
      }
    }
  };
}

/**
 * Generates a human-readable structured Diff Preview and validates an incoming
 * AI Revision Patch without mutating the target ProductionProject.
 */
export function buildRevisionProposalDiff(
  project: ProductionProject,
  patch: ProductionAiRevisionPatch
): {
  valid: boolean;
  summary: string;
  diffEntries: ProductionRevisionDiffEntry[];
  warnings: string[];
  errors: string[];
} {
  const diffEntries: ProductionRevisionDiffEntry[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const mode: ProductionAiRevisionMode = patch.mode;

  // Security & compilation pre-check for code patches
  if (patch.codePatch) {
    const check = validateProductionCodeBundle({
      entryMode: patch.codePatch.entryMode || project.sourceCode.entryMode,
      reactCode:
        patch.codePatch.reactCode !== undefined
          ? patch.codePatch.reactCode
          : project.sourceCode.reactCode,
      htmlCode:
        patch.codePatch.htmlCode !== undefined
          ? patch.codePatch.htmlCode
          : project.sourceCode.htmlCode,
      cssCode:
        patch.codePatch.cssCode !== undefined ? patch.codePatch.cssCode : project.sourceCode.cssCode,
      jsCode:
        patch.codePatch.jsCode !== undefined ? patch.codePatch.jsCode : project.sourceCode.jsCode,
      svgMarkup: patch.codePatch.svgMarkup
    });
    if (!check.valid) {
      errors.push(...check.issues.map((i) => `${i.file}${i.line ? `:${i.line}` : ''}: ${i.message}`));
    }
  }

  if (mode === 'scene-patch') {
    const targetId = patch.targetSceneId || patch.scenePatch?.sceneId;
    if (!targetId) {
      errors.push('scene-patch requires targetSceneId or scenePatch.sceneId.');
    } else {
      const existing = project.scenes.find((s) => s.sceneId === targetId);
      const nextTitle = patch.scenePatch?.title || existing?.title || targetId;
      const nextDur = patch.scenePatch?.durationMs ?? existing?.durationMs ?? 4000;
      const nextLayerCount = patch.scenePatch?.layers?.length ?? existing?.layers.length ?? 0;
      diffEntries.push({
        targetType: 'scene',
        targetId,
        label: nextTitle,
        action: existing ? 'update' : 'add',
        beforeSummary: existing
          ? `${existing.title} · ${(existing.durationMs / 1000).toFixed(1)}s · ${existing.layers.length} layers`
          : 'New scene',
        afterSummary: `${nextTitle} · ${(nextDur / 1000).toFixed(1)}s · ${nextLayerCount} layers`
      });
    }
  } else if (mode === 'layer-patch' || mode === 'text-update' || mode === 'animation-update') {
    const scene =
      project.scenes.find((s) => s.sceneId === patch.targetSceneId) || project.scenes[0];
    if (!scene) {
      errors.push('Target scene does not exist in project.');
    } else {
      const layer = patch.targetLayerId
        ? scene.layers.find((l) => l.layerId === patch.targetLayerId)
        : mode === 'text-update'
        ? scene.layers.find((l) => l.type === 'text')
        : scene.layers[0];

      if (!layer && mode === 'layer-patch' && !patch.layerPatch?.type) {
        errors.push(`Layer "${patch.targetLayerId || ''}" not found in scene "${scene.sceneId}".`);
      } else if (mode === 'text-update' && patch.textPatch) {
        if (!layer) {
          errors.push(`No target text layer found in scene "${scene.sceneId}".`);
        } else {
          diffEntries.push({
            targetType: 'layer',
            targetId: layer.layerId,
            label: layer.name,
            action: 'update',
            beforeSummary: String(layer.props?.text || layer.name),
            afterSummary: patch.textPatch.text
          });
        }
      } else if (mode === 'animation-update' && patch.animationPatch) {
        if (!layer) {
          errors.push(`No target layer found in scene "${scene.sceneId}".`);
        } else {
          diffEntries.push({
            targetType: 'layer',
            targetId: layer.layerId,
            label: `${layer.name} (Animation)`,
            action: 'update',
            beforeSummary: `${String(layer.props?.animation || 'none')} · ${(layer.keyframes || []).length} keyframes`,
            afterSummary: `${patch.animationPatch.animation || String(layer.props?.animation || 'custom')} · ${(patch.animationPatch.keyframes || layer.keyframes || []).length} keyframes`
          });
        }
      } else if (patch.layerPatch) {
        diffEntries.push({
          targetType: 'layer',
          targetId: layer?.layerId || patch.targetLayerId || 'new_layer',
          label: patch.layerPatch.name || layer?.name || 'Layer Update',
          action: layer ? 'update' : 'add',
          beforeSummary: layer
            ? `${layer.type} (${layer.x},${layer.y} ${layer.width}×${layer.height})`
            : 'New layer',
          afterSummary: `${patch.layerPatch.type || layer?.type || 'layer'} (${patch.layerPatch.x ?? layer?.x ?? 0},${patch.layerPatch.y ?? layer?.y ?? 0} ${patch.layerPatch.width ?? layer?.width ?? 300}×${patch.layerPatch.height ?? layer?.height ?? 120})`
        });
      }
    }
  } else if (mode === 'asset-replace') {
    if (!patch.targetAssetId && !patch.codePatch?.svgMarkup) {
      errors.push('asset-replace requires targetAssetId or replacement asset metadata.');
    } else {
      const targetId = patch.targetAssetId || 'asset';
      const matchCount = project.scenes.reduce(
        (sum, sc) =>
          sum +
          sc.layers.filter(
            (l) => l.props?.assetId === targetId || l.props?.svgId === targetId
          ).length,
        0
      );
      diffEntries.push({
        targetType: 'asset',
        targetId,
        label: `Asset Replacement (${targetId})`,
        action: 'replace',
        beforeSummary: `${matchCount} layer reference(s) using ${targetId}`,
        afterSummary: patch.layerPatch?.props?.assetName
          ? `Replaced with "${String(patch.layerPatch.props.assetName)}"`
          : 'Updated asset reference / SVG graphic'
      });
    }
  } else if (mode === 'code-update') {
    if (!patch.codePatch) {
      errors.push('code-update requires codePatch payload.');
    } else {
      const changedFiles = (['reactCode', 'htmlCode', 'cssCode', 'jsCode', 'svgMarkup'] as const).filter(
        (k) => patch.codePatch![k] !== undefined
      );
      diffEntries.push({
        targetType: 'code',
        targetId: 'sourceCode',
        label: `Code Update (${changedFiles.join(', ') || 'entryMode'})`,
        action: 'update',
        beforeSummary: `${project.sourceCode.entryMode} (${project.scenes.length} Visual scenes preserved)`,
        afterSummary: `${patch.codePatch.entryMode || project.sourceCode.entryMode} (Visual layers preserved)`
      });
    }
  } else if (mode === 'full-import') {
    if (!patch.fullProjectManifest) {
      errors.push('full-import revision requires fullProjectManifest payload.');
    } else {
      const nextScenesCount = patch.fullProjectManifest.scenes?.length ?? project.scenes.length;
      diffEntries.push({
        targetType: 'project',
        targetId: project.projectId,
        label: patch.fullProjectManifest.name || project.name,
        action: 'replace',
        beforeSummary: `${project.scenes.length} scenes · v${project.currentVersionNumber}`,
        afterSummary: `${nextScenesCount} scenes · Full project refresh (auto-snapshot before apply)`
      });
    }
  } else if (mode === 'scene-delete') {
    const targetId = patch.targetSceneId;
    const existing = targetId ? project.scenes.find((s) => s.sceneId === targetId) : undefined;
    if (!existing) {
      errors.push(`Scene "${targetId || ''}" not found for deletion.`);
    } else if (project.scenes.length <= 1) {
      errors.push('Cannot delete the only remaining scene in a project.');
    } else {
      diffEntries.push({
        targetType: 'scene',
        targetId: existing.sceneId,
        label: existing.title,
        action: 'remove',
        beforeSummary: `${existing.title} · ${(existing.durationMs / 1000).toFixed(1)}s · ${existing.layers.length} layers`,
        afterSummary: 'Scene removed (destructive action — confirmation required)'
      });
      warnings.push('Deleting a scene removes its visual layers and timeline slot.');
    }
  } else if (mode === 'layer-delete') {
    const scene =
      project.scenes.find((s) => s.sceneId === patch.targetSceneId) || project.scenes[0];
    const layer = scene?.layers.find((l) => l.layerId === patch.targetLayerId);
    if (!scene || !layer) {
      errors.push(
        `Layer "${patch.targetLayerId || ''}" not found in scene "${patch.targetSceneId || ''}".`
      );
    } else {
      diffEntries.push({
        targetType: 'layer',
        targetId: layer.layerId,
        label: `${layer.name} (in ${scene.title})`,
        action: 'remove',
        beforeSummary: `${layer.type} (${layer.x},${layer.y} ${layer.width}×${layer.height})`,
        afterSummary: 'Layer removed (destructive action — confirmation required)'
      });
      warnings.push('Deleting a layer removes it from the scene.');
    }
  } else if (mode === 'subtitle-update') {
    if (!patch.subtitlePatch) {
      errors.push('subtitle-update requires subtitlePatch payload.');
    } else {
      const nextCount = patch.subtitlePatch.items?.length ?? project.subtitles.items.length;
      diffEntries.push({
        targetType: 'subtitle',
        targetId: 'subtitles',
        label: 'Subtitle Track',
        action: 'update',
        beforeSummary: `${project.subtitles.items.length} cues · preset ${project.subtitles.stylePreset}`,
        afterSummary: `${nextCount} cues · preset ${patch.subtitlePatch.stylePreset || project.subtitles.stylePreset}`
      });
    }
  } else if (mode === 'timeline-update') {
    if (!patch.timelinePatch) {
      errors.push('timeline-update requires timelinePatch payload.');
    } else {
      diffEntries.push({
        targetType: 'timeline',
        targetId: 'timeline',
        label: 'Project Timeline',
        action: 'update',
        beforeSummary: `${project.timeline.fps}fps · ${(project.timeline.totalDurationMs / 1000).toFixed(1)}s`,
        afterSummary: `${patch.timelinePatch.fps || project.timeline.fps}fps · ${((patch.timelinePatch.totalDurationMs ?? project.timeline.totalDurationMs) / 1000).toFixed(1)}s`
      });
    }
  } else if (mode === 'render-settings-update') {
    if (!patch.renderConfigPatch) {
      errors.push('render-settings-update requires renderConfigPatch payload.');
    } else {
      const nextRc = { ...project.renderConfig, ...patch.renderConfigPatch };
      diffEntries.push({
        targetType: 'render-config',
        targetId: 'renderConfig',
        label: 'Render Settings',
        action: 'update',
        beforeSummary: `${project.renderConfig.aspectRatio} (${project.renderConfig.width}×${project.renderConfig.height}) @ ${project.renderConfig.fps}fps ${project.renderConfig.format.toUpperCase()}`,
        afterSummary: `${nextRc.aspectRatio} (${nextRc.width}×${nextRc.height}) @ ${nextRc.fps}fps ${nextRc.format.toUpperCase()}`
      });
    }
  }

  if (diffEntries.length === 0 && errors.length === 0) {
    errors.push('Revision patch produced no applicable changes.');
  }

  const summary =
    diffEntries.map((d) => `${d.action.toUpperCase()} ${d.label}: ${d.afterSummary}`).join(' | ') ||
    'No changes';

  return {
    valid: errors.length === 0,
    summary,
    diffEntries,
    warnings,
    errors
  };
}

/**
 * Applies a validated AI Revision Patch to a ProductionProject without erasing
 * unrelated scenes, Visual Editor layers, assets, or version history.
 */
export function applyRevisionPatchToProject(
  project: ProductionProject,
  patch: ProductionAiRevisionPatch
): ProductionProject {
  const nowIso = new Date().toISOString();
  let nextScenes = project.scenes.map((sc) => ({
    ...sc,
    layers: sc.layers.map((ly) => ({ ...ly, props: { ...ly.props } }))
  }));
  let nextSourceCode: ProductionSourceCode = { ...project.sourceCode };
  let nextSvgs = [...project.svgGraphics];
  let nextSubtitles = { ...project.subtitles };
  let nextRenderConfig = { ...project.renderConfig };
  let nextTimelineOverride: ProductionTimeline | undefined;

  if (patch.mode === 'scene-delete' && patch.targetSceneId && nextScenes.length > 1) {
    nextScenes = nextScenes
      .filter((s) => s.sceneId !== patch.targetSceneId)
      .map((s, idx) => ({ ...s, order: idx }));
  } else if (patch.mode === 'layer-delete' && patch.targetLayerId) {
    const sceneIdx = patch.targetSceneId
      ? nextScenes.findIndex((s) => s.sceneId === patch.targetSceneId)
      : 0;
    if (sceneIdx >= 0) {
      nextScenes[sceneIdx] = {
        ...nextScenes[sceneIdx],
        layers: nextScenes[sceneIdx].layers.filter((l) => l.layerId !== patch.targetLayerId)
      };
    }
  } else if (patch.mode === 'subtitle-update' && patch.subtitlePatch) {
    nextSubtitles = {
      ...nextSubtitles,
      ...patch.subtitlePatch,
      items: Array.isArray(patch.subtitlePatch.items)
        ? patch.subtitlePatch.items
        : nextSubtitles.items
    };
  } else if (patch.mode === 'timeline-update' && patch.timelinePatch) {
    nextTimelineOverride = {
      ...project.timeline,
      ...patch.timelinePatch,
      tracks: Array.isArray(patch.timelinePatch.tracks)
        ? patch.timelinePatch.tracks
        : project.timeline.tracks
    };
  } else if (patch.mode === 'render-settings-update' && patch.renderConfigPatch) {
    const ratio = patch.renderConfigPatch.aspectRatio || nextRenderConfig.aspectRatio;
    const dims =
      patch.renderConfigPatch.width && patch.renderConfigPatch.height
        ? {
            width: patch.renderConfigPatch.width,
            height: patch.renderConfigPatch.height
          }
        : patch.renderConfigPatch.aspectRatio
          ? dimensionsForRatio(ratio)
          : { width: nextRenderConfig.width, height: nextRenderConfig.height };
    nextRenderConfig = {
      ...nextRenderConfig,
      ...patch.renderConfigPatch,
      aspectRatio: ratio,
      width: dims.width,
      height: dims.height
    };
  } else if (patch.mode === 'scene-patch' && patch.scenePatch) {
    const targetId = patch.targetSceneId || patch.scenePatch.sceneId!;
    const idx = nextScenes.findIndex((s) => s.sceneId === targetId);
    if (idx >= 0) {
      const prev = nextScenes[idx];
      nextScenes[idx] = {
        ...prev,
        ...patch.scenePatch,
        sceneId: prev.sceneId,
        layers: Array.isArray(patch.scenePatch.layers) ? patch.scenePatch.layers : prev.layers
      };
    } else {
      nextScenes.push({
        sceneId: targetId,
        title: patch.scenePatch.title || 'AI Added Scene',
        order: nextScenes.length,
        durationMs: Math.max(250, Number(patch.scenePatch.durationMs) || 4000),
        backgroundColor: patch.scenePatch.backgroundColor || '#0B1512',
        layers: Array.isArray(patch.scenePatch.layers) ? patch.scenePatch.layers : [],
        transitionIn: patch.scenePatch.transitionIn,
        transitionOut: patch.scenePatch.transitionOut,
        notes: patch.scenePatch.notes
      });
    }
  } else if (
    (patch.mode === 'layer-patch' || patch.mode === 'text-update' || patch.mode === 'animation-update')
  ) {
    const sceneIdx = patch.targetSceneId
      ? nextScenes.findIndex((s) => s.sceneId === patch.targetSceneId)
      : 0;
    if (sceneIdx >= 0) {
      const targetScene = nextScenes[sceneIdx];
      let layerIdx = patch.targetLayerId
        ? targetScene.layers.findIndex((l) => l.layerId === patch.targetLayerId)
        : patch.mode === 'text-update'
        ? targetScene.layers.findIndex((l) => l.type === 'text')
        : 0;

      if (layerIdx >= 0) {
        const existingLayer = targetScene.layers[layerIdx];
        let updatedLayer = { ...existingLayer, props: { ...existingLayer.props } };

        if (patch.mode === 'text-update' && patch.textPatch) {
          updatedLayer.props = {
            ...updatedLayer.props,
            text: patch.textPatch.text,
            ...(patch.textPatch.fontSize !== undefined ? { fontSize: patch.textPatch.fontSize } : {}),
            ...(patch.textPatch.color !== undefined ? { color: patch.textPatch.color } : {}),
            ...(patch.textPatch.fontFamily !== undefined ? { fontFamily: patch.textPatch.fontFamily } : {})
          };
        } else if (patch.mode === 'animation-update' && patch.animationPatch) {
          if (patch.animationPatch.animation !== undefined) {
            updatedLayer.props = { ...updatedLayer.props, animation: patch.animationPatch.animation };
          }
          if (Array.isArray(patch.animationPatch.keyframes)) {
            updatedLayer.keyframes = patch.animationPatch.keyframes;
          }
        } else if (patch.layerPatch) {
          updatedLayer = {
            ...updatedLayer,
            ...patch.layerPatch,
            layerId: existingLayer.layerId,
            props: {
              ...updatedLayer.props,
              ...(patch.layerPatch.props || {})
            }
          };
        }

        const updatedLayers = [...targetScene.layers];
        updatedLayers[layerIdx] = updatedLayer;
        nextScenes[sceneIdx] = { ...targetScene, layers: updatedLayers };
      } else if (patch.mode === 'layer-patch' && patch.layerPatch) {
        const maxZ = targetScene.layers.reduce((m, l) => Math.max(m, l.zIndex || 0), 0);
        const addedLayer: ProductionLayer = {
          layerId: patch.targetLayerId || `layer_ai_${Date.now().toString(36)}`,
          type: patch.layerPatch.type || 'text',
          name: patch.layerPatch.name || 'AI Added Layer',
          visible: patch.layerPatch.visible ?? true,
          locked: patch.layerPatch.locked ?? false,
          x: patch.layerPatch.x ?? 120,
          y: patch.layerPatch.y ?? 160,
          width: patch.layerPatch.width ?? 640,
          height: patch.layerPatch.height ?? 160,
          rotationDeg: patch.layerPatch.rotationDeg ?? 0,
          opacity: patch.layerPatch.opacity ?? 1,
          zIndex: patch.layerPatch.zIndex ?? maxZ + 1,
          startMs: patch.layerPatch.startMs ?? 0,
          endMs: patch.layerPatch.endMs ?? targetScene.durationMs,
          keyframes: patch.layerPatch.keyframes,
          props: patch.layerPatch.props || {}
        };
        nextScenes[sceneIdx] = {
          ...targetScene,
          layers: [...targetScene.layers, addedLayer]
        };
      }
    }
  } else if (patch.mode === 'asset-replace') {
    const targetId = patch.targetAssetId || '';
    if (patch.codePatch?.svgMarkup) {
      const svgIdx = nextSvgs.findIndex((s) => s.id === targetId);
      if (svgIdx >= 0) {
        nextSvgs[svgIdx] = {
          ...nextSvgs[svgIdx],
          svgMarkup: patch.codePatch.svgMarkup,
          updatedAt: nowIso
        };
      } else {
        nextSvgs.unshift({
          id: targetId || `svg_${Date.now().toString(36)}`,
          name: 'Replaced SVG Graphic',
          svgMarkup: patch.codePatch.svgMarkup,
          updatedAt: nowIso
        });
      }
    }
    nextScenes = nextScenes.map((sc) => ({
      ...sc,
      layers: sc.layers.map((ly) => {
        if (ly.props?.assetId !== targetId && ly.props?.svgId !== targetId) return ly;
        return {
          ...ly,
          props: {
            ...ly.props,
            ...(patch.codePatch?.svgMarkup ? { svgMarkup: patch.codePatch.svgMarkup } : {}),
            ...(patch.layerPatch?.props || {})
          }
        };
      })
    }));
  } else if (patch.mode === 'code-update' && patch.codePatch) {
    nextSourceCode = {
      entryMode: patch.codePatch.entryMode || nextSourceCode.entryMode,
      reactCode:
        patch.codePatch.reactCode !== undefined ? patch.codePatch.reactCode : nextSourceCode.reactCode,
      htmlCode:
        patch.codePatch.htmlCode !== undefined ? patch.codePatch.htmlCode : nextSourceCode.htmlCode,
      cssCode:
        patch.codePatch.cssCode !== undefined ? patch.codePatch.cssCode : nextSourceCode.cssCode,
      jsCode: patch.codePatch.jsCode !== undefined ? patch.codePatch.jsCode : nextSourceCode.jsCode
    };
    if (patch.codePatch.svgMarkup) {
      if (nextSvgs.length > 0) {
        nextSvgs[0] = { ...nextSvgs[0], svgMarkup: patch.codePatch.svgMarkup, updatedAt: nowIso };
      } else {
        nextSvgs.push({
          id: 'svg_1',
          name: 'Primary SVG',
          svgMarkup: patch.codePatch.svgMarkup,
          updatedAt: nowIso
        });
      }
    }
  } else if (patch.mode === 'full-import' && patch.fullProjectManifest) {
    const m = patch.fullProjectManifest;
    if (m.sourceCode) nextSourceCode = { ...nextSourceCode, ...m.sourceCode };
    if (Array.isArray(m.svgGraphics)) nextSvgs = m.svgGraphics;
    if (Array.isArray(m.scenes) && m.scenes.length > 0) nextScenes = m.scenes;
    if (m.subtitles) nextSubtitles = m.subtitles;
  }

  const rawFps = nextTimelineOverride?.fps || nextRenderConfig.fps;
  const resolvedFps: 24 | 30 | 60 =
    rawFps === 24 || rawFps === 60 ? rawFps : 30;

  const nextTimeline = buildTimelineFromScenes(
    nextScenes,
    resolvedFps,
    nextRenderConfig.width,
    nextRenderConfig.height,
    nextTimelineOverride || project.timeline
  );

  return {
    ...project,
    sourceCode: nextSourceCode,
    svgGraphics: nextSvgs,
    scenes: nextScenes,
    timeline: nextTimeline,
    subtitles: nextSubtitles,
    renderConfig: nextRenderConfig,
    updatedAt: nowIso
  };
}
