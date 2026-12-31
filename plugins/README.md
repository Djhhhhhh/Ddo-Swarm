# Ddo-Swarm 多宿主插件体系（`plugins/`）

本目录用于承载面向不同宿主软件（AI IDE / Agent 客户端 / 编辑器）的定制化插件，使 `Ddo-Swarm` 的集群创建上下文、动态评估体系点阵图、演化染色 DAG 与实时事件流能够以各宿主原生体验呈现并支持审阅。

## 目录规划

| 宿主目录 | 目标软件 | 当前状态 | 形态与复用策略 |
|---|---|---|---|
| [`antigravity/`](./antigravity/) | **Antigravity（反重力）** | **已落地（首轮）** | 标准反重力 Plugin + SEP-1865 MCP App（同时注册右侧 `aux_pane`、左侧全页 `global` 与对话 `inline` 三入口）+ 配套 Skill + 一键独立拷贝安装 |
| `vscode/` | VS Code / Copilot | 预留 | 复用 `antigravity/server/` 的标准 MCP Server 与 `data-reader.mjs` 只读聚合层，或封装为 Webview 扩展 |
| `codex/` | Codex CLI / App | 预留 | 复用同一 MCP Stdio 服务端与共享只读账本契约 |

## 架构铁律与边界

1. **主仓零依赖隔离**：主仓根目录 `package.json` 保持 0 运行时外部依赖；任何宿主侧构建工具或 UI SDK（如 `@modelcontextprotocol/ext-apps`、`esbuild`）必须严格隔离在对应插件的子目录（如 `plugins/antigravity/ui/`）内，不得写入主仓依赖。
2. **统一只读数据事实源**：各宿主插件统一以只读模式消费 `Ddo-Swarm` 本地落盘数据（默认 `~/.ddo-swarm/`，支持 `DDO_SWARM_HOME` 环境变量覆写）：
   - `ledger.db`：SQLite WAL 模式，插件必须以 `{ readOnly: true }` 打开，不阻塞集群写进程；
   - `runs/<runId>/events.jsonl`：按行容错解析，支持 `afterSeq` 增量拉取与字节上限截断；
   - `config.json`：仅读取脱敏后的配置摘要（不暴露密钥或私改配置）。
3. **独立安装自包含**：已安装到宿主的插件目录必须自包含运行（零 `node_modules` 运行时依赖、不依赖仓库相对路径），确保仓库切换分支或移动位置后插件仍可长期稳定使用。
