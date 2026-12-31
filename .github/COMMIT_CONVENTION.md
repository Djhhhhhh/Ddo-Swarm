# Commit、PR 与 Issue 关联格式规范（对齐 Ddo-Code-Flow）

## 1. Commit 提交格式

```text
<type>(<scope>): <摘要>

<可选正文：说明为什么改、关键取舍或影响范围>

<可选脚注：BREAKING CHANGE: ... / Refs: #N>
```

- **type**：必填，取 `feat / fix / docs / refactor / test / chore / perf / build / ci / revert`；
- **scope**：可选（省略时连同圆括号一起省略），推荐 `cli` / `config` / `contracts` / `provider` / `agy` / `log` / `runner` / `docs` / `github`；
- **摘要**：冒号后留 1 个空格，清晰描述实际变化（关联 Issue 时可在末尾附 `(#<issue>)`）；
- **正文（可选）**：与标题空一行，写动机、取舍与非显然约束；
- **破坏性变更**：脚注写 `BREAKING CHANGE: <说明与迁移方式>`；
- **干净边界**：严禁将 `.ddo/` 运行过程文件、个人 `~/.ddo-swarm/` 配置或无关运行日志提交进仓库。

示例（对齐 `Ddo-Code-Flow` 真实提交记录）：
- `feat(core): add phase 1 contracts, user-level config store, and CLI (#12)`
- `fix(log): preserve monotonic seq across resumed runId calls`
- `docs(github): align issue, PR, and commit templates with Ddo-Code-Flow`

## 2. PR 标题与正文格式（源自 `Ddo-Code-Flow` `deliver-pr`）

- **标题**：`【type】(scope):<中文摘要>`
  - 使用全角方括号 `【】`、半角圆括号 `()` 和半角冒号 `:`，**冒号后不加空格**；
  - `scope` 可省略，省略时连同圆括号一起省略；
  - `type` 根据实际变更选择（同上方 10 种），不机械套用 run 的 type；
  - 摘要用中文描述实际变化，代码标识保留原文。
  - 示例：`【feat】(provider):接入 agy-cli 驱动与流解析`、`【docs】:补充使用说明`。
- **正文**：固定保留以下 5 个二级标题及顺序（详见 `.github/pull_request_template.md`）：
  1. `## 变更摘要`
  2. `## 主要变更`
  3. `## 验证结果`（含 `### 测试` / `### 流程符合性` / `### 文档同步`）
  4. `## 风险与兼容性`
  5. `## 关联事项`（禁止从分支名猜测 issue，禁止使用 `Closes/Fixes/Resolves` 自动关闭指令）

## 3. Issue 关联评论格式（源自 `Ddo-Code-Flow` `link-issue`）

- 在 Issue 侧建立 PR 交付关联时，统一评论：
  ```text
  已由 PR #<编号> 交付：<URL>
  ```
- 约束：
  - 必须显式指定 Issue 编号，**禁止从分支名解析**；
  - 附带一句话交付说明即可；
  - **不自动关闭 Issue、不自动修改 label**，由用户自行决定是否关闭。
