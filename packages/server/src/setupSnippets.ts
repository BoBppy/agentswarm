import type { Project } from '@agentswarm/core';

export interface SetupPayload {
  baseUrl: string;
  mcpUrl: string;
  sseUrl: string;
  defaultProject: string;
  serverFingerprint?: string;
  snippets: {
    joinUniversal: string;
    joinBash: string;
    joinPowerShell: string;
    noProxy: string;
    harnesses: {
      agy: string;
      dsh: string;
      dshu: string;
      pi: string;
      codex: string;
      claude: string;
    };
  };
}

export function buildSetupPayload(
  baseUrl: string,
  defaultProject: Project,
  memberName = '<YOUR_NAME>',
  serverFingerprint?: string,
): SetupPayload {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const mcpUrl = `${cleanBase}/mcp`;
  const sseUrl = `${cleanBase}/events`;
  const tokenPlaceholder = '<YOUR_TOKEN>';
  const noProxyHosts = '127.0.0.1,localhost,192.168.0.0/16,10.0.0.0/8,100.64.0.0/10,.local,.ts.net';

  const joinUniversal = `agentswarm join --url "${cleanBase}" --token "${tokenPlaceholder}" --member "${memberName}"`;
  const joinBash = `NO_PROXY="${noProxyHosts},\${NO_PROXY:-}" ${joinUniversal}`;
  const joinPowerShell = `$env:NO_PROXY="${noProxyHosts}"; ${joinUniversal}`;
  const noProxy = `export NO_PROXY="${noProxyHosts},\${NO_PROXY:-}"`;

  const agy = JSON.stringify(
    {
      mcpServers: {
        agentswarm: {
          url: mcpUrl,
          headers: {
            Authorization: `Bearer ${tokenPlaceholder}`,
            'X-Swarm-Harness': 'agy',
          },
        },
      },
    },
    null,
    2,
  );

  const pi = JSON.stringify(
    {
      mcpServers: {
        agentswarm: {
          type: 'http',
          url: mcpUrl,
          enabled: true,
          exposure: 'direct',
          timeout: 90,
          description: 'AgentSwarm team sync (call work_sync first)',
          headers: {
            Authorization: `Bearer ${tokenPlaceholder}`,
            'X-Swarm-Harness': 'pi',
          },
        },
      },
    },
    null,
    2,
  );

  const codex = [
    '[mcp_servers.agentswarm]',
    `url = "${mcpUrl}"`,
    'tool_timeout_sec = 90',
    `http_headers = { Authorization = "Bearer ${tokenPlaceholder}", "X-Swarm-Harness" = "codex" }`,
  ].join('\n');

  const claude = JSON.stringify(
    {
      mcpServers: {
        agentswarm: {
          type: 'http',
          url: mcpUrl,
          headers: {
            Authorization: `Bearer ${tokenPlaceholder}`,
            'X-Swarm-Harness': 'claude',
          },
        },
      },
    },
    null,
    2,
  );

  // Cordis patch format for DeepSeek Harness (~/.dsh/profiles/{desktop,web}/cordis.patch.yml)
  const dsh = [
    '- insert:',
    '    - id: agentswarm-mcp',
    '      name: "@deepseek-ai/dsh-mcp-client"',
    '      config:',
    '        serverName: agentswarm',
    '        transport: streamable-http',
    `        url: "${mcpUrl}"`,
    '        toolCallTimeoutMs: 90000',
    '        headers:',
    `          Authorization: "Bearer ${tokenPlaceholder}"`,
    '          X-Swarm-Harness: "dsh"',
  ].join('\n');

  // Cordis patch format for DeepSeek Harness Uncensored (~/.dsh-uncensored/profiles/{desktop,web}/cordis.patch.yml)
  const dshu = [
    '# ~/.dsh-uncensored/profiles/desktop/cordis.patch.yml (or web)',
    '- insert:',
    '    - id: agentswarm-mcp',
    '      name: "@deepseek-ai/dsh-mcp-client"',
    '      config:',
    '        serverName: agentswarm',
    '        transport: streamable-http',
    `        url: "${mcpUrl}"`,
    '        toolCallTimeoutMs: 90000',
    '        headers:',
    `          Authorization: "Bearer ${tokenPlaceholder}"`,
    '          X-Swarm-Harness: "dshu"',
    '          X-Swarm-Capabilities: "uncensored"',
  ].join('\n');

  return {
    baseUrl: cleanBase,
    mcpUrl,
    sseUrl,
    defaultProject: defaultProject.slug,
    ...(serverFingerprint ? { serverFingerprint } : {}),
    snippets: {
      joinUniversal,
      joinBash,
      joinPowerShell,
      noProxy,
      harnesses: {
        agy,
        dsh,
        dshu,
        pi,
        codex,
        claude,
      },
    },
  };
}
