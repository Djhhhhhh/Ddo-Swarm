---
name: ddo-swarm
description: >-
  在 Antigravity 中发起、续跑与复盘 Ddo-Swarm 自主运行：支持主 Agent（`--goal`）开局动态设计
  混合分层评估体系与具名角色派单，或 15 秒只读勘察构造声明式 spec 启动 `ddo-swarm flow`，
  支持看门狗熔断后主 Agent 复盘改派与基于原 `runId` 原地续跑（`--resume`），打开交互式单页
  Ddo-Swarm 实时观测台（自动同步、主 Agent 分支 Pipeline DAG、按任务动态生成的 N 维混合评估点阵、
  四角色审计明细与角色过滤事件流），并诊断失败或防篡改隔离节点。每当用户想要运行、续跑、
  查看或审计 Ddo-Swarm 自主迭代闭环时激活。
---

# Ddo-Swarm 触发、原 Run 续跑与观测台技能

`Ddo-Swarm` 是一个自主执行与客观验收引擎（CLI + 无损 Git 代码树快照 + 防篡改外部验收门禁 + SQLite WAL 账本）。本插件将目标优先的对话触发能力、熔断后原 Run 续跑能力与原生 **Ddo-Swarm Workbench** 实时观测台整合在一起。

## 1. 目标优先发起新的 Swarm 运行（零底层配置问询）

当用户要求用 `Ddo-Swarm` 执行、修复或优化某项任务（或点击观测台顶栏 **`+ 发起运行`** 按钮）时，严格遵循「**先勘察、静默默认、最小追问**」原则：

1. **严禁向用户抛出一堆底层引擎参数**：
   - 不要询问用户选择 `ratchet`/`window`、`maxSteps`、`timeboxMs`、`profileName` 或要求用户手写 `eval.command` / `flow.json`。
   - 用户只需用自然语言说明本次**任务目标**即可（若用户点击 `+ 发起运行` 尚未说明目标，仅问一句「本次想构建、修复或优化什么目标？」）。
2. **先做 15 秒只读勘察，自动推导 `eval` 与默认配置**：
   - 快速只读查看目标仓库关键文件（如 `package.json`、`go.mod`、`pyproject.toml`、`Cargo.toml`、`Makefile` 及已有测试/基准目录），并运行 `ddo-swarm config list --json` 核对当前激活的可用 profile。
   - 自动推导宿主机客观验收命令 `eval.command`、`eval.args`、防篡改锁定目录 `eval.protectedPaths`（以及性能/质量优化类任务的可选 `eval.metric`）。
   - 后台静默采用确定性默认预算：`strategy.mode = "ratchet"`、`maxSteps = 5`、`maxRecoveryAttempts = 1`、当前激活可用 `profile`（若存在其他可用备用 profile 可按需填入 `fallbackProfiles`）。
3. **唯一问询门槛（仅以下两类情况才追问，否则 0 追问直跑）**：
   - 需求存在**重大业务方向歧义**（不同理解会导致产出方向完全相反，单测全绿但结果不是用户要的）；
   - 从项目现状**完全无法自动推导或构造客观可执行的 `eval` 验收标准**。
   - 触发追问时，仅用大白话问 1～2 个最关键的业务/验收问题，不夹带任何引擎内部参数名。
4. **启动方式（主 Agent 动态规划或声明式 Spec）并立即打开观测台**：
   - **主 Agent 原生动态规划（推荐）**：直接执行 `ddo-swarm flow --goal "<任务目标>" --cwd <repo> --json`（可按需附加 `--lead-profile` / `--reviewer-profile`），由引擎内主 Agent 基于只读仓库画像动态生成专属评估维度 `eval.dimensions[]`（宿主机硬探针 + 按需独立评审软维度）与具名执行子 Agent 派单计划。
   - **声明式 Spec 启动**：若已明确构造多维硬探针与角色花名册，写入临时 flow spec JSON（含 `lead`、`flows[].agent`、`eval.dimensions[]`），执行 `ddo-swarm flow --spec <path> --json`（全局已链接时直接用 `ddo-swarm`，否则使用 `node <Ddo-Swarm-repo>/bin/ddo-swarm.js flow ...`）。
   - 立即调用 `open_dashboard`，在侧栏打开原生观测台——运行期间每 1 秒静默自动同步，空闲时每 3 秒监听新运行。

## 2. 看门狗熔断与原 Run 原地续跑（铁律：禁止新建同名 Run）

**同一课题的所有失败重试、看门狗纠偏恢复与熔断后续跑必须归属同一个 `runId`，严禁另起同名新 Run 割裂 DAG 历史。**

当某次运行触发看门狗熔断（`status = "stopped"`）或执行异常（`status = "failed"`），或用户在观测台点击 **`▶ 原 Run 续跑`** 时：

1. **先查清根因**：调用 `get_run_detail`（或 `ddo-swarm inspect <runId> --json`）检查 `stopReason`、最后一步的 `verdictClass` / `summary` / `stderrSummary`（重点排查是否因驱动工具权限被拒 `denied_actions`、环境缺失、提示约束不足或步数耗尽导致空转）。
2. **原地续跑追加执行**：修正问题或准备针对性纠偏提示后，必须使用 `--resume <runId>` 在原 Run 上继续派发：
   ```bash
   ddo-swarm flow --resume <runId> --spec <path> \
     [--guidance "补充纠偏或排查方向"] \
     [--profile <altProfile>] \
     [--max-steps <n>] \
     [--reset-to-best] \
     --json
   ```
   - 续跑默认**保留熔断期间工作区的人工修改**作为新基线，并仍强制执行 `eval.protectedPaths` 的 SHA-256 防篡改校验；仅当明确需要丢弃手改并回到旧 `bestTreeSha` 时才附加 `--reset-to-best`。
   - 续跑完成后（或执行期间）调用 `open_dashboard`（`{ "runId": "<runId>" }`），在同一棵分支 Pipeline DAG 中查看完整演化。
   - 若原 Run 状态为 `tampered`（作弊隔离），系统按防篡改红线拒绝原地续跑，须先向用户核查原因。

## 3. 复盘与审计已有运行

- 调用 `open_dashboard`（`{}` 或 `{ "runId": "<id>" }`）打开单页原生观测台（顶栏运行切换器、主 Agent 根节点分支 Pipeline DAG、按任务动态生成的 N 维混合评估点阵、四角色花名册与步骤逐维评审明细、四角色过滤事件流）。
- 回答运行如何创建、某一步为何被回退/纠偏/续跑或整体评估健康度时，调用 `get_overview` 或 `get_run_detail`。
- 严禁凭空编造运行历史或指标。若 `hasLedger` 为 `false`，引导用户说出本次任务目标，由本技能自动勘察并直接发起真实 `ddo-swarm flow`。
