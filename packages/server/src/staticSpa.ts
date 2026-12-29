import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { sendText } from './httpUtils.js';

export const STRICT_SPA_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

export function resolveDefaultWebDistDir(explicitDir?: string): string {
  if (explicitDir && explicitDir.trim()) {
    return resolve(explicitDir);
  }
  const currentFile = fileURLToPath(import.meta.url);
  const currentDir = dirname(currentFile);
  // Compiled: packages/server/dist/src/staticSpa.js -> ../../../web/dist (packages/web/dist)
  // Also check ../../web/dist in case of flattened dist
  const candidates = [
    resolve(currentDir, '../../../web/dist'),
    resolve(currentDir, '../../web/dist'),
    resolve(process.cwd(), 'packages/web/dist'),
  ];
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'index.html'))) {
      return candidate;
    }
  }
  return candidates[0]!;
}

function buildFallbackOnboardingHtml(baseUrl: string, defaultProjectSlug: string): string {
  const esc = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const clean = esc(baseUrl.replace(/\/+$/, ''));
  const proj = esc(defaultProjectSlug);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>AgentSwarm Control Plane</title>
  <style>
    body { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background: #0b0e14; color: #e6edf3; margin: 0; padding: 2rem; line-height: 1.6; }
    .card { max-width: 760px; margin: 0 auto; background: #121721; border: 1px solid #263042; border-radius: 10px; padding: 1.5rem 2rem; }
    h1 { margin-top: 0; font-size: 1.35rem; color: #38bdf8; }
    code, pre { background: #0b0e14; border: 1px solid #263042; border-radius: 6px; padding: 0.2rem 0.45rem; color: #34d399; }
    pre { padding: 0.85rem; overflow-x: auto; }
    .muted { color: #8b949e; font-size: 0.9rem; }
  </style>
</head>
<body>
  <div class="card">
    <h1>AgentSwarm Control Plane — Online</h1>
    <p class="muted">Active default project: <code>${proj}</code> | Web SPA bundle (<code>packages/web/dist</code>) has not been built yet.</p>
    <p>Build the Web War-Room UI with:</p>
    <pre>pnpm --filter @agentswarm/web build</pre>
    <p>Available live endpoints:</p>
    <ul>
      <li>Streamable HTTP MCP: <code>POST ${clean}/mcp</code></li>
      <li>Realtime SSE Feed: <code>GET ${clean}/events</code></li>
      <li>Health Check: <code>GET ${clean}/api/v1/health</code></li>
      <li>Setup Snippets: <code>GET ${clean}/api/v1/setup</code></li>
    </ul>
  </div>
</body>
</html>`;
}

export function serveStaticSpa(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  webDistDir: string,
  baseUrl: string,
  defaultProjectSlug: string,
): boolean {
  const method = (req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return false;
  }

  const distRoot = resolve(webDistDir);
  const indexPath = join(distRoot, 'index.html');
  const hasBuiltSpa = existsSync(indexPath);

  if (!hasBuiltSpa) {
    const html = buildFallbackOnboardingHtml(baseUrl, defaultProjectSlug);
    if (method === 'HEAD') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(html)),
        'Content-Security-Policy': STRICT_SPA_CSP,
      });
      res.end();
      return true;
    }
    sendText(res, 200, html, 'text/html; charset=utf-8', {
      'Content-Security-Policy': STRICT_SPA_CSP,
    });
    return true;
  }

  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    pathname = '/';
  }

  const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const candidate = resolve(distRoot, relPath);

  // Strict path traversal protection
  const withinDist = candidate === distRoot || candidate.startsWith(`${distRoot}/`) || candidate.startsWith(`${distRoot}\\`);
  let filePath: string | null = null;

  if (withinDist && existsSync(candidate)) {
    try {
      const st = statSync(candidate);
      if (st.isFile()) {
        filePath = candidate;
      }
    } catch {
      filePath = null;
    }
  }

  // SPA history fallback for client-side routes (only when not requesting a missing asset file with extension)
  if (!filePath) {
    const hasAssetExt = /\.[a-zA-Z0-9]{2,8}$/.test(relPath) && !relPath.endsWith('.html');
    if (hasAssetExt) {
      sendText(res, 404, 'Not Found');
      return true;
    }
    filePath = indexPath;
  }

  const ext = extname(filePath).toLowerCase();
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  const buf = readFileSync(filePath);
  const cacheControl =
    filePath === indexPath ? 'no-cache' : 'public, max-age=31536000, immutable';

  res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': String(buf.length),
    'Cache-Control': cacheControl,
    'Content-Security-Policy': STRICT_SPA_CSP,
  });
  if (method === 'HEAD') {
    res.end();
  } else {
    res.end(buf);
  }
  return true;
}
