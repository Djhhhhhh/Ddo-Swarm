---
name: ddo-swarm
description: >-
  在 Antigravity 中发起与复盘 Ddo-Swarm 自主运行：为项目配置并启动
  `ddo-swarm flow`，打开交互式单页 Ddo-Swarm 实时观测台（自动同步、分支
  Pipeline DAG、单次运行 4 维评估点阵、单步三角色审计与角色过滤事件流），
  并诊断失败或防篡改隔离节点。每当用户想要运行、查看或审计 Ddo-Swarm 自主
  迭代闭环时激活。
---

# Ddo-Swarm 触发与观测台技能

`Ddo-Swarm` 是一个自主执行与客观验收引擎（CLI + 无损 Git 代码树快照 + 防篡改外部验收门禁 + SQLite WAL 账本）。本插件将对话触发能力与原生 **Ddo-Swarm Workbench** 实时观测台整合在一起。

## 1. 从对话发起新的 Swarm 运行

当用户要求用 `Ddo-Swarm` 执行或优化某项任务（或点击观测台顶栏 **`+ 发起运行`** 按钮）时：

1. 若用户尚未提供，先确认 3 项输入（默认使用中文编写任务描述与护栏规则）：
   - **任务目标（`flow.prompt`）**：自主循环要构建、修复或优化的具体目标；
   - **客观验收器（`eval.command` 及可选 `protectedPaths`、`metric`）**：决定保留（Keep）或回退（Reset）的宿主机测试或基准命令；
   - **运行预算（`strategy.mode`：`ratchet` 或 `window`，以及 `maxSteps`、`profileName`）**。
2. 写入临时 flow spec JSON（例如 `/tmp/ddo-swarm-task.flow.json`），并执行 `ddo-swarm flow --spec <path> --json`（全局已链接时直接用 `ddo-swarm`，否则使用 `node <Ddo-Swarm-repo>/bin/ddo-swarm.js flow ...`）。
3. 立即调用 `open_dashboard`，在侧栏打开原生观测台——运行期间每 1 秒静默自动同步，空闲时每 3 秒监听新运行。

## 2. 复盘与审计已有运行

- 调用 `open_dashboard`（`{}` 或 `{ "runId": "<id>" }`）打开单页原生观测台（顶栏运行切换器、分支 Pipeline DAG、单次运行 4 维评估点阵、单步三角色审计明细、启动配置与子 Agent 谱系、角色标签事件流）。
- 回答运行如何创建、某一步为何被回退/隔离或整体评估健康度时，调用 `get_overview` 或 `get_run_detail`。
- 严禁凭空编造运行历史或指标。若 `hasLedger` 为 `false`，引导用户发起真实 `ddo-swarm flow` 或执行演示数据生成脚本。
