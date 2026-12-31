# Ddo-Swarm 反重力（Antigravity）插件

标准的反重力 Plugin（内置 SEP-1865 MCP App 可视化审阅界面与配套 Skill），独立拷贝安装到 `~/.gemini/config/plugins/ddo-swarm/` 后即可长期脱离仓库稳定运行。

## 核心能力

- **三入口原生嵌入与静默实时同步**：同时注册反重力右侧辅助栏 `+` 菜单（`aux_pane`）、左侧主导航全页视图（`global`）与对话内嵌卡片（`inline`），自动同步反重力明暗主题；无需手动刷新，运行中每 `1s` 静默增量同步，空闲时每 `3s` 监测新启动任务并自动聚焦。
- **单页连续流式审阅视图**（顶部自定义下拉框切换历史 Run，纯只读消费 `~/.ddo-swarm/ledger.db` 与 `events.jsonl`，零假数据）：
  1. **Pipeline 因果染色分支 DAG**：以主流程为起点横向渲染绿色胜出主干，失败/回退/作弊拦截步骤沿真实 `parent_span_id` 向下虚线分叉，点击节点直跳对应步骤明细；
  2. **当前单次 Run 4 维评估体系点阵**：严守单次 Run 作用域，纵轴呈现 `防篡改指纹锁` / `编译与运行健康` / `断言与指标达标` / `主干采纳与染色` 四道非补偿门控，横轴对应本次任务的每一步（`Step #1..#N`），并附数值指标走势图；
  3. **全步骤三角色执行明细 + 对话回传**：按步展示 `主流程派发输入`、`子 Agent 执行产出`（profile/model/driver/callId）与 `宿主机裁判验收`，支持一键 `发给对话排查 →` 附带上下文药丸；
  4. **启动配置、子 Agent 谱系与角色事件流**：展示目标仓库、策略与看门狗阈值、子 Agent 调用谱系表、可折叠的 `~/.ddo-swarm/config.json` 与按角色筛选的 `events.jsonl` 实时事件流。

## 快速一键独立安装

```bash
# 1. 一键独立拷贝安装到 ~/.gemini/config/plugins/ddo-swarm/（自包含，零 node_modules）
node plugins/antigravity/scripts/install.mjs

# 2. 查看安装状态
node plugins/antigravity/scripts/install.mjs --status

# 3. （可选）如果本机还没有历史运行记录，一键生成 2 条真实离线演示轨迹供立即体验
node plugins/antigravity/scripts/seed-demo-run.mjs

# 4. 卸载
node plugins/antigravity/scripts/install.mjs --uninstall
```

> 若修改了 `plugins/antigravity/ui/src/` 前端源码，先重建单文件产物再重跑安装命令：
> ```bash
> npm --prefix plugins/antigravity/ui install --no-package-lock
> npm --prefix plugins/antigravity/ui run build
> node plugins/antigravity/scripts/install.mjs
> ```

## 在反重力中打开

1. **右侧辅助面板**：点击反重力右侧面板的 **`+`** 菜单，选择 **`Ddo-Swarm`**；
2. **左侧全页视图**：在反重力左侧导航栏点击 **`Ddo-Swarm`**；
3. **对话唤起**：直接对反重力说「打开 Ddo-Swarm 观测面板查看近期评估点阵图」。
4. 若新安装后桌面端菜单尚未刷新缓存，刷新界面或重启一次反重力客户端即可。
