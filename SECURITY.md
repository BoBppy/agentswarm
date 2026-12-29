# Security Policy & Deployment Hardening

AgentSwarm coordinates live team operations, exploit artifacts, flags, and harness MCP traffic across multiple teammates' machines. This document defines the recommended private-team deployment topologies, built-in server/CLI defenses, and secret hygiene practices.

---

## 1. Threat Model & Core Sovereignty Guarantee

- **Device Sovereignty**: The central server NEVER executes commands on teammates' machines and NEVER holds remote kill privileges. Hard-stops are enforced exclusively by each member's local `agentswarm run` wrapper acting on outbound SSE events.
- **Zero Server LLM Keys**: The server is 100% deterministic (`node:sqlite` + HTTP/SSE/MCP) and never stores or calls external LLM API keys.
- **Untrusted Data Boundary**: Challenge payloads, banners, HTTP headers, and retrieved KB L3 content (`[UNTRUSTED ADVISORY DATA]`) are untrusted input. Server-side sanitization gates strip local paths, tokens, flags, private IPs, and upstream safety-refusal boilerplate before promoting KB entries or exporting submission bundles.

---

## 2. Recommended Deployment Topologies (Zero VPN Conflicts)

AgentSwarm is designed to run cleanly **without requiring Tailscale or extra VPN tunnels** (so it never conflicts with teammates' existing Tailscale/EasyTier networks).

### Topology 1 — Public VPS with IP/CIDR Allowlist + TLS 1.3 + Browser-Hardened Edge Gate (Preliminary Rounds)
For online preliminary rounds hosted on a public VPS (fixed campus/lab egress CIDR or dynamic teammate home/hotspot IPs), initialize once with `--hardened --save` (or `agentswarm init-server --hardened`) so `~/.agentswarm/server.json` (`0600`) remembers your hardened profile, and thereafter start with just `agentswarm serve` (or `pnpm serve`):

```bash
# One-time setup: auto-generates 32-byte hex edgeSecret, enables trustProxy for HTTPS publicUrl, saves 0600 server.json
agentswarm serve --hardened --save \
  --host 127.0.0.1 --port 8765 \
  --public-url "https://swarm.example.com" \
  --allow-ips "127.0.0.1/32,<campus-or-lab-cidr>" \
  --default-project ctf2027-prelim

# Subsequent restarts recall every saved flag (CLI flags > AGENTSWARM_* env > server.json > defaults)
agentswarm serve            # inspect with --show-config, wipe with --reset-config
```

Built-in controls:
1. **TLS 1.3 Reverse Proxy**: Terminate HTTPS with Caddy 2 (auto Let's Encrypt) or Nginx using `deploy/Caddyfile.example` (`flush_interval -1` / `proxy_buffering off` for SSE/MCP). Bind AgentSwarm itself to `127.0.0.1:8765` so the Node process is never exposed without TLS.
2. **Built-In IP/CIDR Allowlist + Anti-Spoofing + Self-Lockout Guard**:
   - Set `--allow-ips` / `AGENTSWARM_ALLOW_IPS="127.0.0.1/32,<campus-or-lab-cidr>"` and `--trust-proxy` / `AGENTSWARM_TRUST_PROXY=1` (ONLY when behind a loopback/private reverse proxy; when unset, `X-Forwarded-For` is ignored so attackers cannot forge `X-Forwarded-For: 127.0.0.1`).
   - Non-matching client IPs receive `403` across `/mcp`, `/api/v1/*` (except `/health`), `/events`, and Web SPA routes.
   - **Dynamic Teammate IPs + Self-Lockout Protection (Zero Restart)**: Manage dynamic entries via the admin-only **IP Whitelist** section inside the Web panel's `Connect` drawer (shows live resolved `clientIp`, 1-click `+ 加入本机 IP`, read-only `config` chips vs removable dynamic chips) or via CLI (persisted atomically `0600` in `<dataDir>/allowlist.json`):
     ```bash
     agentswarm allowlist add <teammate-ip>/32 --include-current-ip
     agentswarm allowlist list
     agentswarm allowlist remove <old-ip>/32        # returns 400 if removal would lock out current IP unless --force
     ```
     Adding from an empty allowlist with `includeCurrentIp: true` atomically appends the admin's current `/32` or `/128`; removing the last entry (emptying/disabling the allowlist) remains allowed.
3. **256-Bit Edge Gate (`AGENTSWARM_EDGE_SECRET`) + Human Web Panel Session Hardening**:
   - Set `AGENTSWARM_EDGE_SECRET` (or `--hardened`) on the server and pass `--edge-secret <SECRET>` during `agentswarm join` (injects `X-Swarm-Gate` for MCP/CLI clients).
   - **Browser Edge-Gate Login**: `GET /`, `/assets/*`, and `/favicon*` remain loadable past the IP allowlist so browsers render the login shell, while `/api/v1/*`, `/events`, and `/mcp` remain strictly edge-gated. Unauthenticated `GET /api/v1/auth/config` (edge-gate exempt) returns strictly `{ edgeGateRequired: boolean }` so the Web login modal prompts for the Gate Secret when enabled.
   - **HMAC `HttpOnly` Cookie + `gateHash` Rotation Invalidation + Absolute TTL**: `POST /api/v1/auth/login` verifies both member Bearer Token and `gateSecret` (constant-time `verifyEdgeGateSecret`; failed gate attempts increment the per-IP `429` limiter) and mints an HMAC-signed `HttpOnly; SameSite=Lax; Secure` (on HTTPS) `agentswarm_session` cookie embedding `gateHash = sha256(edgeSecret).slice(0, 16)` plus server-side `iat` expiry (default `168` hours / 7 days, configurable via `AGENTSWARM_SESSION_TTL_HOURS` or `--session-ttl-hours`). Neither `token` nor `gateSecret` is ever written to `localStorage`/`sessionStorage`. Rotating `edgeSecret` immediately invalidates all previously issued cookies across `/api/v1/*` and `/events`.
4. **Per-Member Bearer Tokens + Per-IP Rate Limiting**:
   - Issue one token per teammate (`agentswarm token create --name <user> --role member`); revoke instantly if leaked (`agentswarm token revoke <id>`).
   - Repeated failed logins, invalid Bearer attempts, or wrong `gateSecret` submissions trigger per-IP `429 Too Many Requests` (`Retry-After: 60`).
5. **TOFU Server Fingerprint Pinning (`X-Swarm-Server-FP`)**:
   - The server derives a public fingerprint `sha256("agentswarm-fp:" + serverSecret).slice(0, 32)` and returns `X-Swarm-Server-FP` on responses.
   - `agentswarm join` captures and pins `serverFingerprint` in `~/.agentswarm/config.json` (`0600`).
   - Subsequent CLI requests and `agentswarm run` SSE connections abort loudly with `SERVER_FINGERPRINT_MISMATCH` if the server identity changes unexpectedly (MITM or proxy hijack). Intentional re-keying requires explicit `--trust-new-server`.
6. **Zero-Leak Health, Strict CSP & Hardened Headers**:
   - Unauthenticated `GET /api/v1/health` returns ONLY `{ "ok": true }` (no version or project slug fingerprinting).
   - Both the built Web SPA and fallback HTML enforce a strict Content Security Policy:
     `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`
   - Enforces strict request body caps (2 MiB JSON/MCP, configurable `AGENTSWARM_MAX_UPLOAD_MB` / `--max-upload-mb` default 32 MiB) plus `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and HSTS over HTTPS.
7. *(Optional Defense-in-Depth)*: Caddy client-certificate **mTLS** (`tls { client_auth { mode require_and_verify ... } }`) can be layered in front for TLS-layer client authentication.

### Topology 2 — Offline Semifinal / Onsite LAN (Zero External Network)
For air-gapped or local onsite semifinal networks:
```bash
AGENTSWARM_ALLOW_IPS="192.168.0.0/16,10.0.0.0/8,127.0.0.1/32" \
agentswarm serve --host 0.0.0.0 --port 8765 --data-dir ./semifinal-data --default-project semifinal
```
- Runs 100% locally with zero internet dependency and zero conflict with existing Tailscale/EasyTier interfaces.
- Teammates configure `NO_PROXY` for RFC1918 ranges so local proxies (Clash/Surge/V2Ray) never hijack LAN requests.

> *Optional VPN footnote*: Teams that do not have conflicting mesh networks may optionally bind `--host <vpn-ip>` over an existing WireGuard/Tailscale overlay instead of exposing a public port.

---

## 3. Open-Source & Competition Secret Hygiene

- **NEVER commit** any of the following to Git:
  - `<dataDir>/.server_secret`, `<dataDir>/allowlist.json`
  - `<dataDir>/agentswarm.db` (`-wal`, `-shm`) or unredacted `blobs/`
  - `~/.agentswarm/config.json` (`0600`, stores Bearer token, edge secret, and pinned fingerprint) and `~/.agentswarm/server.json` (`0600`, stores saved server profile including `edgeSecret` and `allowIps`)
  - Patched harness configs containing live tokens (`~/.gemini/config/mcp_config.json`, `~/.pi/agent/mcp.json`, `~/.codex/config.toml`, `~/.claude.json`, `~/.dsh*/profiles/*/cordis.patch.yml`)
- **Independent Verifier Secret Gate (`agentswarm-verifier`)**: Cold-start `role=verifier` sessions enforce a 4-gate check before co-signing flags or marking artifacts `VERIFY` — rejecting any artifact or replay output containing local host paths, tokens, or unredacted secrets.
- **Preliminary -> Semifinal Hygiene**: Use `agentswarm snapshot export` + `agentswarm snapshot import --merge-kb-only` to carry over ONLY sanitized `memory_items`, `skill_deltas`, and referenced blobs—leaving behind preliminary Bearer tokens, `.server_secret`, sessions, and raw preliminary challenges.

---

## 4. Reporting a Vulnerability

Do **not** open a public GitHub issue for security vulnerabilities. Report suspected issues privately to the maintainers with affected package (`core`, `server`, `cli`, `web`, or `deploy`), reproduction steps, and impact assessment.
