import type {
  ProductionAiProviderAdapterInfo,
  ProductionAiProviderId,
  ProductionInterpretedResult,
  ProductionInterpreterInput,
  ProductionMcpToolSpec
} from '../types/productionStudio.ts';
import { interpretAiInputToStudioBundle } from '../utils/productionAiInterpreter.ts';

export interface ProductionAiProviderAdapter {
  id: ProductionAiProviderId;
  label: string;
  description: string;
  requiresUserKey: boolean;
  isConfigured: () => boolean;
  supportedFormats: ProductionAiProviderAdapterInfo['supportedFormats'];
  notes: string;
  interpretPayload: (input: ProductionInterpreterInput) => ProductionInterpretedResult;
}

const ADAPTERS: ProductionAiProviderAdapter[] = [
  {
    id: 'manual-bridge',
    label: 'Direct Code / JSON / ZIP Bridge (Free)',
    description:
      'Accepts Manifest JSON, HTML/CSS/JS, React/TSX, SVG, SRT, or ZIP bundles pasted or uploaded from any AI tool without API keys or billing.',
    requiresUserKey: false,
    isConfigured: () => true,
    supportedFormats: [
      'auto',
      'manifest-json',
      'bundle-zip',
      'html-css-js',
      'react-tsx',
      'svg-graphic',
      'srt-subtitle',
      'scene-json',
      'ai-patch'
    ],
    notes: '100% free & offline-capable bridge. No external API calls are executed.',
    interpretPayload: (input) =>
      interpretAiInputToStudioBundle({
        ...input,
        providerLabel: input.providerLabel || 'Manual AI Bridge'
      })
  },
  {
    id: 'chatgpt-byok',
    label: 'ChatGPT (BYOK / Copy-Paste Ready)',
    description:
      'Modular OpenAI adapter contract. Paste ChatGPT code/JSON outputs free via Direct Bridge, or attach your own OPENAI_API_KEY in server env.',
    requiresUserKey: true,
    isConfigured: () => Boolean(process.env.OPENAI_API_KEY && process.env.OPENAI_API_KEY.trim()),
    supportedFormats: ['manifest-json', 'react-tsx', 'html-css-js', 'svg-graphic', 'scene-json', 'ai-patch'],
    notes:
      'Consumer ChatGPT web/Plus subscriptions do NOT provide API access. Use Copy-Paste Bridge free, or configure your own OPENAI_API_KEY.',
    interpretPayload: (input) =>
      interpretAiInputToStudioBundle({
        ...input,
        providerLabel: input.providerLabel || 'ChatGPT'
      })
  },
  {
    id: 'claude-byok',
    label: 'Claude (BYOK / Copy-Paste Ready)',
    description:
      'Modular Anthropic adapter contract. Import Claude React/HTML/JSON artifacts free via Bridge, or supply your own ANTHROPIC_API_KEY.',
    requiresUserKey: true,
    isConfigured: () => Boolean(process.env.ANTHROPIC_API_KEY && process.env.ANTHROPIC_API_KEY.trim()),
    supportedFormats: ['manifest-json', 'react-tsx', 'html-css-js', 'svg-graphic', 'scene-json', 'ai-patch'],
    notes:
      'Consumer Claude Pro web subscriptions do NOT include API billing. Free import works via Bridge without API keys.',
    interpretPayload: (input) =>
      interpretAiInputToStudioBundle({
        ...input,
        providerLabel: input.providerLabel || 'Claude'
      })
  },
  {
    id: 'gemini-byok',
    label: 'Gemini (BYOK / Copy-Paste Ready)',
    description:
      'Modular Gemini adapter contract. Import Gemini-generated scenes/code free via Bridge, or configure your own GEMINI_API_KEY.',
    requiresUserKey: true,
    isConfigured: () => Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()),
    supportedFormats: ['manifest-json', 'react-tsx', 'html-css-js', 'svg-graphic', 'scene-json', 'ai-patch'],
    notes: 'No paid API calls are enabled automatically. Never stores or exports keys in project files.',
    interpretPayload: (input) =>
      interpretAiInputToStudioBundle({
        ...input,
        providerLabel: input.providerLabel || 'Gemini'
      })
  },
  {
    id: 'mcp-adapter',
    label: 'Modular MCP & External Tool Bridge',
    description:
      'Authenticated JSON API contract designed for future Model Context Protocol (MCP) clients, Cursor, or external coding agents.',
    requiresUserKey: false,
    isConfigured: () => true,
    supportedFormats: ['manifest-json', 'react-tsx', 'html-css-js', 'svg-graphic', 'scene-json', 'ai-patch'],
    notes: 'All incoming MCP/agent submissions pass strict static security scanning and sandbox isolation.',
    interpretPayload: (input) =>
      interpretAiInputToStudioBundle({
        ...input,
        providerLabel: input.providerLabel || 'MCP Adapter'
      })
  }
];

export function resolveAiProviderAdapter(
  providerId?: ProductionAiProviderId | string
): ProductionAiProviderAdapter {
  const found = ADAPTERS.find((a) => a.id === providerId);
  return found || ADAPTERS[0];
}

export function listAiBridgeProviders(): ProductionAiProviderAdapterInfo[] {
  return ADAPTERS.map((a) => ({
    id: a.id,
    label: a.label,
    description: a.description,
    requiresUserKey: a.requiresUserKey,
    configured: a.isConfigured(),
    supportedFormats: a.supportedFormats,
    notes: a.notes
  }));
}

export function getMcpToolContractSpecs(): ProductionMcpToolSpec[] {
  return [
    {
      toolName: 'validate_video_bundle',
      description: 'Validates JSON/HTML/CSS/JS/TSX/SVG/SRT AI output safely without server execution.',
      endpoint: '/api/production-studio/ai-bridge/validate',
      method: 'POST',
      inputFields: ['format', 'rawInput', 'htmlCode', 'cssCode', 'jsCode', 'reactCode', 'svgMarkup', 'manifest']
    },
    {
      toolName: 'interpret_ai_project',
      description: 'Interprets AI code/manifest into Production Studio Scene & Layer structure for preview.',
      endpoint: '/api/production-studio/ai-bridge/interpret',
      method: 'POST',
      inputFields: ['format', 'name', 'rawInput', 'aspectRatio', 'fps', 'providerId']
    },
    {
      toolName: 'import_video_project',
      description: 'Creates a new editable Production Studio project from validated AI input or API bundle.',
      endpoint: '/api/production-studio/ai-bridge/import',
      method: 'POST',
      inputFields: ['format', 'name', 'rawInput', 'aspectRatio', 'fps', 'providerId']
    },
    {
      toolName: 'validate_project_code',
      description: 'Checks TSX/JS compilation via Sucrase and scans for blocked unsafe constructs.',
      endpoint: '/api/production-studio/projects/:projectId/code/validate',
      method: 'POST',
      inputFields: ['entryMode', 'reactCode', 'htmlCode', 'cssCode', 'jsCode', 'svgMarkup', 'scenesJson']
    },
    {
      toolName: 'propose_revision_patch',
      description: 'Generates a non-destructive AI Revision diff preview targeting scene, layer, text, animation, or code.',
      endpoint: '/api/production-studio/projects/:projectId/revisions/preview',
      method: 'POST',
      inputFields: ['sourceLabel', 'providerId', 'patch']
    },
    {
      toolName: 'accept_revision_patch',
      description: 'Creates an automatic rollback snapshot and applies a pending AI revision cleanly.',
      endpoint: '/api/production-studio/projects/:projectId/revisions/:revisionId/accept',
      method: 'POST',
      inputFields: []
    }
  ];
}
