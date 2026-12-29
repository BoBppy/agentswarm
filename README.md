# AgentSwarm

[![CI](https://github.com/BoBppy/agentswarm/actions/workflows/ci.yml/badge.svg)](https://github.com/BoBppy/agentswarm/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.13-339933?logo=node.js&logoColor=white)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Cross-device, multi-harness semantic coordination control plane, Web War-Room, and device-sovereign hard-stop wrapper for multi-agent teams.**

[中文完整文档](#中文完整文档) · [Security Policy](SECURITY.md) · [Docker Deployment](deploy/docker-compose.yml) · [Reverse Proxy](deploy/Caddyfile.example) · [Agent Skills](skills/) · [License](LICENSE)

---

AgentSwarm sits cleanly above the terminals, IDEs, and agent harnesses your teammates already use (`agy`, `dsh`, `dshu`, `pi`, `codex`, `claude`) to eliminate the five biggest multi-agent operational losses: **duplicate work & forgotten stops after a solve, repeated dead-ends, runaway lottery-model token burn, cascading upstream safety-filter refusals in authorized CTF workflows, and knowledge loss between rounds.**

### Highlights

- **Device Sovereignty**: Every teammate controls their own machine. The central server never runs commands or kills processes remotely; local `agentswarm run` wrappers subscribe to SSE and terminate only their own spawned process tree on `SOLVED`, `STOP_IMMEDIATELY`, or wall-clock budget expiration.
- **5-Tool Lean Progressive MCP (`>80%` Schema Tax Cut)**: Default `/mcp` exposes 5 flat, domain-scoped tools (`work_sync`, `work_claim`, `work_report`, `ctf_submit_flag`/`dev_request_review`, and lazy dispatcher `swarm_call`), dropping per-turn schema overhead from ~4,100 to **~650 tokens** (`?profile=full` preserves all 13 legacy tools).
- **100% Deterministic, Zero-LLM-Key Server**: Powered by Node 22+'s built-in `node:sqlite` (WAL + CJK/English FTS5, zero native C++ addons). No server-side API keys required; specialist roles ([`skills/`](skills/)) run on teammate harnesses.
- **Layer A Generic Core + Layer B Domain Packs**: [`@agentswarm/core`](packages/core/) handles domain-agnostic coordination, CAS claims, 3-layer Living Case Files, deterministic sanitization, and ACE-evolving KB; [`@agentswarm/packs`](packages/packs/) ships `pack-ctf` (target leases, `<=10`/`<=3` Submission Governor, isolated redacted writeup exports) and `pack-dev` (module locks & review gates).
- **Public VPS -> Offline LAN Migration**: Hardened for public VPS (TLS 1.3 via [Caddy/Nginx](deploy/Caddyfile.example), IP/CIDR allowlist with self-lockout guard, 256-bit `X-Swarm-Gate` + HMAC `HttpOnly` cookie, CLI TOFU pinning) and 1-command `VACUUM INTO` hot snapshots (`agentswarm snapshot import --merge-kb-only`) to move distilled KB into air-gapped LANs without leaking old challenges.

### Architecture Overview

```text
  Teammate Machines (macOS / Linux / Windows — Full Device Sovereignty)
  ┌───────────────────────────┐   ┌─────────────────────────────────────┐
  │ Harnesses: agy / dsh /    │   │ Local Hard-Stop Wrapper             │
  │ dshu / pi / codex / claude│   │ `agentswarm run [--scout] -- <cmd>` │
  │ + Role Skills (skills/)   │   │ (Kills own process tree on SSE stop)│
  └─────────────┬─────────────┘   └──────────────────┬──────────────────┘
                │ Streamable HTTP /mcp               │ GET /events (SSE)
                │ (5-tool lean + X-Swarm-* headers)  │ & REST /api/v1/*
                └──────────────────┬─────────────────┘
                                   ▼
  ┌─────────────────────────────────────────────────────────────────────┐
  │ AgentSwarm Control Plane (@agentswarm/server — Zero LLM Keys)       │
  │  • Security: IP/CIDR Allowlist + X-Swarm-Gate + HMAC Cookie + TOFU  │
  │  • Layer A (@agentswarm/core): Projects, CAS Claims, Living Case    │
  │    Files, Sanitizer, Content-Addressed Blobs, FTS5 ACE Knowledge KB │
  │  • Layer B (@agentswarm/packs): pack-ctf | pack-dev                 │
  │  • Storage: Built-in node:sqlite (WAL + FTS5)  • UI: Web War-Room   │
  └─────────────────────────────────────────────────────────────────────┘
```

### Quick Start (60 Seconds)

**Prerequisites:** Node.js `>= 22.13` (built-in `node:sqlite`), `pnpm 12+` (source) or Docker ([`deploy/docker-compose.yml`](deploy/docker-compose.yml)).

```bash
# 1. Install & build
pnpm install && pnpm build

# 2. First-time hardened setup (saves 0600 ~/.agentswarm/server.json)
agentswarm serve --hardened --save \
  --public-url "https://swarm.example.com" \
  --allow-ips "127.0.0.1/32,198.51.100.0/24" \
  --default-project ctf2027-prelim --default-pack ctf

# Next time, start with two words (recalls full saved profile)
agentswarm serve

# 3. Issue a member token & onboard any teammate in 1 command (patches all 6 harnesses + installs skills)
agentswarm token create --name alice --role member
agentswarm join --url "https://swarm.example.com" --token "<YOUR_TOKEN>" --member "alice" --edge-secret "<GATE_SECRET>"

# 4. Run a 4-minute scout or full solve with automatic local hard-stop on SOLVED
agentswarm run --scout --title "ARX-ZUC-256" --category crypto -- pi -p "triage challenge and propose child scopes"

# 5. Hot-snapshot KB from Public VPS -> Offline Onsite LAN (zero old-challenge clutter)
agentswarm snapshot export --data-dir ./data --out ./prelim-snapshot.tar.gz
agentswarm snapshot import --in ./prelim-snapshot.tar.gz --data-dir ./semifinal-data --merge-kb-only
```

For full security architecture and hardening rules, see **[SECURITY.md](SECURITY.md)**. For the complete Chinese operational manual, read below.

---

## 中文完整文档

**跨设备、跨 Harness（`agy` / `dsh` / `dshu` / `pi` / `codex` / `claude`）多人多 Agent 语义协同控制面 + Web 指挥台 + 本机主权硬停封装器 + 预赛 VPS → 半决赛离线 LAN 一键迁移。**

AgentSwarm 叠加在队员已习惯的终端/IDE/Harness 之上，解决实战中最致命的五类损耗：**多人撞题与已解忘停、重复踩死胡同、高方差/抽奖模型盲跑烧预算、授权 CTF 误触上游安全过滤导致卡死、以及跨赛段团队经验无法沉淀复利**。

---

## 1. 核心设计理念

1. **设备主权独立（Device Sovereignty）**：每人只控制自己的电脑。中央服务端永远不远程接管或强杀他人机器上的 Shell；硬停由每台设备本机的 `agentswarm run` 封装器监听 SSE 自主终止自己拉起的子进程树。
2. **极简 5 工具渐进式 MCP（Token 压缩 `>80%`）**：默认 `/mcp` 暴露 **5 个超轻核心工具**（`work_sync`、`work_claim`、`work_report`、按领域包隔离的主工具 `ctf_submit_flag`/`dev_request_review`、以及按需懒加载分发器 `swarm_call`），并把静态客户端身份（`X-Swarm-Harness/Host/OS/Tier/Capabilities`）沉降到 HTTP Header，每轮工具 Schema 税从 ~4,100 tokens 骤降至 **~650 tokens**（同时保留 `?profile=full` 兼容旧版 13 工具）。
3. **100% 确定性零 LLM Key 服务端**：服务端基于 Node 22+/26 内置 `node:sqlite`（WAL + FTS5 中英分词，**零原生 C++ 编译依赖**），永不直连任何外部大模型 API。求解手（`agentswarm-solver`）、独立复现校验官（`agentswarm-verifier`）、战略参谋官（`agentswarm-advisor`）与蒸馏员（`agentswarm-distiller`）均作为标准 MCP 角色 + `SKILL.md` 由队员端按需接入。
4. **Layer A 通用协同底座 + Layer B 仓内强类型领域包**：
   - **Layer A (`@agentswarm/core`)**：100% 领域无关（Projects、WorkItems、CAS Claims、ResourceLeases、三层碑文活体案卷、强制指令信封、内容寻址制品库、确定性脱敏与防连锁拒答闸门、自进化 FTS5 记忆库）。
   - **Layer B (`@agentswarm/packs`)**：内置旗舰包 **`pack-ctf`**（易损靶机独占租约、Submission Governor `<=10`/`<=3` 闸门、跨题同构 `INTEL` 广播、按题严格隔离脱敏提交包导出）与 **`pack-dev`**（模块锁与 `dev_request_review` 合并审批闸门）。

---

## 2. 预赛公网 VPS vs 半决赛离线 LAN 部署与一键迁移

AgentSwarm 针对 CTF **线上预赛（公网 VPS）→ 线下半决赛（离线局域网）** 双场景原生设计，**不依赖 Tailscale**（避免与队员已运行的 Tailscale/EasyTier 冲突）：

| 维度 | 线上预赛（公网 VPS） | 线下半决赛（离线 LAN） |
|---|---|---|
| **网络拓扑** | Caddy TLS 1.3 反向代理 `127.0.0.1:8765` | 队长笔记本直连局域网 `0.0.0.0:8765` |
| **访问控制** | `AGENTSWARM_ALLOW_IPS` + `AGENTSWARM_TRUST_PROXY=1` + 动态 `agentswarm allowlist add <ip/32>` + `AGENTSWARM_EDGE_SECRET`（`X-Swarm-Gate`） | 可选 `AGENTSWARM_ALLOW_IPS=192.168.0.0/16,10.0.0.0/8,127.0.0.1/32` |
| **身份校验** | 每人独立 Bearer Token + Web 门禁双因子登录（HMAC `HttpOnly` Cookie + `gateHash` 轮转失效）+ IP 429 限流 + CLI TOFU `X-Swarm-Server-FP` 指纹钉扎 | 每人独立 Bearer Token + CLI TOFU 指纹钉扎 |
| **外网依赖** | 仅需公网 HTTPS 域名 | **100% 离线零外网依赖** |
| **知识传承** | 预赛实时蒸馏沉淀 `memory_items` + `skill_deltas` | `agentswarm snapshot import --merge-kb-only` 无损带入经验、不串旧题 |

### 2.1 两词记忆启动（Two-Word Remembered Startup）与本地离线 LAN

环境要求：**Node.js >= 22.13**（内置 `node:sqlite`）、**pnpm 12+**（源码）或 **Docker**（VPS）。

首次配置并保存服务端画像（原子 `0600` 写入 `~/.agentswarm/server.json`，支持 `--config <path>`），此后只需**两个词**即可带着全套安全加固与项目配置一键启动：

```bash
pnpm install && pnpm build

# 方式 A：公网 VPS / 加固模式首次配置并保存（--hardened 自动生成 32-byte hex edgeSecret 并打印一次，HTTPS publicUrl 自动开启 trustProxy）
agentswarm serve --hardened --save \
  --public-url "https://swarm.example.com" \
  --allow-ips "127.0.0.1/32,<campus-or-lab-cidr>" \
  --default-project ctf2027-prelim --default-pack ctf

# （或仅初始化写入 server.json 暂不启动服务）
agentswarm init-server --hardened --public-url "https://swarm.example.com" --allow-ips "127.0.0.1/32"

# 方式 B：离线半决赛局域网首次配置并保存（零 VPN 冲突）
agentswarm serve --save --host 0.0.0.0 --port 8765 \
  --data-dir ./semifinal-data --default-project semifinal --default-pack ctf \
  --allow-ips "192.168.0.0/16,10.0.0.0/8,127.0.0.1/32"

# 以后每次启动只需两个词（自动恢复已保存的全部配置；源码目录可直接 pnpm serve）
agentswarm serve
pnpm serve

# 查看当前生效配置（edgeSecret 自动脱敏，支持 --json）或清除已保存配置
agentswarm serve --show-config
agentswarm serve --reset-config
```

配置优先级严格遵循：**显式 CLI 参数 > `AGENTSWARM_*` 环境变量 > 已保存的 `~/.agentswarm/server.json` > 内置默认值**。

### 2.2 公网 VPS 部署（Caddy TLS 1.3 + Web 门禁加固 + IP 白名单）

使用 [`deploy/docker-compose.yml`](deploy/docker-compose.yml) 启动容器：

```bash
cd deploy

AGENTSWARM_ADMIN_TOKEN="<strong-admin-secret>" \
AGENTSWARM_EDGE_SECRET="<256-bit-team-gate-secret>" \
AGENTSWARM_TRUST_PROXY="1" \
AGENTSWARM_ALLOW_IPS="127.0.0.1/32,<campus-or-lab-cidr>" \
AGENTSWARM_SESSION_TTL_HOURS="168" \
AGENTSWARM_DEFAULT_PROJECT="ctf2027-prelim" \
AGENTSWARM_PUBLIC_URL="https://swarm.example.com" \
docker compose up -d --build
```

配置 Caddy 自动 HTTPS（参考 [`deploy/Caddyfile.example`](deploy/Caddyfile.example)，`cp Caddyfile.example Caddyfile`，Nginx 零缓冲配置亦附于同一文件）。队友若切换手机热点/家庭动态公网 IP，管理员可通过 CLI 或 Web 指挥台 `Connect` 抽屉内置的 **IP 白名单面板** 1 秒放行，无需重启 Caddy 或服务端（内置自锁防护：从空白名单开启时自动附带当前 IP，删除会导致自身失联的条目时默认返回 `400` 拦截）：

```bash
agentswarm allowlist add <teammate-ip>/32 --include-current-ip
agentswarm allowlist list
agentswarm allowlist remove <old-ip>/32        # 仅当确认覆盖自锁保护时追加 --force
```

### 2.3 预赛 VPS → 半决赛离线 LAN 一键迁移（`agentswarm snapshot`）

`agentswarm snapshot export` 使用 Node 内置 `node:sqlite` 的 **`VACUUM INTO`** 执行**热备份、WAL 安全、原子一致**的 SQLite 快照（无需停服、零损坏 WAL 风险），打包 `agentswarm.db`、`blobs/`、`.server_secret` 与 `snapshot-manifest.json`：

```bash
# 1. 预赛结束前/结束后在 VPS 上在线热导出（服务可继续运行）
agentswarm snapshot export --data-dir ./data --out ./prelim-snapshot.tar.gz

# 2. 通过 SCP / U 盘拷贝 prelim-snapshot.tar.gz 到半决赛离线局域网主机

# 3A. 推荐：仅合并沉淀的知识库、ACE 演化流水与引用制品到全新半决赛库
#     （带走全部 PITFALL / ENV_FIX / TRICK / SKILL_CARD，不把预赛旧题混入半决赛战情板！）
agentswarm snapshot import \
  --in ./prelim-snapshot.tar.gz \
  --data-dir ./semifinal-data \
  --merge-kb-only

# 3B. 或完整恢复全部赛题、成员与制品（目标目录已有数据时自动创建时间戳备份）
agentswarm snapshot import \
  --in ./prelim-snapshot.tar.gz \
  --data-dir ./restored-data
```

### 2.4 队员一键接入（`agentswarm join`）

队长签发独立 Token：

```bash
agentswarm token create --name alice --role member
```

队员执行 **1 条命令**，保存 `~/.agentswarm/config.json`（`0600`）、自动钉扎服务端 TOFU 指纹（`X-Swarm-Server-FP`）、带 `.bak` 备份幂等配置本机已安装的 **6 大 Harness**（含 `X-Swarm-*` 静态身份头与可选 `X-Swarm-Gate`），并无条件安装 **4 个 Jeopardy CTF 冠军级精简 Skill**（[`skills/`](skills/)：`agentswarm-solver`、`agentswarm-verifier`、`agentswarm-advisor`、`agentswarm-distiller`）：

```bash
agentswarm join \
  --url "https://swarm.example.com" \
  --token "<YOUR_TOKEN>" \
  --member "alice" \
  --edge-secret "<OPTIONAL_EDGE_SECRET>" \
  --harnesses auto
```

支持 `--harnesses auto|all|agy,dsh,dshu,pi,codex,claude` 与 `--pi-exposure direct|deferred`。

> **Clash / Surge / V2Ray 本地代理用户必看（`NO_PROXY`）**：
> 若本机开启代理，局域网 IP 可能被劫持导致 MCP 超时，请配置：
> ```bash
> export NO_PROXY="127.0.0.1,localhost,192.168.0.0/16,10.0.0.0/8,100.64.0.0/10,.local,.ts.net,${NO_PROXY:-}"
> ```
> ```powershell
> $env:NO_PROXY="127.0.0.1,localhost,192.168.0.0/16,10.0.0.0/8,100.64.0.0/10,.local,.ts.net"
> ```

---

## 3. 赛时零摩擦工作流：`--scout` 侦察、5 工具精简 MCP 与 `dshu` + `pi` 黄金搭档

### 3.1 5 工具精简 MCP 面（默认 `/mcp`）与 `?profile=full`

默认 `/mcp` 仅暴露 **5 个扁平高频工具**（`~650` tokens/turn，较旧版 13 工具节省 `>80%` 每轮输入税），并按当前项目领域包严格过滤（CTF 项目绝不泄露 `dev_request_review`，Dev 项目绝不泄露 `ctf_submit_flag`）：

| MCP 工具 | 核心职责 |
|---|---|
| **`work_sync`** | 合并 `work_ensure` + `work_brief` + 短窗口轮询（`wait_sec<=25`）。传 `title` 原子查重入场；传 `item_id` + `delta_only=true` 仅拉取增量变更（~80–250 tok）；不传则拉取 `<=100` 行紧凑战情板。 |
| **`work_claim`** | 合并认领与释放（`action="CLAIM"\|"RELEASE"`），支持易损靶机独占锁（`mode="EXCLUSIVE"`）、80% 预算交接 `handover_note` 以及 `outcome="REFUSED_BY_FILTER"` 误拒交接。 |
| **`work_report`** | 合并进展、发现、死胡同、跨题情报与留言板发帖（`kind="FINDING"\|"DEAD_END"\|"PROGRESS"\|"INTEL"\|"POST"`），内置防误拒连锁清洗闸门。 |
| **`ctf_submit_flag`** *(仅 `pack-ctf`)* / **`dev_request_review`** *(仅 `pack-dev`)* | 领域主提交闸门（CTF Flag 必须绑定已验证 `repro_artifact_id`，`<=10` 次支持独立 `verifier` 通过 `verified_by_session_id` / `work_artifact VERIFY` 联签，`<=3` 次自动推 Web 审批，通过即广播全队硬停）。 |
| **`swarm_call`** | 渐进式懒加载分发器，按需调用 `kb_search`、`kb_get`、`kb_propose`、`work_artifact`（`UPLOAD`/`LIST`/`GET_URL`/`VERIFY`）、`swarm_poll`、`target_lease` 或 `help`（`swarm_call(op="help", id="<op>")` 现查微 Schema），跨全 6 款 Harness 零常驻 Schema 开销。 |

> **向后兼容**：如需旧版 13 个独立工具，连接 `<URL>/mcp?profile=full` 即可无缝切换。

### 3.2 Jeopardy CTF 冠军级 4 角色蓝图与结构化 `scope_key` 工作流

融合 2024–2026 Jeopardy CTF 冠军体系（Cybench、EnIGMA、D-CIPHER、CRAKEN、MAPTA/XBOW、CAI、AIxCC、Excalibur/EGATS、OpenSage）的实战规律，AgentSwarm 在**零新增 MCP 工具、零新增数据库表**的前提下，通过 **4 个精简角色 Skill** + **结构化 `scope_key` 拓扑约定**驱动多机协作：

| 角色 (`--role`) | Skill 文件 | BPE 上限 | 核心职责 |
|---|---|---|---|
| **`solver`** | [`skills/agentswarm-solver/SKILL.md`](skills/agentswarm-solver/SKILL.md) | `<= 420` tok | **一线求解手**：按阶段认领 `scope_key`、执行 EnIGMA 反自言自语与脚本化 IAT（`gdb -batch` / `pwntools` / `r2 -c` / `\| head -c 4000`）、3-strike / ~35-call 回溯 `DEAD_END(invalidation_cond=...)`、D-CIPHER 纵向拆分 + `REFUSED_BY_FILTER` 无损交接、80% `HANDOVER_SOON` 交接。 |
| **`verifier`** | [`skills/agentswarm-verifier/SKILL.md`](skills/agentswarm-verifier/SKILL.md) | `<= 320` tok | **冷启动独立复现裁判**：不共享求解会话、不轻信文字叙述；认领 `verify:<id>` 在干净环境对真实靶机/二进制从零复现，校验 4 道硬闸门（可确定性复现、真实目标非本地 mock、精确 Flag 格式、零凭据/路径泄露），通过即 `swarm_call(op="work_artifact", action="VERIFY")` + `work_report(kind="FINDING")` 并联签 `ctf_submit_flag` 满足 `<=10` 次闸门，失败则发 `FAIL verify:<id>` 阻断幻觉提交。 |
| **`advisor`** | [`skills/agentswarm-advisor/SKILL.md`](skills/agentswarm-advisor/SKILL.md) | `<= 450` tok | **Jeopardy TDA/EGATS 参谋官与能力路由器**（纯读建议、零本机执行）：低 Token 增量巡检，识别扁平范围超时（`>8m` 拆 `static:`/`model:` -> `exploit:` 或双 `hyp:`）、Type-B 沉没成本死循环（`>15–20m` 或 `~35` 步强推证伪回溯）、`REFUSED_BY_FILTER` 能力路由至 `dshu`/`pi`/`uncensored`、低次数/抽奖模型提交派发 `@verifier`，并将 `INTEL` 降级为仅广播共享基建/libc/WAF 情报。 |
| **`distiller`** | [`skills/agentswarm-distiller/SKILL.md`](skills/agentswarm-distiller/SKILL.md) | 赛后按需 | **零 Key 赛后记忆蒸馏员**：对比获胜链与 `dead_ends`，按 **CRAKEN 触发精度规则**以 `<Symptom/Signature> -> <Key Insight or Falsification Check>` 撰写 L2 摘要，优先 ACE `PATCH` 增量演进团队知识库。 |

**结构化 `scope_key` 阶段约定**（零服务端改动编码 D-CIPHER 纵向流水线 + OpenSage 横向并行分支）：
- **`triage:<slug>`**：4 分钟 `--scout` 侦察/自动建档（映射附件/保护/路由 -> 发 1 条 `FINDING` + 2–3 个子 `scope_key` -> 释放 `DONE`；深题绝不在 4 分钟内草率标 `DEAD_END`）。
- **`static:<part>` / `model:<part>`**：纵向阶段 1 — 中性静态逆向、VM 语义还原、密码/Z3 数学建模（严格过滤模型 `agy`/`claude`/`codex` 100% 安全，产出脚本上传 `work_artifact` 后释放 `DONE`）。
- **`hyp:<angle>`**：横向并行假设分支（先写最廉价证伪检查，受 3-strike / ~35-call 回溯纪律约束）。
- **`exploit:<primitive>`**：纵向阶段 2 — 消费已验证 `static:`/`model:` 产物组装实打利用链；遇上游安全误拒立即 `RELEASE(REFUSED_BY_FILTER, exact_blocker="<中性子步骤>")` 转交 `dshu`/`pi`/`uncensored`。
- **`verify:<id>`**：冷启动 `verifier` 独立洁净室复现与联签闸门。

### 3.3 `--scout` 4 分钟侦察、独立验证器与硬停封装（`agentswarm run`）

用 `agentswarm run` 包裹任何无头 Agent 命令，既支持常规求解与独立复现硬停，也内置 **`--scout`** 4 分钟侦察预设（自动设定 `--budget-min 4 --tier lottery --role solver` 并注入 `AGENTSWARM_MODE=scout`）：

```bash
# 4 分钟低成本 triage 侦察探针：若已 SOLVED 零启动直接退出 0；4 分钟自动硬杀整棵子进程树
agentswarm run --scout --title "ARX-ZUC-256" --category crypto -- pi -p "triage:<slug>: map protections, equations, and propose 2-3 child scopes"

# 常规求解封装（20 分钟预算，队友解出或 Web 喊停毫秒级杀进程树）
agentswarm run --title "Kyber Drift" --category crypto --tier standard --budget-min 20 -- codex exec "solve kyber-drift.zip"

# 冷启动独立复现裁判（--role verifier 独立会话，干净回放 PoC 并满足 <=10 次 Submission Governor 联签）
agentswarm run --role verifier --item "<ITEM_ID>" --budget-min 5 -- pi -p "verify pending artifact for <ITEM_ID>"
```

### 3.4 `dshu` + `pi` 互补双打指南

实战中推荐将 **`dshu`**（`Water-Run/deepseek-harness-uncensored`）与 **`pi`**（`@earendil-works/pi-coding-agent`）组合使用：

- **`dshu`（`~/.dsh-uncensored`，`X-Swarm-Capabilities: uncensored`）**：零误拒长程自治攻坚手（DeepSeek Flash 高步数 Web/Desktop 工作台 + 内置 PayloadsAllTheThings），专门承接被严格过滤模型通过 `REFUSED_BY_FILTER` 交接出的授权 CTF 利用链/Web/Pwn 组装任务。
- **`pi`（`~/.pi/agent` 或 `$PI_CODING_AGENT_DIR`）**：可脚本化的多模型 CLI 手术刀与验证器（灵活切换 `deepseek-flash` / `step-5` / Gemini / Claude，搭配 IDA/Ghidra/Seep MCP 与 `agentswarm run --scout` 硬停封装，做静态结构还原、Z3 求解与最终复现脚本验证）。
- **一键联合配置**：
  ```bash
  agentswarm join --url "<URL>" --token "<TOKEN>" --member "<NAME>" --harnesses dshu,pi --pi-exposure direct
  ```
  - `dshu` 自动按真实 Cordis `- insert:` + `serverName: agentswarm` 格式写入 `desktop` 与 `web` 双 profile，自动注入 `X-Swarm-Capabilities: uncensored`，并无条件创建 `~/.dsh-uncensored/skills/` 安装技能包；
  - `pi` 自动尊重 `PI_CODING_AGENT_DIR`，以 `type: "http"`、`enabled: true`、`exposure: "direct"`（配合 5 工具精简面仅 ~650 tok；也可切 `--pi-exposure deferred`）写入配置。

---

## 4. 六大 Harness 配置与实测避坑指南

> 推荐直接用 `agentswarm join` 自动配置；所有 6 款 Harness 均自动注入 `X-Swarm-Harness`、`X-Swarm-Host`、`X-Swarm-OS`（以及按需 `X-Swarm-Tier`、`X-Swarm-Capabilities`、`X-Swarm-Gate`）静态头。

| Harness | 配置文件路径 | 关键避坑点 |
|---|---|---|
| **`agy`** | `~/.gemini/config/mcp_config.json` | 服务端对 `GET /mcp` 立即返回 `405` 防止 AGY 卡死在 `"still connecting"`。 |
| **`dsh`** | `~/.dsh/profiles/{desktop,web}/cordis.patch.yml`（尊重 `$DSH_HOME`） | **必须使用 `- insert:` 包裹并使用 `config.serverName: agentswarm`**（裸 `- id:` 仅覆盖已有插件，无法新增 MCP 客户端！）；`agentswarm join` 会无条件创建 `~/.dsh/skills/`。 |
| **`dshu`** | `~/.dsh-uncensored/profiles/{desktop,web}/cordis.patch.yml`（尊重 `$DSH_HOME`） | 同上使用 `- insert:` + `serverName: agentswarm`，默认注入 `X-Swarm-Tier: lottery` 与 `X-Swarm-Capabilities: uncensored`，自动扫描并配置 `desktop` 与 `web` 双 profile。 |
| **`pi`** | `~/.pi/agent/mcp.json`（尊重 `$PI_CODING_AGENT_DIR`） | 设为 `type: "http"`, `enabled: true`, `exposure: "direct"`（5 工具精简面友好，支持 `--pi-exposure deferred`）, `timeout: 90` 及清晰 `description`。 |
| **`codex`** | `~/.codex/config.toml` | 设 `tool_timeout_sec = 90` 并在 `http_headers` 注入 `Authorization` 与 `X-Swarm-*`。 |
| **`claude`** | `~/.claude.json`（或项目 `.mcp.json`） | 使用 `"type": "http"` 直连 Streamable HTTP；本地代理用户务必配置 `NO_PROXY`。 |

<details>
<summary>展开查看六大 Harness 手动配置片段</summary>

**1. `dsh` / `dshu` (`~/.dsh*/profiles/<desktop|web>/cordis.patch.yml` — 正确 Cordis `- insert:` 格式)**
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

**2. `pi` (`~/.pi/agent/mcp.json` 或 `$PI_CODING_AGENT_DIR/mcp.json`)**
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

## 5. 公网 VPS 与 Web 指挥台安全加固（概要）

面向公网 VPS 的私人队伍部署默认提供多层纵深防护（无需 Tailscale，零 VPN 冲突）：
- **浏览器友好 Edge Gate + HMAC `HttpOnly` Cookie 加固**：开启 `AGENTSWARM_EDGE_SECRET`（或 `--hardened`）后，`/` 与静态资源可先加载登录壳，前端通过未鉴权 `GET /api/v1/auth/config` 探测门禁状态并在登录框展示 `门禁密钥 (X-Swarm-Gate)`，经 `POST /api/v1/auth/login` 校验后签发 HMAC 签名 `HttpOnly; SameSite=Lax; Secure` Cookie（内嵌 `gateHash = sha256(edgeSecret).slice(0,16)` 与服务端绝对 `iat` 过期时间，默认 168h，支持 `AGENTSWARM_SESSION_TTL_HOURS`）。浏览器端**绝不**将 Token 或门禁密钥写入 `localStorage`/`sessionStorage`，且一旦轮转 `AGENTSWARM_EDGE_SECRET`，旧 Cookie 在 `/api/v1/*` 与 `/events` 立即失效；
- **严格 CSP 与加固响应头**：Web SPA 与回退页均强制下发 `STRICT_SPA_CSP`（禁止外部脚本、`frame-ancestors 'none'`、`base-uri 'self'`、`form-action 'self'`）及 `nosniff` / `DENY` / `no-referrer` / HSTS；
- **IP/CIDR 白名单 + 自锁防护 UI**：`AGENTSWARM_ALLOW_IPS` + `AGENTSWARM_TRUST_PROXY=1` 叠加管理端 `Connect` 抽屉内置 **IP 白名单** 面板（实时显示当前解析 `clientIp`、一键 `+ 加入本机 IP`、静态 `config` 与动态条目芯片、空白名单首次启用自动附带当前 IP、移除导致自锁条目时 `400` 拦截）与 CLI `agentswarm allowlist`；
- **每 IP 429 限流 + TOFU 指纹钉扎**：失败 Token/Gate 尝试均计入每 IP `429` 限流；`agentswarm join` 自动钉扎 `X-Swarm-Server-FP`，服务端身份突变立即告警中止（需显式 `--trust-new-server`）；
- **零泄露健康检查与脱敏闸门**：未鉴权 `/api/v1/health` 仅返回 `{ "ok": true }`，防止扫描器探测比赛 slug。

完整安全指南、Caddy mTLS 扩展与开源密钥卫生清单见 **[SECURITY.md](SECURITY.md)**。

---

## 6. 仓库结构与常用 CLI 速查

```text
agentswarm/
├── .github/workflows/ci.yml             # GitHub Actions CI (Node 22 + pnpm build/typecheck/test)
├── packages/
│   ├── core/       # @agentswarm/core   — Layer A 通用协同引擎 (SQLite WAL+FTS5, CAS, KB, Sanitizer)
│   ├── packs/      # @agentswarm/packs  — Layer B 强类型领域包 (pack-ctf, pack-dev)
│   ├── server/     # @agentswarm/server — 单进程控制面 (5-Tool Lean MCP, REST, SSE, Security, SPA)
│   ├── cli/        # @agentswarm/cli    — 零外依赖跨平台 CLI (serve/join/run/snapshot/allowlist/status/project/token/kb)
│   └── web/        # @agentswarm/web    — 低噪高质感 React 19 + Tailwind v4 Web 指挥台
├── skills/
│   ├── agentswarm-solver/SKILL.md       # <=420 BPE tok — Jeopardy 求解手（分相 scope_key / 反自言自语 / 回溯 / 误拒交接）
│   ├── agentswarm-verifier/SKILL.md     # <=320 BPE tok — 冷启动独立复现裁判（4 闸门洁净室回放 + VERIFY 联签）
│   ├── agentswarm-advisor/SKILL.md      # <=450 BPE tok — Jeopardy TDA/EGATS 参谋官与能力路由器（只读不执行）
│   ├── agentswarm-distiller/SKILL.md    # 零 Key 赛后 ExpeL/ACE + CRAKEN 触发精度记忆蒸馏员
│   └── SNIPPET_AGENTS_MD.md             # <=360 BPE tok — 即贴即用 AGENTS.md / CLAUDE.md / GEMINI.md 片段
├── deploy/                              # Dockerfile, docker-compose.yml, Caddyfile.example
├── SECURITY.md                          # 公网 VPS 白名单 / Edge Gate / TOFU / 离线 LAN 安全规范
└── LICENSE                              # MIT License
```

常用 CLI 速查：

```bash
agentswarm serve [--hardened] [--save] [--host 0.0.0.0] [--port 8765] [--data-dir ./data] [--allow-ips <csv>] [--edge-secret <sec>] [--trust-proxy|--no-trust-proxy] [--session-ttl-hours 168] [--show-config] [--reset-config]
agentswarm init-server [--hardened] [--public-url <URL>] [--allow-ips <csv>] [--default-project <SLUG>]
agentswarm join --url <URL> --token <TOKEN> --member <NAME> [--harnesses auto|all|agy,dsh,dshu,pi,codex,claude] [--pi-exposure direct|deferred] [--edge-secret <SEC>]
agentswarm run [--scout] [--role solver|verifier|advisor|distiller] [--title "<TITLE>" | --item <ID>] [--budget-min 20] -- <command> [args...]
agentswarm snapshot export --data-dir <DIR> --out <dest.tar.gz|dir>
agentswarm snapshot import --in <src.tar.gz|dir> --data-dir <targetDir> [--merge-kb-only]
agentswarm allowlist list | add <cidr> [--include-current-ip] | remove <cidr> [--force]
agentswarm status [--project <SLUG>]
agentswarm project list | create --slug <SLUG> --name "<NAME>" [--pack ctf|dev] [--default] | use <SLUG>
agentswarm token list | create --name <NAME> [--role member|admin|readonly] | revoke <ID>
agentswarm kb export-skills [--out <DIR>] [--scope team|project|all]
```

开发与验证：

```bash
pnpm install --frozen-lockfile
pnpm build && pnpm typecheck && pnpm test
```
