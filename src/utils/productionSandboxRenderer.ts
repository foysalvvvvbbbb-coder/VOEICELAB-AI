import { transform } from 'sucrase';
import type { ProductionProject } from '../types/productionStudio.ts';
import type {
  EvaluatedLayerFrame,
  PreviewResolutionPreset,
  ResolvedPlaybackFrame
} from './productionTimelineEngine.ts';

export interface TranspiledBundleResult {
  compiledJs: string;
  compileError: string | null;
}

export interface SandboxFrameMessage {
  type: 'STUDIO_RENDER_FRAME';
  frameId: number;
  payload: {
    entryMode: ProductionProject['sourceCode']['entryMode'];
    frame: number;
    totalFrames: number;
    fps: number;
    timeMs: number;
    timeSec: number;
    progress: number;
    compositionWidth: number;
    compositionHeight: number;
    resolutionPreset: PreviewResolutionPreset;
    scene: {
      sceneId: string;
      title: string;
      backgroundColor: string;
      localTimeMs: number;
      localFrame: number;
      progress: number;
      transitionOpacity: number;
      transitionTransform: string;
      layers: NonNullable<ResolvedPlaybackFrame['activeScene']>['scene']['layers'];
    } | null;
    evaluatedLayers: Record<string, EvaluatedLayerFrame>;
    activeSubtitles: ResolvedPlaybackFrame['activeSubtitles'];
    subtitleConfig: ProductionProject['subtitles'];
  };
}

/**
 * Safely strips ES module `import ...` statements and converts `export` declarations
 * into local bindings inside a sandboxed function scope so TSX/React code executes
 * exclusively inside the zero-privilege `sandbox="allow-scripts"` iframe.
 */
function preprocessUserModuleCode(rawSource: string): string {
  const withoutImports = rawSource
    .replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '')
    .replace(/^\s*import\s+['"][^'"]+['"];?\s*$/gm, '');

  return withoutImports
    .replace(/export\s+default\s+function\s+([A-Za-z0-9_]+)/g, 'const __DEFAULT_EXPORT__ = function $1')
    .replace(/export\s+default\s+function\s*\(/g, 'const __DEFAULT_EXPORT__ = function (')
    .replace(/export\s+default\s+/g, 'const __DEFAULT_EXPORT__ = ')
    .replace(/export\s+(const|let|var|function|class)\s+/g, '$1 ');
}

export function detectUnsafeEvalConstructs(code: string): {
  hasUnsafeConstruct: boolean;
  reason: string | null;
} {
  const src = String(code || '');
  if (!src.trim()) return { hasUnsafeConstruct: false, reason: null };
  // Strip line/block comments before scanning so doc comments do not trigger false positives
  const stripped = src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ');
  if (/\beval\s*\(/.test(stripped)) {
    return {
      hasUnsafeConstruct: true,
      reason: 'Dynamic eval() is disallowed by strict Sandbox CSP (unsafe-eval is intentionally disabled).'
    };
  }
  if (/\bnew\s+Function\s*\(|\bFunction\s*\(/.test(stripped)) {
    return {
      hasUnsafeConstruct: true,
      reason: 'Dynamic Function() constructor is disallowed by strict Sandbox CSP (unsafe-eval is intentionally disabled).'
    };
  }
  if (/\b(?:setTimeout|setInterval)\s*\(\s*['"`]/.test(stripped)) {
    return {
      hasUnsafeConstruct: true,
      reason: 'String-evaluated timers (setTimeout/setInterval with string code) are disallowed by strict Sandbox CSP.'
    };
  }
  return { hasUnsafeConstruct: false, reason: null };
}

export function isStarterPlaceholderMainComposition(reactCode: string | undefined | null): boolean {
  const code = String(reactCode || '').trim();
  if (!code) return true;
  if (code.includes('@voicelab-synced-composition')) return false;
  return (
    code.includes('বাংলা কোড-টু-ভিডিও স্টুডিও') ||
    code.includes('সহজ কোড, ভয়েস এবং সাবটাইটেল দিয়ে প্রফেশনাল ভিডিও তৈরি করুন।') ||
    /Editable Scene\s*·\s*\d+×\d+/.test(code)
  );
}

export function transpileProjectCodeForSandbox(project: ProductionProject): TranspiledBundleResult {
  try {
    const mode = project.sourceCode?.entryMode || 'react';
    if (mode === 'html') {
      const jsSource = String(project.sourceCode?.jsCode || '');
      if (!jsSource.trim()) {
        return { compiledJs: '', compileError: null };
      }
      const evalGuard = detectUnsafeEvalConstructs(jsSource);
      if (evalGuard.hasUnsafeConstruct) {
        return { compiledJs: '', compileError: evalGuard.reason };
      }
      const prepared = preprocessUserModuleCode(jsSource);
      const out = transform(prepared, { transforms: ['typescript'] });
      return { compiledJs: out.code, compileError: null };
    }

    if (mode === 'react') {
      const parts: string[] = [];
      for (const cmp of project.reactComponents || []) {
        if (cmp.code && cmp.code.trim() && cmp.code.trim() !== project.sourceCode?.reactCode?.trim()) {
          parts.push(preprocessUserModuleCode(cmp.code));
        }
      }
      if (project.sourceCode?.reactCode?.trim()) {
        parts.push(preprocessUserModuleCode(project.sourceCode.reactCode));
      }
      const combined = parts.join('\n\n');
      if (!combined.trim()) {
        return { compiledJs: '', compileError: null };
      }
      const evalGuard = detectUnsafeEvalConstructs(combined);
      if (evalGuard.hasUnsafeConstruct) {
        return { compiledJs: '', compileError: evalGuard.reason };
      }
      const out = transform(combined, { transforms: ['typescript', 'jsx'] });
      return { compiledJs: out.code, compileError: null };
    }

    return { compiledJs: '', compileError: null };
  } catch (err: any) {
    return {
      compiledJs: '',
      compileError: err?.message ? String(err.message) : 'Code compilation syntax error.'
    };
  }
}

function escapeHtmlScriptClose(text: string): string {
  return text.replace(/<\/script/gi, '<\\/script');
}

function sanitizeCssForSandbox(css: string): string {
  return css
    .replace(/@import\s+(?:url\s*\()?[^;\n]+;?/gi, '')
    .replace(/expression\s*\([^)]*\)/gi, 'none')
    .replace(/javascript\s*:/gi, 'blocked:')
    .replace(/<\/style/gi, '<\\/style');
}

function sanitizeHtmlForSandbox(html: string): string {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
    .replace(/<(?:object|embed|meta)\b[^>]*>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(?:javascript|vbscript)\s*:/gi, 'blocked:');
}

function sanitizeRawSvgMarkup(svg: string): string {
  return String(svg || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(?:javascript|vbscript)\s*:/gi, 'blocked:');
}

export function buildHardenedSandboxSrcDoc(
  project: ProductionProject,
  compiledBundle: TranspiledBundleResult,
  assetDataMap: Record<string, string> = {},
  fontOrigin?: string
): string {
  const safeHtml = sanitizeHtmlForSandbox(project.sourceCode?.htmlCode || '');
  const safeCss = sanitizeCssForSandbox(project.sourceCode?.cssCode || '');
  const svgMap: Record<string, string> = {};
  for (const s of project.svgGraphics || []) {
    svgMap[s.id] = sanitizeRawSvgMarkup(s.svgMarkup || '');
  }
  const safeAssetMap: Record<string, string> = {};
  for (const [k, v] of Object.entries(assetDataMap)) {
    if (typeof v === 'string' && (v.startsWith('data:') || v.startsWith('blob:'))) {
      safeAssetMap[k] = v;
    }
  }

  const rawOrigin =
    typeof fontOrigin === 'string' && fontOrigin.trim()
      ? fontOrigin.trim()
      : typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
        ? window.location.origin
        : '';
  const safeFontOrigin = /^https?:\/\/[a-zA-Z0-9._:-]+$/.test(rawOrigin) ? rawOrigin : '';
  const bundledFontCss = safeFontOrigin
    ? [
        `@font-face { font-family: 'Noto Sans Bengali'; font-weight: 400; font-style: normal; src: url('${safeFontOrigin}/api/production-studio/fonts/NotoSansBengali-Regular.ttf') format('truetype'); font-display: swap; }`,
        `@font-face { font-family: 'Noto Sans Bengali'; font-weight: 700; font-style: normal; src: url('${safeFontOrigin}/api/production-studio/fonts/NotoSansBengali-Bold.ttf') format('truetype'); font-display: swap; }`,
        `@font-face { font-family: 'Noto Sans'; font-weight: 400; font-style: normal; src: url('${safeFontOrigin}/api/production-studio/fonts/NotoSans-Regular.ttf') format('truetype'); font-display: swap; }`,
        `@font-face { font-family: 'Noto Sans'; font-weight: 700; font-style: normal; src: url('${safeFontOrigin}/api/production-studio/fonts/NotoSans-Bold.ttf') format('truetype'); font-display: swap; }`
      ].join('\n  ')
    : '';
  const cspFontSrc = safeFontOrigin
    ? `${safeFontOrigin} https://fonts.gstatic.com data: blob:`
    : `https://fonts.gstatic.com data: blob:`;

  const customFontCss = (project.fonts || [])
    .filter((f) => f.source === 'custom' && safeAssetMap[f.id])
    .map((f) => {
      const safeFamily = String(f.family || f.id).replace(/['"\\;\n\r]/g, '');
      const srcUrl = safeAssetMap[f.id];
      return `@font-face { font-family: '${safeFamily}'; src: url('${srcUrl}'); font-display: swap; }`;
    })
    .join('\n  ');

  const reactCodeRaw = String(project.sourceCode?.reactCode || '');
  const hasRealScenes = Array.isArray(project.scenes) && project.scenes.length > 0;
  const preferUnifiedSceneCanvas =
    project.sourceCode?.entryMode === 'scene-json' ||
    (hasRealScenes &&
      (isStarterPlaceholderMainComposition(reactCodeRaw) ||
        reactCodeRaw.includes('@voicelab-synced-composition')));

  const initialConfig = {
    entryMode: project.sourceCode?.entryMode || 'react',
    preferUnifiedSceneCanvas,
    compileError: compiledBundle.compileError,
    htmlCode: safeHtml,
    svgMap,
    assetMap: safeAssetMap,
    compositionWidth: project.renderConfig?.width || 1920,
    compositionHeight: project.renderConfig?.height || 1080
  };

  const serializedConfig = escapeHtmlScriptClose(JSON.stringify(initialConfig));
  const safeCompiledJs =
    !compiledBundle.compileError && compiledBundle.compiledJs.trim()
      ? escapeHtmlScriptClose(compiledBundle.compiledJs)
      : '';

  const userModuleScriptBlock =
    safeCompiledJs && initialConfig.entryMode === 'react'
      ? `<script>
(function (React, interpolate, spring) {
  try {
${safeCompiledJs}
    var __resolved = typeof MainComposition !== 'undefined'
      ? MainComposition
      : (typeof __DEFAULT_EXPORT__ !== 'undefined' ? __DEFAULT_EXPORT__ : null);
    window.__STUDIO_SANDBOX__ && window.__STUDIO_SANDBOX__.registerReactComponent(__resolved);
  } catch (err) {
    window.__STUDIO_SANDBOX__ && window.__STUDIO_SANDBOX__.reportError(err && err.message ? err.message : String(err));
  }
})(
  window.__STUDIO_SANDBOX__.React,
  window.__STUDIO_SANDBOX__.interpolate,
  window.__STUDIO_SANDBOX__.spring
);
</script>`
      : safeCompiledJs && initialConfig.entryMode === 'html'
        ? `<script>
(function () {
  try {
${safeCompiledJs}
    var __resolved = typeof onFrame === 'function'
      ? onFrame
      : (typeof __DEFAULT_EXPORT__ === 'function' ? __DEFAULT_EXPORT__ : null);
    window.__STUDIO_SANDBOX__ && window.__STUDIO_SANDBOX__.registerHtmlHook(__resolved);
  } catch (err) {
    window.__STUDIO_SANDBOX__ && window.__STUDIO_SANDBOX__.reportError(err && err.message ? err.message : String(err));
  }
})();
</script>`
        : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src ${cspFontSrc}; img-src data: blob:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'; object-src 'none';" />
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Hind+Siliguri:wght@400;500;600;700&family=IBM+Plex+Mono:wght@400;500;600&family=Noto+Sans+Bengali:wght@400;500;600;700&family=Noto+Sans+Devanagari:wght@400;500;600;700&family=Plus+Jakarta+Sans:wght@400;500;600;700&display=swap" />
<style>
  ${bundledFontCss}
  ${customFontCss}
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: #060C0A;
    color: #F4F8F5;
    font-family: 'Noto Sans Bengali', 'Noto Sans', 'Hind Siliguri', 'Plus Jakarta Sans', 'Noto Sans Devanagari', system-ui, -apple-system, sans-serif;
  }
  #viewport-root {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    position: relative;
  }
  #composition-stage {
    position: relative;
    overflow: hidden;
    transform-origin: center center;
    background: #0B1512;
    flex-shrink: 0;
  }
  #react-layer, #html-layer, #scene-layer {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
  }
  #scene-layer {
    pointer-events: none;
  }
  #subtitle-layer {
    position: absolute;
    left: 6%;
    right: 6%;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    pointer-events: none;
    z-index: 40;
  }
  #error-overlay {
    position: absolute;
    inset: 16px;
    background: rgba(69, 10, 10, 0.92);
    border: 1px solid rgba(248, 113, 113, 0.6);
    border-radius: 12px;
    padding: 16px;
    color: #FECACA;
    font-family: 'IBM Plex Mono', monospace;
    font-size: 13px;
    line-height: 1.5;
    z-index: 60;
    display: none;
    overflow: auto;
    white-space: pre-wrap;
  }
</style>
<style id="user-css">${safeCss}</style>
</head>
<body>
<div id="viewport-root">
  <div id="composition-stage">
    <div id="html-layer"></div>
    <div id="react-layer"></div>
    <div id="scene-layer"></div>
    <div id="subtitle-layer"></div>
  </div>
  <div id="error-overlay"></div>
</div>

<script>
(function () {
  var CONFIG = ${serializedConfig};
  var stage = document.getElementById('composition-stage');
  var htmlLayer = document.getElementById('html-layer');
  var reactLayer = document.getElementById('react-layer');
  var sceneLayer = document.getElementById('scene-layer');
  var subtitleLayer = document.getElementById('subtitle-layer');
  var errorOverlay = document.getElementById('error-overlay');
  var videoElCache = {};

  function showError(msg) {
    if (!msg) {
      errorOverlay.style.display = 'none';
      errorOverlay.textContent = '';
      return;
    }
    errorOverlay.style.display = 'block';
    errorOverlay.textContent = 'Sandbox Preview Error:\\n' + String(msg);
  }

  // Minimal deterministic Micro-React runtime (zero external dependencies)
  var hookStates = [];
  var hookCursor = 0;

  var React = {
    Fragment: Symbol('Fragment'),
    createElement: function (type, props) {
      var children = [];
      for (var i = 2; i < arguments.length; i++) {
        children.push(arguments[i]);
      }
      return { type: type, props: props || {}, children: children };
    },
    useState: function (initial) {
      var idx = hookCursor++;
      if (!(idx in hookStates)) {
        hookStates[idx] = typeof initial === 'function' ? initial() : initial;
      }
      var setter = function (next) {
        hookStates[idx] = typeof next === 'function' ? next(hookStates[idx]) : next;
      };
      return [hookStates[idx], setter];
    },
    useMemo: function (factory) {
      return factory();
    },
    useCallback: function (fn) {
      return fn;
    },
    useRef: function (initial) {
      var idx = hookCursor++;
      if (!(idx in hookStates)) hookStates[idx] = { current: initial };
      return hookStates[idx];
    },
    useEffect: function () {}
  };

  function interpolate(input, inputRange, outputRange, opts) {
    if (!inputRange || inputRange.length < 2 || !outputRange || outputRange.length < 2) return 0;
    var inMin = inputRange[0];
    var inMax = inputRange[inputRange.length - 1];
    var val = input;
    var clampLeft = !opts || opts.extrapolateLeft !== 'extend';
    var clampRight = !opts || opts.extrapolateRight !== 'extend';
    if (clampLeft && val < inMin) val = inMin;
    if (clampRight && val > inMax) val = inMax;
    var t = inMax === inMin ? 1 : (val - inMin) / (inMax - inMin);
    return outputRange[0] + (outputRange[outputRange.length - 1] - outputRange[0]) * t;
  }

  function spring(args) {
    var frame = Number(args && args.frame || 0);
    var fps = Math.max(1, Number(args && args.fps || 30));
    var t = Math.max(0, Math.min(1, frame / (fps * 0.7)));
    return 1 - Math.pow(1 - t, 3);
  }

  function applyStyle(el, styleObj) {
    if (!styleObj || typeof styleObj !== 'object') return;
    var keys = Object.keys(styleObj);
    var unitless = {
      opacity: 1, zIndex: 1, fontWeight: 1, lineHeight: 1, flex: 1, flexGrow: 1,
      flexShrink: 1, scale: 1, order: 1, zoom: 1
    };
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      var v = styleObj[k];
      if (v === null || v === undefined || typeof v === 'boolean') continue;
      if (typeof v === 'number' && !unitless[k]) {
        el.style[k] = v + 'px';
      } else {
        el.style[k] = String(v);
      }
    }
  }

  function renderVNodeToDom(vnode) {
    if (vnode === null || vnode === undefined || typeof vnode === 'boolean') {
      return document.createTextNode('');
    }
    if (typeof vnode === 'string' || typeof vnode === 'number') {
      return document.createTextNode(String(vnode));
    }
    if (Array.isArray(vnode)) {
      var frag = document.createDocumentFragment();
      for (var i = 0; i < vnode.length; i++) {
        frag.appendChild(renderVNodeToDom(vnode[i]));
      }
      return frag;
    }
    if (vnode.type === React.Fragment) {
      return renderVNodeToDom(vnode.children);
    }
    if (typeof vnode.type === 'function') {
      var mergedProps = Object.assign({}, vnode.props || {}, { children: vnode.children });
      return renderVNodeToDom(vnode.type(mergedProps));
    }
    var tagName = String(vnode.type || 'div');
    var svgTags = { svg: 1, path: 1, rect: 1, circle: 1, polygon: 1, polyline: 1, line: 1, g: 1, text: 1, defs: 1, linearGradient: 1, stop: 1 };
    var el = svgTags[tagName]
      ? document.createElementNS('http://www.w3.org/2000/svg', tagName)
      : document.createElement(tagName);

    var props = vnode.props || {};
    var pKeys = Object.keys(props);
    for (var j = 0; j < pKeys.length; j++) {
      var pk = pKeys[j];
      var pv = props[pk];
      if (pk === 'children' || pk === 'key' || pk === 'ref' || pv === undefined || pv === null) continue;
      if (pk === 'style') {
        applyStyle(el, pv);
      } else if (pk === 'className') {
        el.setAttribute('class', String(pv));
      } else if (pk.indexOf('on') === 0) {
        // Event handlers skipped in non-interactive frame render
      } else if (pk === 'dangerouslySetInnerHTML') {
        // Blocked intentionally for sandbox safety
      } else {
        el.setAttribute(pk, String(pv));
      }
    }

    var childList = vnode.children && vnode.children.length ? vnode.children : (props.children ? [props.children] : []);
    for (var c = 0; c < childList.length; c++) {
      el.appendChild(renderVNodeToDom(childList[c]));
    }
    return el;
  }

  function sanitizeSvgFragment(rawSvg) {
    if (!rawSvg) return null;
    try {
      var parser = new DOMParser();
      var doc = parser.parseFromString(rawSvg, 'image/svg+xml');
      var svg = doc.documentElement;
      if (!svg || svg.nodeName.toLowerCase() !== 'svg') return null;
      var bad = svg.querySelectorAll('script, foreignObject');
      for (var i = 0; i < bad.length; i++) bad[i].remove();
      var all = svg.querySelectorAll('*');
      for (var j = 0; j < all.length; j++) {
        var attrs = Array.from(all[j].attributes);
        for (var a = 0; a < attrs.length; a++) {
          if (attrs[a].name.toLowerCase().indexOf('on') === 0) {
            all[j].removeAttribute(attrs[a].name);
          }
        }
      }
      return document.importNode(svg, true);
    } catch (e) {
      return null;
    }
  }

  var compiledReactComponent = null;
  var compiledHtmlHook = null;

  window.addEventListener('error', function (ev) {
    if (ev && ev.message) {
      showError(ev.message);
    }
  });

  window.__STUDIO_SANDBOX__ = {
    React: React,
    interpolate: interpolate,
    spring: spring,
    registerReactComponent: function (comp) {
      compiledReactComponent = typeof comp === 'function' ? comp : null;
      if (compiledReactComponent && !CONFIG.compileError) {
        showError(null);
      }
    },
    registerHtmlHook: function (hook) {
      compiledHtmlHook = typeof hook === 'function' ? hook : null;
      if (!CONFIG.compileError) {
        showError(null);
      }
    },
    reportError: function (msg) {
      showError(msg);
    }
  };

  if (CONFIG.compileError) {
    showError(CONFIG.compileError);
  }

  function fitStageToViewport(compW, compH) {
    var vw = window.innerWidth || 640;
    var vh = window.innerHeight || 360;
    stage.style.width = compW + 'px';
    stage.style.height = compH + 'px';
    var scale = Math.min(vw / Math.max(1, compW), vh / Math.max(1, compH));
    stage.style.transform = 'scale(' + scale.toFixed(5) + ')';
  }

  function renderSceneLayers(payload) {
    sceneLayer.innerHTML = '';
    var scene = payload.scene;
    if (!scene) return;
    sceneLayer.style.opacity = String(scene.transitionOpacity);
    sceneLayer.style.transform = scene.transitionTransform === 'none' ? '' : scene.transitionTransform;

    var hasReactRenderer =
      payload.entryMode === 'react' &&
      Boolean(compiledReactComponent) &&
      !CONFIG.preferUnifiedSceneCanvas;
    var hasHtmlRenderer = payload.entryMode === 'html' && Boolean(CONFIG.htmlCode);
    var renderSceneCanvas =
      CONFIG.preferUnifiedSceneCanvas ||
      payload.entryMode === 'scene-json' ||
      (!hasReactRenderer && !hasHtmlRenderer);
    if (!renderSceneCanvas) {
      return;
    }

    var layers = scene.layers || [];
    for (var i = 0; i < layers.length; i++) {
      var layer = layers[i];
      var evalState = payload.evaluatedLayers && payload.evaluatedLayers[layer.layerId];
      if (!evalState || !evalState.visible) continue;
      if (layer.type === 'react-component') continue;

      var wrap = document.createElement('div');
      wrap.style.position = 'absolute';
      wrap.style.left = (typeof evalState.x === 'number' ? evalState.x : (layer.x || 0)) + 'px';
      wrap.style.top = (typeof evalState.y === 'number' ? evalState.y : (layer.y || 0)) + 'px';
      wrap.style.width = (layer.width || 300) + 'px';
      wrap.style.height = (layer.height || 100) + 'px';
      wrap.style.zIndex = String(layer.zIndex || 1);
      wrap.style.opacity = String(evalState.opacity);
      wrap.style.transform =
        'translate3d(' + evalState.translateX.toFixed(2) + 'px, ' + evalState.translateY.toFixed(2) + 'px, 0) ' +
        'scale(' + evalState.scale.toFixed(4) + ') rotate(' + evalState.rotateDeg.toFixed(2) + 'deg)';
      wrap.style.transformOrigin = 'center center';

      if (layer.type === 'text') {
        var props = layer.props || {};
        var textRaw = String(props.text || '');
        if (props.backgroundColor && String(props.backgroundColor) !== 'transparent') {
          wrap.style.background = String(props.backgroundColor);
          wrap.style.borderRadius = (Number(props.borderRadius) || 12) + 'px';
          wrap.style.padding = (Number(props.padding) || 12) + 'px';
        }
        var textEl = document.createElement('div');
        textEl.setAttribute('dir', String(props.direction || 'auto'));
        textEl.style.fontFamily = String(
          props.fontFamily || "'Hind Siliguri', 'Noto Sans Bengali', 'Noto Sans Devanagari', 'Plus Jakarta Sans', system-ui, sans-serif"
        );
        textEl.style.fontSize = (Number(props.fontSize) || 48) + 'px';
        textEl.style.fontWeight = String(props.fontWeight || 700);
        textEl.style.color = String(props.color || '#F4F8F5');
        textEl.style.textAlign = String(props.textAlign || 'left');
        textEl.style.lineHeight = String(props.lineHeight || 1.25);
        if (props.letterSpacing !== undefined && props.letterSpacing !== null && Number(props.letterSpacing) !== 0) {
          textEl.style.letterSpacing = Number(props.letterSpacing) + 'px';
        }
        if (props.textShadow) {
          textEl.style.textShadow = String(props.textShadow);
        }
        if (Number(props.textStrokeWidth) > 0) {
          textEl.style.webkitTextStroke = Number(props.textStrokeWidth) + 'px ' + String(props.textStrokeColor || '#000000');
        }
        textEl.style.whiteSpace = 'pre-wrap';
        textEl.style.wordBreak = 'break-word';

        if (evalState.kineticWordProgress && evalState.kineticWordProgress.length > 0) {
          var words = textRaw.trim().split(/\\s+/);
          for (var wIdx = 0; wIdx < words.length; wIdx++) {
            var sp = document.createElement('span');
            var wp = evalState.kineticWordProgress[wIdx] || 0;
            sp.style.display = 'inline-block';
            sp.style.marginRight = '0.28em';
            sp.style.opacity = String(Math.max(0, Math.min(1, wp)));
            sp.style.transform = 'translateY(' + ((1 - wp) * 26).toFixed(1) + 'px) scale(' + (0.82 + 0.18 * wp).toFixed(3) + ')';
            sp.textContent = words[wIdx];
            textEl.appendChild(sp);
          }
        } else if (evalState.visibleCharCount !== null) {
          var chars = Array.from(textRaw);
          textEl.textContent = chars.slice(0, evalState.visibleCharCount).join('');
        } else {
          if (evalState.textRevealPct < 99.9) {
            textEl.style.clipPath = 'inset(0 ' + (100 - evalState.textRevealPct).toFixed(1) + '% 0 0)';
          }
          textEl.textContent = textRaw;
        }
        wrap.appendChild(textEl);
      } else if (layer.type === 'svg' || layer.type === 'custom-graphic') {
        var gProps = layer.props || {};
        var svgAssetKey = String(gProps.assetId || '');
        var svgAssetSrc = (svgAssetKey && CONFIG.assetMap && CONFIG.assetMap[svgAssetKey]) || '';
        var svgId = String(gProps.svgId || '');
        var markup = (typeof gProps.svgMarkup === 'string' && gProps.svgMarkup) || CONFIG.svgMap[svgId] || '';
        if (Number(gProps.borderWidth) > 0) {
          wrap.style.border = Number(gProps.borderWidth) + 'px solid ' + String(gProps.borderColor || '#42D9A0');
          wrap.style.borderRadius = (Number(gProps.borderRadius) || 12) + 'px';
        }
        if (gProps.boxShadow) {
          wrap.style.boxShadow = String(gProps.boxShadow);
        }
        if (svgAssetSrc && (svgAssetSrc.indexOf('data:') === 0 || svgAssetSrc.indexOf('blob:') === 0)) {
          var svgImg = document.createElement('img');
          svgImg.src = svgAssetSrc;
          svgImg.style.width = '100%';
          svgImg.style.height = '100%';
          svgImg.style.objectFit = String(gProps.objectFit || 'contain');
          wrap.appendChild(svgImg);
        } else {
          var svgNode = sanitizeSvgFragment(markup);
          if (svgNode) {
            svgNode.style.width = '100%';
            svgNode.style.height = '100%';
            wrap.appendChild(svgNode);
          } else if (gProps.label) {
            wrap.style.background = String(gProps.backgroundColor || 'rgba(66, 217, 160, 0.14)');
            wrap.style.borderRadius = (Number(gProps.borderRadius) || 16) + 'px';
            wrap.style.display = 'flex';
            wrap.style.alignItems = 'center';
            wrap.style.justifyContent = 'center';
            wrap.style.fontWeight = '600';
            wrap.textContent = String(gProps.label);
          }
        }
      } else if (layer.type === 'shape' || layer.type === 'background') {
        var spProps = layer.props || {};
        wrap.style.background = String(
          spProps.backgroundGradient || spProps.backgroundColor || (layer.type === 'background' ? '#0B1512' : 'rgba(66, 217, 160, 0.22)')
        );
        if (Number(spProps.borderWidth) > 0 || spProps.borderColor) {
          wrap.style.border = (Number(spProps.borderWidth) || 2) + 'px solid ' + String(spProps.borderColor || '#42D9A0');
        }
        wrap.style.borderRadius =
          spProps.shapeKind === 'circle'
            ? '9999px'
            : spProps.shapeKind === 'pill'
            ? '9999px'
            : (Number(spProps.borderRadius) || (layer.type === 'background' ? 0 : 16)) + 'px';
        if (spProps.boxShadow) {
          wrap.style.boxShadow = String(spProps.boxShadow);
        }
      } else if (layer.type === 'image') {
        var iProps = layer.props || {};
        var assetKey = String(iProps.assetId || '');
        var src = (assetKey && CONFIG.assetMap && CONFIG.assetMap[assetKey]) || String(iProps.src || '');
        wrap.style.overflow = 'hidden';
        wrap.style.borderRadius = (Number(iProps.borderRadius) || 12) + 'px';
        if (Number(iProps.borderWidth) > 0) {
          wrap.style.border = Number(iProps.borderWidth) + 'px solid ' + String(iProps.borderColor || '#42D9A0');
        }
        if (iProps.boxShadow) {
          wrap.style.boxShadow = String(iProps.boxShadow);
        }
        if (src.indexOf('data:') === 0 || src.indexOf('blob:') === 0) {
          var img = document.createElement('img');
          img.src = src;
          img.style.width = '100%';
          img.style.height = '100%';
          img.style.objectFit = String(iProps.objectFit || 'cover');
          var cropX = Number(iProps.cropX ?? 50);
          var cropY = Number(iProps.cropY ?? 50);
          var cropZoom = Math.max(1, Number(iProps.cropZoom ?? 1));
          img.style.objectPosition = cropX + '% ' + cropY + '%';
          if (cropZoom !== 1 || iProps.flipX || iProps.flipY) {
            img.style.transform =
              'scale(' + (iProps.flipX ? -cropZoom : cropZoom) + ', ' + (iProps.flipY ? -cropZoom : cropZoom) + ')';
          }
          wrap.appendChild(img);
          if ((layer.width || 0) >= payload.compositionWidth * 0.65 && (layer.height || 0) >= payload.compositionHeight * 0.65) {
            var scrim = document.createElement('div');
            scrim.style.position = 'absolute';
            scrim.style.inset = '0';
            scrim.style.background = 'linear-gradient(135deg, rgba(4,11,9,0.62) 0%, rgba(4,11,9,0.34) 55%, rgba(4,11,9,0.58) 100%)';
            scrim.style.pointerEvents = 'none';
            wrap.appendChild(scrim);
          }
        } else {
          wrap.style.background = '#12231D';
          wrap.style.border = '2px dashed rgba(66, 217, 160, 0.45)';
          wrap.style.display = 'flex';
          wrap.style.alignItems = 'center';
          wrap.style.justifyContent = 'center';
          wrap.style.color = '#A2B5AA';
          wrap.style.fontSize = '24px';
          wrap.textContent = layer.name || 'Image Layer';
        }
      } else if (layer.type === 'video') {
        var vProps = layer.props || {};
        var vAssetKey = String(vProps.assetId || '');
        var vSrc = (vAssetKey && CONFIG.assetMap && CONFIG.assetMap[vAssetKey]) || String(vProps.src || '');
        wrap.style.overflow = 'hidden';
        wrap.style.borderRadius = (Number(vProps.borderRadius) || 12) + 'px';
        if (Number(vProps.borderWidth) > 0) {
          wrap.style.border = Number(vProps.borderWidth) + 'px solid ' + String(vProps.borderColor || '#42D9A0');
        }
        if (vSrc.indexOf('data:') === 0 || vSrc.indexOf('blob:') === 0) {
          var vCacheKey = layer.layerId + '|' + vSrc;
          var vid = videoElCache[vCacheKey];
          if (!vid) {
            vid = document.createElement('video');
            vid.src = vSrc;
            vid.muted = true;
            vid.playsInline = true;
            vid.preload = 'auto';
            vid.style.width = '100%';
            vid.style.height = '100%';
            vid.style.objectFit = String(vProps.objectFit || 'cover');
            videoElCache[vCacheKey] = vid;
          }
          var trimStartSec = Math.max(0, Number(vProps.trimStartMs || 0) / 1000);
          var layerStartMs = Number(layer.startMs || 0);
          var targetSec = Math.max(0, trimStartSec + Math.max(0, (payload.scene.localTimeMs - layerStartMs) / 1000));
          try {
            if (vid.readyState >= 1 && Math.abs((vid.currentTime || 0) - targetSec) > 0.14) {
              vid.currentTime = targetSec;
            }
          } catch (e) {}
          wrap.appendChild(vid);
        } else {
          wrap.style.background = '#12231D';
          wrap.style.border = '2px dashed rgba(66, 217, 160, 0.5)';
          wrap.style.display = 'flex';
          wrap.style.alignItems = 'center';
          wrap.style.justifyContent = 'center';
          wrap.style.color = '#42D9A0';
          wrap.style.fontSize = '22px';
          wrap.style.fontWeight = '600';
          wrap.textContent = 'VIDEO: ' + (layer.name || String(vProps.assetName || 'Media Clip'));
        }
      } else if (layer.type === 'audio') {
        var aProps = layer.props || {};
        if (aProps.showBadge === false) {
          wrap.style.display = 'none';
        } else {
          var volPct = Math.round(Math.max(0, Math.min(2, Number(aProps.volume ?? 1))) * 100);
          wrap.style.background = String(aProps.backgroundColor || 'rgba(18, 35, 29, 0.86)');
          wrap.style.border = '2px solid rgba(66, 217, 160, 0.5)';
          wrap.style.borderRadius = '16px';
          wrap.style.display = 'flex';
          wrap.style.flexDirection = 'column';
          wrap.style.alignItems = 'center';
          wrap.style.justifyContent = 'center';
          wrap.style.padding = '12px 18px';
          wrap.style.color = '#42D9A0';
          wrap.style.fontSize = '20px';
          wrap.style.fontWeight = '600';
          wrap.textContent = 'AUDIO (' + volPct + '%): ' + (String(aProps.voicelabVoiceName || '') ? String(aProps.voicelabVoiceName) + ' · ' : '') + (layer.name || String(aProps.assetName || 'Audio Track'));
        }
      } else if (layer.type === 'animation') {
        var mProps = layer.props || {};
        wrap.style.background = String(mProps.backgroundColor || 'rgba(22, 163, 106, 0.16)');
        wrap.style.border = '2px solid rgba(66, 217, 160, 0.45)';
        wrap.style.borderRadius = '16px';
        wrap.style.display = 'flex';
        wrap.style.alignItems = 'center';
        wrap.style.justifyContent = 'center';
        wrap.style.color = '#42D9A0';
        wrap.style.fontSize = '22px';
        wrap.style.fontWeight = '600';
        wrap.textContent = 'ANIMATION: ' + (layer.name || String(mProps.label || ''));
      }

      sceneLayer.appendChild(wrap);
    }
  }

  function renderSubtitles(payload) {
    subtitleLayer.innerHTML = '';
    var cfg = payload.subtitleConfig;
    var items = payload.activeSubtitles || [];
    if (!cfg || !cfg.enabled || items.length === 0) return;

    subtitleLayer.style.top = cfg.position === 'top' ? '8%' : (cfg.position === 'center' ? '45%' : 'auto');
    subtitleLayer.style.bottom = cfg.position === 'bottom' ? '8%' : 'auto';

    for (var i = 0; i < items.length; i++) {
      var box = document.createElement('div');
      box.setAttribute('dir', 'auto');
      box.style.fontFamily = (cfg.fontFamily || 'Hind Siliguri') + ", 'Noto Sans Bengali', 'Noto Sans Devanagari', 'Plus Jakarta Sans', sans-serif";
      box.style.fontSize = (Number(cfg.fontSizePx) || 36) + 'px';
      box.style.fontWeight = '600';
      box.style.color = cfg.primaryColor || '#F4F8F5';
      box.style.background = cfg.backgroundColor || 'rgba(11, 21, 18, 0.82)';
      box.style.padding = '10px 22px';
      box.style.borderRadius = '12px';
      box.style.border = '1px solid rgba(66, 217, 160, 0.35)';
      box.style.textAlign = 'center';
      box.style.lineHeight = '1.35';
      box.style.maxWidth = '88%';
      box.textContent = items[i].text;
      subtitleLayer.appendChild(box);
    }
  }

  var sandboxHaltedReason = null;
  var slowFrameStrikeCount = 0;

  function renderFrame(payload) {
    if (sandboxHaltedReason) {
      showError(sandboxHaltedReason);
      return;
    }
    var frameStartTs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    fitStageToViewport(payload.compositionWidth, payload.compositionHeight);
    stage.style.backgroundColor = (payload.scene && payload.scene.backgroundColor) || '#0B1512';
    var trOpacity = payload.scene ? String(payload.scene.transitionOpacity) : '1';
    var trTransform = payload.scene && payload.scene.transitionTransform !== 'none' ? payload.scene.transitionTransform : '';

    if (payload.entryMode === 'html') {
      reactLayer.style.display = 'none';
      if (!htmlLayer.dataset.mounted) {
        htmlLayer.innerHTML = CONFIG.htmlCode || '';
        htmlLayer.dataset.mounted = '1';
      }
      htmlLayer.style.display = 'block';
      htmlLayer.style.opacity = trOpacity;
      htmlLayer.style.transform = trTransform;
      stage.style.setProperty('--frame', String(payload.frame));
      stage.style.setProperty('--fps', String(payload.fps));
      stage.style.setProperty('--progress', String(payload.progress));
      stage.style.setProperty('--time-ms', String(payload.timeMs));
      if (compiledHtmlHook) {
        try {
          compiledHtmlHook({
            frame: payload.frame,
            fps: payload.fps,
            durationInFrames: payload.totalFrames,
            timeMs: payload.timeMs,
            timeSec: payload.timeSec,
            progress: payload.progress,
            stageEl: htmlLayer,
            scene: payload.scene
          });
        } catch (err) {
          showError(err && err.message ? err.message : String(err));
        }
      }
    } else if (payload.entryMode === 'react' && compiledReactComponent && !CONFIG.preferUnifiedSceneCanvas) {
      htmlLayer.style.display = 'none';
      reactLayer.style.display = 'block';
      reactLayer.style.opacity = trOpacity;
      reactLayer.style.transform = trTransform;
      try {
        hookCursor = 0;
        var vnode = compiledReactComponent({
          frame: payload.frame,
          fps: payload.fps,
          durationInFrames: payload.totalFrames,
          timeMs: payload.timeMs,
          timeSec: payload.timeSec,
          progress: payload.progress,
          width: payload.compositionWidth,
          height: payload.compositionHeight,
          scene: payload.scene,
          evaluatedLayers: payload.evaluatedLayers,
          activeSubtitles: payload.activeSubtitles,
          assetMap: CONFIG.assetMap
        });
        reactLayer.innerHTML = '';
        reactLayer.appendChild(renderVNodeToDom(vnode));
      } catch (err) {
        showError(err && err.message ? err.message : String(err));
      }
    } else {
      htmlLayer.style.display = 'none';
      reactLayer.style.display = 'none';
    }

    renderSceneLayers(payload);
    renderSubtitles(payload);

    var frameElapsedMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - frameStartTs;
    if (frameElapsedMs > 1200) {
      slowFrameStrikeCount += 1;
      if (slowFrameStrikeCount >= 2) {
        sandboxHaltedReason = 'Sandbox Execution Watchdog: Frame render exceeded safety budget (' + Math.round(frameElapsedMs) + 'ms). Halted to prevent browser freeze.';
        showError(sandboxHaltedReason);
      }
    } else {
      slowFrameStrikeCount = 0;
    }
  }

  fitStageToViewport(CONFIG.compositionWidth, CONFIG.compositionHeight);

  window.addEventListener('resize', function () {
    fitStageToViewport(CONFIG.compositionWidth, CONFIG.compositionHeight);
  });

  window.addEventListener('message', function (ev) {
    var msg = ev && ev.data;
    if (!msg || msg.type !== 'STUDIO_RENDER_FRAME' || !msg.payload) return;
    renderFrame(msg.payload);
    try {
      ev.source && ev.source.postMessage({ type: 'STUDIO_FRAME_ACK', frameId: msg.frameId, frame: msg.payload.frame }, '*');
    } catch (e) {}
  });
})();
</script>
${userModuleScriptBlock}
<script>
(function () {
  try {
    window.parent && window.parent.postMessage({ type: 'STUDIO_SANDBOX_READY' }, '*');
  } catch (e) {}
})();
</script>
</body>
</html>`;
}
