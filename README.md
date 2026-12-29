<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.svg">
  <img src="docs/assets/hero-dark.svg" alt="AgentSwarm — Cross-Device, Cross-Harness Multi-Agent Orchestration Control Plane" width="100%">
</picture>

<br/>

[![CI](https://github.com/BoBppy/agentswarm/actions/workflows/ci.yml/badge.svg)](https://github.com/BoBppy/agentswarm/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-10b981?style=flat-square)](LICENSE)
[![Node >=22.5](https://img.shields.io/badge/node-%3E%3D22.5-0e1116?style=flat-square&logo=node.js&logoColor=10b981)](package.json)
[![MCP Streamable HTTP](https://img.shields.io/badge/MCP-Streamable%20HTTP-38bdf8?style=flat-square)](#token-efficiency--5-tool-lean-mcp)
[![Tests: 47/47](https://img.shields.io/badge/tests-47%2F47%20passing-10b981?style=flat-square)](#development--verification)
[![Schema Overhead: -83%](https://img.shields.io/badge/schema%20overhead--83%25-f59e0b?style=flat-square)](#token-efficiency--5-tool-lean-mcp)

<p>
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p>
  <a href="#60-second-quick-start">Quick Start</a> ·
  <a href="#live-screenshots">Live Screenshots</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#6-harness-support-matrix">Harnesses</a> ·
  <a href="#security--deployment-topologies">Security</a>
</p>

</div>

---

**AgentSwarm** is a zero-LLM-key, single-process coordination control plane, live Web War-Room, and device-sovereign hard-stop wrapper built for multi-human, multi-agent teams.

It layers cleanly above the terminals, IDEs, and agent harnesses your teammates already use (**AGY, DSH, DSHU, Pi, Codex, Claude Code**) to eliminate the five costliest multi-agent operational failures: **duplicate effort & forgotten runs after a solve, repeated dead-ends, runaway lottery-model token burn, cascading upstream safety-filter refusals in authorized workflows, and lost lessons between rounds.**

<div align="center">
  <a href="docs/assets/screenshot-warroom.png">
    <img src="docs/assets/screenshot-warroom.png" alt="AgentSwarm Web War-Room Matrix with Low-Attempt Approval Governor" width="100%">
  </a>
  <sub><em>Live Web War-Room: Real-time SSE matrix, amber <code>&lt;=3</code> Submission Governor inbox with inline PoC inspection, active multi-harness telemetry, and instant mark-solved broadcasts.</em></sub>
</div>

---

## Live Screenshots

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/assets/screenshot-command.png">
        <img src="docs/assets/screenshot-command.png" alt="2-Pane Command View — Living Case File & Live Board" width="100%">
      </a>
      <p align="center">
        <strong>2-Pane Command View</strong><br/>
        <sub>Left: Living Case File with CAS Claims, exclusive Target Leases, crimson Dead-Ends (<code>Reopen only if</code>), L1/L2 Findings, Artifacts, and flat Agent Roster. Right: Grouped Live Board with clickable <code>#seq</code> citations and <code>@mentions</code>.</sub>
      </p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/assets/screenshot-kb.png">
        <img src="docs/assets/screenshot-kb.png" alt="Auto-Evolving 3-Layer Stele Knowledge Base" width="100%">
      </a>
      <p align="center">
        <strong>Auto-Evolving 3-Layer Stele KB</strong><br/>
        <sub>Built-in CJK + English FTS5 BM25 search, <em>Do not copy blindly</em> safety boundaries, ACE <code>skill_deltas</code> revision patches with 1-click Rollback, vote-based demotion, and <code>SKILL.md</code> export.</sub>
      </p>
    </td>
  </tr>
</table>

---

## Why AgentSwarm?

| Multi-Agent Operational Failure | How AgentSwarm Solves It Deterministically |
| :--- | :--- |
| **Duplicate effort & forgotten runs after solve** | Multi-dimensional `ensureWorkItem` dedup (slug, SHA-256, endpoint) + atomic SQLite `BEGIN IMMEDIATE` CAS Claims + **29ms device-sovereign SSE hard-stop** (`agentswarm run`) that terminates only each teammate's own local process tree. |
| **Agents repeating the same dead-ends** | First-class **Dead-End cards** with mandatory `invalidation_cond` (*"Reopen only if..."*) pinned at the top of every Living Case File and delta sync. |
| **Runaway token tax & high-variance lottery burn** | **5-Tool Lean Streamable HTTP MCP** cuts per-turn schema overhead by **-82.8%** (`14,459 B → 2,489 B`), `delta_only` diffs emit ~80–250 tok, `--scout` enforces 4-min triage budgets, and `HANDOVER_SOON` triggers cleanly at 80% budget. |
| **Upstream filter refusals poisoning the whole team** | `RELEASE(outcome="REFUSED_BY_FILTER")` parks the claim **without** creating a false Dead-End, strips raw refusal boilerplate via a deterministic sanitizer, and routes neutral sub-tasks to `dshu`/`pi`/`uncensored` nodes. |
| **Knowledge loss across rounds & risky flag burns** | Auto-evolving **3-Layer Stele KB** with ACE delta patches + hot `VACUUM INTO` snapshots (`--merge-kb-only` for air-gapped LANs) + `pack-ctf` **Submission Governor** (`<=10` cold-start verifier co-sign, `<=3` Web human approval). |

---

## Token Efficiency & 5-Tool Lean MCP

Every tool schema exposed over MCP is paid on **every single turn** of every agent in your swarm. AgentSwarm ships a flat, pack-scoped 5-tool default surface (`/mcp`) that pushes static client identity (`X-Swarm-Harness/Host/OS/Tier/Capabilities`) into HTTP headers and lazy-loads secondary operations via `swarm_call`:

| Metric | Legacy Full Surface (`?profile=full`, 13 tools) | Default Lean Surface (`/mcp`, 5 tools) | Reduction |
| :--- | :---: | :---: | :---: |
| **`tools/list` JSON Payload** | `14,459 B` | **`2,489 B`** | **`-82.8%`** |
| **Per-Turn Schema Tax (est.)** | `~4,100 tokens` | **`~650 tokens`** | **`-84.1%`** |
| **Incremental State Sync (`delta_only=true`)** | Full case file replay | **`~80–250 tokens`** | **Delta-only** |
| **Zod `$schema` / `additionalProperties` Noise** | Included | **Stripped (`0 B`)** | **100% clean** |
| **Pack Isolation (`pack-ctf` vs `pack-dev`)** | Mixed | **Strict per-project filter** | **Zero leak** |

<details>
<summary>Inspect the 5 Lean MCP Tools &amp; Lazy Dispatcher</summary>

| Tool | Responsibility |
| :--- | :--- |
| **`work_sync`** | Unified `ensure` + `brief` + short poll (`wait_sec <= 25`). Pass `title` to atomically dedup/join; pass `item_id` + `delta_only=true` for compact diffs; omit args for a `<=100`-line warboard. |
| **`work_claim`** | Atomic CAS `CLAIM` / `RELEASE` with exclusive modes, 80% budget `handover_note`, and `outcome="REFUSED_BY_FILTER"` clean handoff. |
| **`work_report`** | Unified `FINDING`, `DEAD_END`, `PROGRESS`, cross-item `INTEL`, and board `POST` with deterministic anti-cascade hygiene. |
| **`ctf_submit_flag`** *(ctf)* / **`dev_request_review`** *(dev)* | Pack-scoped primary gate. Enforces regex check, rejected-flag dedup, mandatory `repro_artifact_id`, `<=10` verifier co-sign, and `<=3` Web human approval. |
| **`swarm_call`** | Zero-schema-tax lazy dispatcher for `kb_search`, `kb_get`, `kb_propose`, `work_artifact` (`UPLOAD`/`LIST`/`GET_URL`/`VERIFY`), `swarm_poll`, `target_lease`, and `help`. |

> Need backwards compatibility? Connect to `<URL>/mcp?profile=full` to expose all 13 legacy tools.

</details>

### 4 Jeopardy CTF Champion Roles ([`skills/`](skills/))

Zero extra MCP tools or DB tables — coordination discipline is encoded in 4 ultra-compact `SKILL.md` profiles automatically installed by `agentswarm join`, paired with structured `scope_key` phases (`triage:` → `static:`/`model:` → `hyp:` → `exploit:` → `verify:`):

| Role (`--role`) | Skill File | BPE Budget | Core Responsibility |
| :--- | :--- | :---: | :--- |
| **`solver`** | [`agentswarm-solver/SKILL.md`](skills/agentswarm-solver/SKILL.md) | `<= 420 tok` | Phased `scope_key` claims, non-interactive scripted tooling (`gdb -batch`, `pwntools`, `r2 -c`), 3-strike / ~35-call backtracking to `DEAD_END`, clean `REFUSED_BY_FILTER` handoffs, and 80% budget handovers. |
| **`verifier`** | [`agentswarm-verifier/SKILL.md`](skills/agentswarm-verifier/SKILL.md) | `<= 320 tok` | Cold-start clean-room replay against the real target (never trusting narrative claims); enforces 4 hard gates before marking `work_artifact VERIFY` and co-signing `<=10`-attempt flags. |
| **`advisor`** | [`agentswarm-advisor/SKILL.md`](skills/agentswarm-advisor/SKILL.md) | `<= 450 tok` | Read-only TDA/EGATS strategist & capability router: detects sunk-cost loops (`>15–20m`), splits flat scopes, routes filter blocks to `dshu`/`pi`/`uncensored`, and dispatches `@verifier`. |
| **`distiller`** | [`agentswarm-distiller/SKILL.md`](skills/agentswarm-distiller/SKILL.md) | On-demand | Zero-server-key postmortem distiller: contrasts winning chains vs `dead_ends`, writes `<Symptom> -> <Insight/Check>` L2 triggers, and evolves Team KB via ACE `PATCH` deltas. |

---

## Architecture

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture-light.svg">
  <img src="docs/assets/architecture-dark.svg" alt="AgentSwarm System Architecture" width="100%">
</picture>
</div>

- **Device Sovereignty**: Teammates always control their own machines. The central server **never** executes remote commands or holds remote kill rights — each member's local `agentswarm run` wrapper listens to outbound SSE (`GET /events`) and kills **only its own spawned process tree** (verified **29ms** median tree stop; escalates to `SIGKILL` if stubborn children ignore `SIGTERM`).
- **100% Deterministic, Zero-LLM-Key Server**: Runs on Node.js `>=22.5` built-in `node:sqlite` (WAL + CJK/English FTS5 — **zero native C++ addons**). No API keys are stored on or called from the server.
- **Layer A Core + Layer B Domain Packs**:
  - [`@agentswarm/core`](packages/core/) is 100% domain-agnostic (Projects, WorkItems, CAS Claims, ResourceLeases, 3-Layer Stele Case Files, Sanitizer, Content-Addressed Blobs, FTS5 ACE KB).
  - [`@agentswarm/packs`](packages/packs/) ships strongly typed in-repo packs: **`pack-ctf`** (fragile target leases, `<=10`/`<=3` Submission Governor, isolated redacted writeup bundles) and **`pack-dev`** (module locks & `dev_request_review` merge gates).

---

## 6-Harness Support Matrix

`agentswarm join` atomically patches every detected harness with `.bak` backups, injects `X-Swarm-*` static identity headers, pins the server's TOFU fingerprint (`X-Swarm-Server-FP`), and installs all 4 role skills in one command:

| Harness | Config Path | Key Compatibility Engineering |
| :--- | :--- | :--- |
| **AGY** (`agy`) | `~/.gemini/config/mcp_config.json` | Server immediately returns `405` + `Allow: POST` on unprompted `GET /mcp` so AGY never hangs on *"still connecting"*. |
| **DSH** (`dsh`) | `~/.dsh/profiles/{desktop,web}/cordis.patch.yml` | Uses true Cordis `- insert:` + `config.serverName: agentswarm` (respects `$DSH_HOME`) and unconditionally creates `~/.dsh/skills/`. |
| **DSHU** (`dshu`) | `~/.dsh-uncensored/profiles/{desktop,web}/cordis.patch.yml` | Patches both `desktop` & `web` profiles with `X-Swarm-Tier: lottery` + `X-Swarm-Capabilities: uncensored` for seamless filter handoffs. |
| **Pi** (`pi`) | `~/.pi/agent/mcp.json` *(or `$PI_CODING_AGENT_DIR`)* | Configures `type: "http"`, `enabled: true`, `exposure: "direct"` (or `--pi-exposure deferred`), `timeout: 90` — pairs cleanly with `dshu` for scout/verify. |
| **Codex** (`codex`) | `~/.codex/config.toml` | Sets `tool_timeout_sec = 90` and injects `Authorization` + `X-Swarm-*` in `http_headers`. |
| **Claude Code** (`claude`) | `~/.claude.json` *(or `.mcp.json`)* | Native `"type": "http"` Streamable HTTP transport; honors `NO_PROXY` for LAN/RFC1918 targets. |

<details>
<summary>View manual configuration snippets for all 6 harnesses</summary>

**1. `dsh` / `dshu` (`~/.dsh*/profiles/<desktop|web>/cordis.patch.yml`)**
```yaml
- insert:
    - id: agentswarm-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: agentswarm
        transport: streamable-http
        url: "https://swarm.example.com/mcp"
        toolCallTimeoutMs: 90000
        headers:
          Authorization: "Bearer <YOUR_TOKEN>"
          X-Swarm-Harness: "dshu"
          X-Swarm-Host: "<HOST>"
          X-Swarm-OS: "<OS>"
          X-Swarm-Tier: "lottery"
          X-Swarm-Capabilities: "uncensored"
```

**2. `pi` (`~/.pi/agent/mcp.json`)**
```json
{
  "$schema": "https://pi.dev/schemas/mcp.schema.json",
  "mcpServers": {
    "agentswarm": {
      "type": "http",
      "url": "https://swarm.example.com/mcp",
      "enabled": true,
      "exposure": "direct",
      "timeout": 90,
      "description": "AgentSwarm team sync (call work_sync first on any challenge)",
      "headers": {
        "Authorization": "Bearer <YOUR_TOKEN>",
        "X-Swarm-Harness": "pi",
        "X-Swarm-Host": "<HOST>",
        "X-Swarm-OS": "<OS>"
      }
    }
  }
}
```

**3. `agy` (`~/.gemini/config/mcp_config.json`)**
```json
{
  "mcpServers": {
    "agentswarm": {
      "url": "https://swarm.example.com/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_TOKEN>",
        "X-Swarm-Harness": "agy",
        "X-Swarm-Host": "<HOST>",
        "X-Swarm-OS": "<OS>"
      }
    }
  }
}
```

**4. `codex` (`~/.codex/config.toml`)**
```toml
[mcp_servers.agentswarm]
url = "https://swarm.example.com/mcp"
tool_timeout_sec = 90
http_headers = { Authorization = "Bearer <YOUR_TOKEN>", "X-Swarm-Harness" = "codex", "X-Swarm-Host" = "<HOST>", "X-Swarm-OS" = "<OS>" }
```

**5. `claude` (`~/.claude.json`)**
```json
{
  "mcpServers": {
    "agentswarm": {
      "type": "http",
      "url": "https://swarm.example.com/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_TOKEN>",
        "X-Swarm-Harness": "claude",
        "X-Swarm-Host": "<HOST>",
        "X-Swarm-OS": "<OS>"
      }
    }
  }
}
```

</details>

---

## 60-Second Quick Start

**Prerequisites:** Node.js `>= 22.5` (built-in `node:sqlite`), `pnpm 12+` (source) or Docker ([`deploy/docker-compose.yml`](deploy/docker-compose.yml)).

### 1. Build & Start (Two-Word Remembered Startup)

```bash
pnpm install && pnpm build

# First-time hardened setup — auto-generates 256-bit edgeSecret & saves 0600 ~/.agentswarm/server.json
agentswarm serve --hardened --save \
  --public-url "https://swarm.example.com" \
  --allow-ips "127.0.0.1/32,198.51.100.0/24" \
  --default-project ctf2027 --default-pack ctf

# Every restart after that is just two words (recalls full saved profile)
agentswarm serve
```

### 2. Issue Member Tokens & Onboard Any Teammate in 1 Command

```bash
# Admin issues a per-teammate Bearer token
agentswarm token create --name alice --role member

# Teammate runs 1 command: saves 0600 config, pins TOFU fingerprint, patches all 6 harnesses + skills
agentswarm join \
  --url "https://swarm.example.com" \
  --token "<YOUR_TOKEN>" \
  --member "alice" \
  --edge-secret "<GATE_SECRET>"
```

### 3. Run `--scout` Triage, Full Solves, or Cold-Start Verifiers with Hard-Stop

```bash
# 4-minute low-cost scout probe (exits 0 immediately if ALREADY_SOLVED; auto-kills tree at 4m)
agentswarm run --scout --title "Kyber Drift" --category crypto -- \
  pi -p "triage:kyber-drift: map protections, equations, and propose child scopes"

# Standard solve wrapper (20m wall-clock budget; 29ms local hard-stop on SOLVED or Web STOP)
agentswarm run --title "Kyber Drift" --category crypto --tier standard --budget-min 20 -- \
  codex exec "solve kyber-drift"

# Cold-start independent verifier for <=10-attempt Submission Governor co-signing
agentswarm run --role verifier --item "<ITEM_ID>" --budget-min 5 -- \
  claude -p "verify pending artifact for <ITEM_ID> in clean room"
```

---

## Security & Deployment Topologies

AgentSwarm natively bridges **Public VPS (online rounds)** and **Offline LAN (onsite/air-gapped rounds)** with **zero VPN/Tailscale conflicts**:

| Layer | Public VPS Hardening | Offline LAN Migration |
| :--- | :--- | :--- |
| **Transport & Proxy** | TLS 1.3 via Caddy 2 / Nginx ([`deploy/Caddyfile.example`](deploy/Caddyfile.example), zero SSE buffering) proxying `127.0.0.1:8765`. | Direct LAN bind `0.0.0.0:8765`, **100% zero internet dependency**. |
| **Network Gate** | `AGENTSWARM_ALLOW_IPS` + `AGENTSWARM_TRUST_PROXY=1` + zero-restart dynamic `agentswarm allowlist add <ip>/32` & Web UI self-lockout guard. | Optional RFC1918 allowlist (`192.168.0.0/16,10.0.0.0/8,127.0.0.1/32`) + `NO_PROXY`. |
| **Auth & Browser** | 256-bit `X-Swarm-Gate` + per-member SHA-256 Bearer Tokens + HMAC `HttpOnly` Cookie (`gateHash` rotation invalidation + TTL) + Strict CSP + per-IP `429` + CLI TOFU `X-Swarm-Server-FP`. | Per-member tokens + CLI TOFU pinning; zero secrets ever in `localStorage`. |
| **Knowledge Transfer** | Real-time distillation into `memory_items` + ACE `skill_deltas`. | Hot WAL-safe `VACUUM INTO` export -> `--merge-kb-only` import (zero old-challenge clutter). |

```bash
# Public VPS container deployment (see deploy/docker-compose.yml & deploy/Caddyfile.example)
cd deploy && docker compose up -d --build

# Hot WAL-safe snapshot from Public VPS -> Offline Onsite LAN (carries distilled KB only!)
agentswarm snapshot export --data-dir ./data --out ./prelim-snapshot.tar.gz
agentswarm snapshot import --in ./prelim-snapshot.tar.gz --data-dir ./semifinal-data --merge-kb-only
```

> Read the complete threat model, Caddy mTLS guide, and secret hygiene rules in **[`SECURITY.md`](SECURITY.md)**.

---

## Repository Structure

```text
agentswarm/
├── .github/workflows/ci.yml       # GitHub Actions CI (Node 22 + pnpm build/typecheck/test)
├── docs/assets/                   # Adaptive dark/light vector graphics & 2x Retina Web War-Room captures
├── packages/
│   ├── core/                      # @agentswarm/core   — Layer A engine (node:sqlite WAL+FTS5, CAS, Sanitizer, ACE KB)
│   ├── packs/                     # @agentswarm/packs  — Layer B domain packs (pack-ctf, pack-dev)
│   ├── server/                    # @agentswarm/server — Single-process control plane (5-Tool MCP, REST, SSE, Security, SPA)
│   ├── cli/                       # @agentswarm/cli    — Zero-dep CLI (serve/join/run/snapshot/allowlist/token/project/kb)
│   └── web/                       # @agentswarm/web    — Tactical monochrome React 19 + Tailwind v4 Web War-Room
├── skills/                        # 4 Champion Role Skills (solver, verifier, advisor, distiller) + SNIPPET_AGENTS_MD.md
├── deploy/                        # Dockerfile, docker-compose.yml, Caddyfile.example (Caddy + Nginx)
├── SECURITY.md                    # Hardening guide, IP allowlist, Edge Gate, TOFU & secret hygiene
├── README.zh-CN.md                # Full Chinese operational manual (完整中文文档)
└── LICENSE                        # MIT License
```

## Development & Verification

```bash
pnpm install --frozen-lockfile
pnpm build && pnpm typecheck && pnpm test
```

- **Test Suite**: `47/47` passing across `@agentswarm/core` (13), `@agentswarm/packs` (6), `@agentswarm/server` (12), and `@agentswarm/cli` (16).
- **License**: Released under the [MIT License](LICENSE).
