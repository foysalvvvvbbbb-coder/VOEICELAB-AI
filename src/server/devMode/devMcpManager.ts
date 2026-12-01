import type {
  DevMcpServerSummary,
  DevMcpToolDescriptor
} from '../../types/productionDevMode.ts';
import type { CallerActorContext } from '../externalStudioStore.ts';
import {
  appendDiagnosticLogForActor,
  getToolPermissionForActor,
  resolveMcpServerWithTokenForActor,
  saveMcpDiscoveryResultForActor
} from './devModeStore.ts';
import {
  readBoundedResponseText,
  safeOutboundFetch,
  scrubSecretsFromText
} from './devSecretStore.ts';

function buildMcpAuthHeaders(
  server: DevMcpServerSummary,
  authToken: string | null,
  sessionId?: string | null
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json, text/event-stream',
    'Content-Type': 'application/json'
  };
  if (sessionId) {
    headers['Mcp-Session-Id'] = sessionId;
  }
  if (authToken && server.authType === 'bearer') {
    headers['Authorization'] = `Bearer ${authToken}`;
  } else if (authToken && server.authType === 'custom-header') {
    const hdr = server.customAuthHeaderName?.trim() || 'Authorization';
    headers[hdr] = authToken;
  }
  return headers;
}

function parseJsonRpcPayload(rawText: string, contentType: string, targetId?: number): any {
  const ct = contentType.toLowerCase();
  if (ct.includes('text/event-stream')) {
    const lines = rawText.split(/\r?\n/);
    let lastValid: any = null;
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const parsed = JSON.parse(payload);
        if (targetId !== undefined && parsed?.id === targetId) {
          return parsed;
        }
        lastValid = parsed;
      } catch {
        // Ignore partial frames
      }
    }
    if (lastValid) return lastValid;
    throw new Error('MCP SSE response did not contain a valid JSON-RPC frame.');
  }

  const parsed = JSON.parse(rawText);
  return parsed;
}

async function sendMcpJsonRpc(params: {
  server: DevMcpServerSummary;
  authToken: string | null;
  sessionId?: string | null;
  id?: number;
  method: string;
  rpcParams?: Record<string, unknown>;
  signal?: AbortSignal;
}): Promise<{ rpc: any; sessionId: string | null }> {
  const secrets = params.authToken ? [params.authToken] : [];
  const body: Record<string, unknown> = {
    jsonrpc: '2.0',
    method: params.method
  };
  if (params.id !== undefined) {
    body.id = params.id;
  }
  if (params.rpcParams !== undefined) {
    body.params = params.rpcParams;
  }

  const resp = await safeOutboundFetch(params.server.url, {
    method: 'POST',
    headers: buildMcpAuthHeaders(params.server, params.authToken, params.sessionId),
    body: JSON.stringify(body),
    timeoutMs: 20_000,
    externalSignal: params.signal,
    secretsToScrub: secrets
  });

  const nextSessionId = resp.headers.get('mcp-session-id') || params.sessionId || null;
  const rawText = await readBoundedResponseText(resp, 2 * 1024 * 1024);

  if (!resp.ok) {
    throw new Error(
      scrubSecretsFromText(
        `MCP server returned HTTP ${resp.status}: ${rawText.slice(0, 260) || 'Request failed'}`,
        secrets
      )
    );
  }

  if (params.id === undefined) {
    // JSON-RPC notification
    return { rpc: null, sessionId: nextSessionId };
  }

  if (!rawText.trim()) {
    throw new Error('MCP server returned an empty JSON-RPC response body.');
  }

  const rpc = parseJsonRpcPayload(
    rawText,
    resp.headers.get('content-type') || 'application/json',
    params.id
  );
  if (rpc?.error) {
    throw new Error(
      scrubSecretsFromText(
        `MCP RPC error (${rpc.error.code ?? 'ERR'}): ${rpc.error.message || 'Tool execution failed'}`,
        secrets
      )
    );
  }
  return { rpc, sessionId: nextSessionId };
}

export async function testAndDiscoverMcpServer(
  actor: CallerActorContext,
  serverId: string
): Promise<DevMcpServerSummary> {
  const { server, authToken } = resolveMcpServerWithTokenForActor(actor, serverId);
  const secrets = authToken ? [authToken] : [];

  try {
    const initRes = await sendMcpJsonRpc({
      server,
      authToken,
      id: 1,
      method: 'initialize',
      rpcParams: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: {
          name: 'voicelab-production-studio',
          version: '1.0.0'
        }
      }
    });

    const sessionId = initRes.sessionId;
    const serverInfo = {
      name: initRes.rpc?.result?.serverInfo?.name,
      version: initRes.rpc?.result?.serverInfo?.version,
      protocolVersion: initRes.rpc?.result?.protocolVersion
    };

    // Best-effort initialized notification
    await sendMcpJsonRpc({
      server,
      authToken,
      sessionId,
      method: 'notifications/initialized'
    }).catch(() => {});

    const listRes = await sendMcpJsonRpc({
      server,
      authToken,
      sessionId,
      id: 2,
      method: 'tools/list',
      rpcParams: {}
    });

    const rawTools = Array.isArray(listRes.rpc?.result?.tools)
      ? listRes.rpc.result.tools
      : [];
    const discoveredTools: DevMcpToolDescriptor[] = rawTools
      .filter((t: any) => typeof t?.name === 'string' && t.name.trim())
      .map((t: any) => ({
        name: String(t.name).trim(),
        description: typeof t.description === 'string' ? t.description : undefined,
        inputSchema:
          t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : undefined
      }));

    const saved = await saveMcpDiscoveryResultForActor(
      actor,
      serverId,
      {
        connectionStatus: 'connected',
        lastError: null,
        serverInfo,
        discoveredTools
      },
      secrets
    );

    await appendDiagnosticLogForActor(
      actor,
      {
        level: 'info',
        category: 'mcp',
        mcpServerId: serverId,
        message: `Connected to MCP server "${server.name}" and discovered ${discoveredTools.length} tools.`
      },
      secrets
    );

    return saved;
  } catch (err: any) {
    const message = scrubSecretsFromText(
      err?.message || 'Unable to connect to MCP server.',
      secrets
    );
    const saved = await saveMcpDiscoveryResultForActor(
      actor,
      serverId,
      {
        connectionStatus: 'error',
        lastError: message
      },
      secrets
    );

    await appendDiagnosticLogForActor(
      actor,
      {
        level: 'error',
        category: 'mcp',
        mcpServerId: serverId,
        message: `MCP connection failed for "${server.name}": ${message}`
      },
      secrets
    );

    return saved;
  }
}

export async function invokeMcpServerTool(params: {
  actor: CallerActorContext;
  serverId: string;
  toolName: string;
  argumentsPayload: Record<string, unknown>;
  allowAskApproved?: boolean;
  signal?: AbortSignal;
}): Promise<
  | { status: 'executed'; result: unknown }
  | { status: 'blocked'; reason: string }
  | { status: 'requires-confirmation'; reason: string }
> {
  const globalPerm = getToolPermissionForActor(params.actor, 'access_external_mcp');
  if (globalPerm.level === 'restricted' || globalPerm.level === 'read-only') {
    return {
      status: 'blocked',
      reason: `External MCP access is disabled by policy (${globalPerm.level}).`
    };
  }

  const { server, authToken } = resolveMcpServerWithTokenForActor(
    params.actor,
    params.serverId
  );
  if (!server.enabled) {
    return {
      status: 'blocked',
      reason: `MCP server "${server.name}" is disabled.`
    };
  }

  const toolPerm = server.toolPermissions[params.toolName] || globalPerm.level;
  if (toolPerm === 'restricted' || toolPerm === 'read-only') {
    return {
      status: 'blocked',
      reason: `MCP tool "${params.toolName}" on "${server.name}" is restricted.`
    };
  }

  if (toolPerm === 'ask-before-changes' && !params.allowAskApproved) {
    return {
      status: 'requires-confirmation',
      reason: `MCP tool "${params.toolName}" requires user approval (change tool permission to "allow-approved" in MCP Manager to allow agent execution).`
    };
  }

  const secrets = authToken ? [authToken] : [];
  const initRes = await sendMcpJsonRpc({
    server,
    authToken,
    id: 1,
    method: 'initialize',
    rpcParams: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'voicelab-production-studio', version: '1.0.0' }
    },
    signal: params.signal
  });

  await sendMcpJsonRpc({
    server,
    authToken,
    sessionId: initRes.sessionId,
    method: 'notifications/initialized',
    signal: params.signal
  }).catch(() => {});

  const callRes = await sendMcpJsonRpc({
    server,
    authToken,
    sessionId: initRes.sessionId,
    id: 2,
    method: 'tools/call',
    rpcParams: {
      name: params.toolName,
      arguments: params.argumentsPayload || {}
    },
    signal: params.signal
  });

  return {
    status: 'executed',
    result: JSON.parse(
      scrubSecretsFromText(JSON.stringify(callRes.rpc?.result ?? {}), secrets) || '{}'
    )
  };
}
