# Commit 提交格式规范

本仓库采用简洁的 Conventional Commits 规范，与现有提交历史（`fix(docs): ...`、`docs: ...`）保持一致。

## 标准结构

```text
<type>(<scope>): <简明摘要>

<可选正文：说明为什么改、关键取舍或影响范围>

<可选脚注：Refs: #12 / BREAKING CHANGE: ...>
```

- **标题行**：
  - `<type>` 必填，使用下方约定枚举；
  - `(<scope>)` 可选（省略时连同圆括号一起去掉）；
  - 冒号后保留 **1 个空格**；
  - 摘要简明直白、动宾清晰，结尾不加句号，建议控制在 72 字符以内。
- **正文（可选）**：与标题空一行，写「动机 / 取舍 / 非显然约束」，不要复述 diff。
- **脚注（可选）**：关联 Issue 用 `Refs: #N`；存在不兼容变更（如修改 `config.json`、`events.jsonl` 或 5 位响应码契约）时必须加 `BREAKING CHANGE: <说明与迁移方式>`。

## 允许的 `type`

| type | 适用场景 |
| --- | --- |
| `feat` | 新增能力、命令、驱动或契约字段 |
| `fix` | 修复缺陷或行为偏差 |
| `docs` | 仅修改文档（`README.md`、`docs/` 等） |
| `refactor` | 不改变外部行为的代码整理或结构调整 |
| `test` | 仅新增或调整测试用例 |
| `chore` | 工程配置、目录清理等杂务 |

## 推荐 `scope`

`cli` · `config` · `contracts` · `provider` · `agy` · `log` · `runner` · `docs` · `github`

## 提交纪律

- **原子提交**：一次提交只做一件独立的事，不把功能改动与无关格式化混在一起。
- **干净边界**：严禁提交 `.ddo/` 流程过程文件、用户级 `~/.ddo-swarm/` 配置或个人运行日志。
- **真实可验**：提交前至少确保受影响脚本语法正确、相关 `node --test` 通过。

## 示例

推荐：
- `feat(provider): add agy-cli driver with stream-json parsing`
- `feat(config): manage user-level ~/.ddo-swarm/config.json profiles`
- `fix(log): preserve monotonic seq across resumed runId calls`
- `docs(github): define issue, PR, and commit templates`

避免：
- `update` / `fix bug` / `改动`（无 type、无信息量）
- `feat(cli): 完成所有开发并顺便删了 config 和改了文档.`（混杂多件无关改动、结尾带句号）
