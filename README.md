# Ddo-Swarm

面向 **AI-Native 零人工自迭代** 与 **Research 宽搜及快速实践** 的自主多 Agent 编码集群引擎（与只读保留的 Human-First 仓库 `Ddo-Code-Flow` 物理分治，运行时零外部依赖纯 ESM）。

> 当前状态：**Phase 1 最小自治内核（`width=1`）与首款反重力（Antigravity）单页实时观测插件已落地并通过全量自动化测试**；下一步将推进 Phase 1 实战准出与 Phase 2 轻量化并发集群。

## 核心特点

- **前置主 Agent 规划与四角色显式谱系**：内置 `lead`（主 Agent 指挥官，负责开局动态设计评估维度与角色派单、看门狗熔断时复盘改派）、`worker`（具名执行子 Agent，常规步由确定性内核低延迟直驱，规避每步强控的 15× Token 税）、`reviewer`（隔离会话独立 Skeptic 复核员）与 `verifier`（宿主机硬裁判）四类显式身份，全链路贯通 SQLite 账本、JSONL 事件流与观测台。
- **动态混合分层评估与非补偿硬证据**：每个任务由主 Agent 或 Spec 动态定制专属 `eval.dimensions[]`（宿主机 `hard_check` / `hard_metric` + 可选 `llm_judge` 软维度）；执行采用级联短路漏斗（SHA-256 防篡改锁 → 宿主机硬探针一票否决 → 硬门禁全绿才按需触发独立评审），绝不允许 LLM 自评覆盖硬门禁。
- **`Seeded GIT_INDEX_FILE` 无损代码树快照与单表投影**：连未跟踪新文件一并捕获且零污染主暂存区与 `.gitignore` 产物；依托 Node 22+ 内置 `node:sqlite` WAL 零冗余双表（`runs` + `operator_spans`，支持幂等加列迁移与旧库零报错兼容）实时聚合指标，并由 Antigravity 原生插件提供实时单页观测台。
- **零外部依赖与坏点隔离守恒绿**：纯 ESM（`Node.js >= 22`），合规接入官方 `agy-cli`（零代理、不改宿主全局配置，复用 `--json-schema` 结构化输出）与离线 `stub` 驱动；确定性病理看门狗自动拦截连续同错、无变更空转与树哈希环路，异常即复位并支持主 Agent 复盘改派，保证主工作树始终洁净。

## 演进进度与双轨路线

| 阶段 | 状态 | 引擎能力 | 观测 UI（同步演进） |
|---|---|---|---|
| **Phase 1 · 最小自治 Loop** | 底座已完成，待实战准出 | 已落地：`AtomicFlow` 单路状态机（`ratchet` / `window`）、无损 Git 快照、SHA-256 防篡改验收、病理看门狗、SQLite WAL 双表账本、4 组 CLI。<br>待补齐（下一专项）：按需独立 Skeptic 复核员、CAS 副信息（`asi_sha`）、失败自动换脑路由及真实标的 20 轮压测。 | 已落地：Antigravity 原生 MCP App 单页实时观测插件（分支 Pipeline DAG + 4 维评估点阵 + 三角色审计明细 + 实时事件流）。 |
| **Phase 2 · 轻量化双模 Swarm** | 规划中 | 基于已预留的 `parent_span_id` 扩展 `width=K` 隔离 `git worktree` 单胜者棘轮（零合并冲突）与 Research 并行假设树剪枝。 | 规划（Live UI v2）：同步升级多 Worker 并发触发泳道与假设树剪枝视图。 |
| **Phase 3 · 双态结构化 Memory** | 规划中 | 负向 `anti_pattern` 防重踩坑 + 正向 `reusable_tool` / `verified_skill` 经 30ms 快照洁净区重放准入。 | 规划：记忆准入与命中淘汰观测视图。 |
| **Phase 4 · 双图驱动 Hillclimbing** | 规划中 | 基于 `operator_spans` 单表自连接驱动跨版策略/记忆回归验证。 | 规划：跨版 A/B 差分点阵（Diff-Matrix）零退化验收视图。 |

## 已落地目录结构

```text
bin/
  ddo-swarm.js               # CLI 入口（config / run / flow / inspect）
src/
  config/store.js            # 用户级配置（~/.ddo-swarm/config.json）原子读写
  contracts/{schemas,validate}.js  # 5 位响应信封与全量数据结构校验
  diag/pathology.js          # 0 LLM 轨迹病理看门狗（repeated_error / no_change_loop / tree_cycle）
  flow/{atomic-flow,lead-agent,reviewer-agent,orchestrator}.js  # 前置主 Agent 规划/纠偏、独立评审与确定性 FSM 编排（width=1）
  ledger/db.js               # Node 内置 node:sqlite WAL 双表账本（runs + operator_spans，幂等列迁移）
  log/event-log.js           # 追加式 JSONL 事件流（events.jsonl，严格递增 seq）
  prompts/catalog.js         # 执行期 Prompt 模板目录（默认内置 zh-CN，支持配置/文件覆盖与 1.0.0 多语言预留）
  provider/                  # 两层合规驱动底座（registry、process-runner、agy-cli、stub）
  runner/run-once.js         # 单次调用编排器
  snapshot/git-snap.js       # Seeded GIT_INDEX_FILE 无损快照与复位
  verifier/eval-gate.js      # SHA-256 防篡改保护与三态外部验收门禁
test/                        # 6 组原生 node:test 自动化测试（核心引擎 + 反重力插件）
plugins/                     # 多宿主定制插件体系（首轮已落地 Antigravity MCP App 可视化插件，预留 vscode/codex）
docs/research/               # 8 份单页交互式调研与架构设计 HTML
.github/                     # Issue / PR / Commit 规范模板
```

## 前置要求与快速开始

- **运行环境**：`Node.js >= 22.0.0`（零外部依赖，无需 `npm install`）。
- **驱动依赖**：真实模型调用需本机已登录官方 `agy` CLI；离线联调与自动化测试可直接使用内置 `stub` 驱动。
- **默认本地数据路径**：配置文件 `~/.ddo-swarm/config.json`、SQLite 账本 `~/.ddo-swarm/ledger.db`、运行日志目录 `~/.ddo-swarm/runs/`（测试时可通过 `DDO_SWARM_HOME` 统一隔离）。

### 1. 初始化与管理用户级配置

```bash
# 初始化 ~/.ddo-swarm/config.json
node bin/ddo-swarm.js config init

# 查看已配置 profile 列表
node bin/ddo-swarm.js config list

# 切换默认 profile（离线验证可切换为 stub）
node bin/ddo-swarm.js config use stub

# 新增或更新 profile（支持 agy-cli / stub）
node bin/ddo-swarm.js config set my-agy --kind agy-cli --model gemini-helium-high --effort high --activate

# 查看当前生效的中文 Prompt 模板（默认内置 zh-CN，1.0.0 将扩展多语言包）
node bin/ddo-swarm.js config prompts list

# 自定义内联 Prompt 模板或绑定外部模板 JSON 文件（未覆盖项自动回退默认中文）
node bin/ddo-swarm.js config prompts set --key dispatch.header --value "# 专项任务：{{flowTitle}}（第 {{stepIndex}} 步）"
node bin/ddo-swarm.js config prompts set --file ./my-prompts.json
node bin/ddo-swarm.js config prompts unset dispatch.header
node bin/ddo-swarm.js config prompts reset
```

### 2. 单次调用（`run`）

```bash
# 使用 prompt 文本执行单次调用并输出标准 5 位 JSON 信封
node bin/ddo-swarm.js run --prompt "hello world" --profile stub --json

# 也支持 --prompt-file <path> 或 --input <task.json|->
node bin/ddo-swarm.js run --prompt-file ./prompt.txt --cwd /path/to/repo --json
```

### 3. 运行自主 `AtomicFlow` 闭环（`flow`）

```bash
# 方式 A：目标优先，由主 Agent 自动勘察仓库并动态生成专属评估体系与具名角色派单
node bin/ddo-swarm.js flow \
  --goal "优化 src/engine.js 吞吐率至 >= 90 并保持代码简洁可读" \
  --cwd /path/to/repo \
  --strategy ratchet \
  --max-steps 5 \
  --json

# 方式 B：按声明式 flow spec JSON 执行（支持 eval.dimensions[] 与 flow.agent 显式角色）
node bin/ddo-swarm.js flow \
  --spec ./task.flow.json \
  --strategy ratchet \
  --max-steps 5 \
  --json
```

### 4. 检视账本（`inspect`）

```bash
# 列出近期 run，或下钻单个 runId / spanId（只读访问 SQLite WAL）
node bin/ddo-swarm.js inspect
node bin/ddo-swarm.js inspect <runId-or-spanId> --json
```

### 5. 反重力（Antigravity）原生可视化插件一键安装

```bash
# 独立拷贝安装到 ~/.gemini/config/plugins/ddo-swarm/（自包含，零运行时 node_modules）
node plugins/antigravity/scripts/install.mjs

# （可选）生成 2 条真实离线演示轨迹，立即在反重力侧栏/全页查看分支 DAG、4 维评估点阵与三角色审计明细
node plugins/antigravity/scripts/seed-demo-run.mjs
```

更多多宿主插件约定与入口说明详见 [`plugins/README.md`](./plugins/README.md) 与 [`plugins/antigravity/README.md`](./plugins/antigravity/README.md)。

## 测试与语法检查

```bash
# 运行全部原生自动化测试（12 suites）
npm test

# 全量 JS / MJS 语法检查
find bin src test plugins/antigravity/server plugins/antigravity/scripts plugins/antigravity/ui -maxdepth 2 \( -name '*.js' -o -name '*.mjs' \) -not -path '*/node_modules/*' -print0 | xargs -0 -n1 node --check
```

## 交互式调研与架构设计文档

历史前期调研与架构设计沉淀保存在 [`docs/research/`](./docs/research/) 目录下（均为单页独立交互式 HTML；后续经对抗式复盘已裁减存量单体维护机制，落地实现以上方四阶段双轨演进路线为准）：

| 序号 | 文件 | 主题 |
| --- | --- | --- |
| 00 | [`docs/research/index.html`](./docs/research/index.html) | 文档总索引页 |
| 01 | [`docs/research/01-wave1-positioning.html`](./docs/research/01-wave1-positioning.html) | 全局定位、原仓边界审计与行业四象限对标 |
| 02 | [`docs/research/02-study1-confidence-autonomy.html`](./docs/research/02-study1-confidence-autonomy.html) | 自我划界、置信度硬量化与自主决策机调研 |
| 03 | [`docs/research/03-study2-dag-matrix-tuning.html`](./docs/research/03-study2-dag-matrix-tuning.html) | 根因染色流、二维健康点阵与 0.03 秒无损快照调优底座 |
| 04 | [`docs/research/04-ui-storyline.html`](./docs/research/04-ui-storyline.html) | 单主线控制台 UI 原型（三层望远镜：双分布点阵 → 染色流 → 日志抽屉） |
| 05 | [`docs/research/05-cluster-bootstrap-comm.html`](./docs/research/05-cluster-bootstrap-comm.html) | 一句话看菜下碟自动拉起集群 & 4 种零废话工单协同图解 |
| 06 | [`docs/research/06-full-architecture.html`](./docs/research/06-full-architecture.html) | 全链路五横层 + 双纵贯护栏整体大架构图 & 4 组 A/B 对比图 |
| 07 | [`docs/research/07-requirement-alignment.html`](./docs/research/07-requirement-alignment.html) | 全链路需求对齐与多隔间防跑偏三道防线、双联 UI 原型 & 3 组 A/B 对比图 |
