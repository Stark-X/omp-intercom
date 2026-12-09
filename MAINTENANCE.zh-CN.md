# 维护指南

[English](MAINTENANCE.md)

## 测试

```sh
npm test
python3 tests/cross-harness.py /path/to/pi-intercom/index.ts
```

跨环境测试要求 `PATH` 中有 `omp`、`pi` 和 `pi-intercom`，并使用本地模型测试替身。测试覆盖共享消息代理、跨项目投递、唤醒空闲会话、静默消息、请求与回复的匹配、会话切换和重新连接。

每次推送或提交拉取请求（PR）时，GitHub Actions 的 **Tests** 工作流都会在 Node.js 20 和 24 上运行单元测试，并使用固定版本运行跨环境集成测试。

## 翻译维护

默认分支上的英文语言文件、README、维护指南或第三方声明发生变化时，会运行 **Update Simplified Chinese translations** 工作流。也可以在默认分支上手动运行。它复用下文的修复模型服务配置，只翻译语言文件中变化的英文文案，并为更新后的中文文件生成一个待审 PR。翻译有改动的 Markdown 文档时，会以现有中文版为参考。

工作流会检查语言文件的键和占位符，并验证译文是否保留代码块、行内代码、标题和链接目标。合并前请人工审阅译文内容。工作流使用仓库的 Actions 令牌，创建 PR 所需的权限与兼容性修复相同。如果已有翻译 PR 在等待审核，会保留这个 PR，合并后再同步此后发生的英文改动。

工作流在 `.github/translation-sources.json` 中记录英文源文件的版本。等待译文同步时，缺少译文或占位符不兼容的消息会显示英文。当英文语言文件与记录的版本一致时，测试会严格检查中英文语言文件是否同步。

## 兼容性维护

**Upstream compatibility** 工作流每天在北京时间 05:23（前一天 UTC 21:23）运行。也可以从 **Actions → Upstream compatibility → Run workflow** 手动触发。工作流会解析 Pi、OMP、Bun 和 pi-intercom 在 npm 上的 `latest` 标签所指向的确切版本，然后测试固定版本基线、各项上游更新（OMP 和 Bun 一起测试），以及所有更新同时应用的组合。

如果基线通过，且某个更新后的版本组合能复现故障，工作流就使用 OpenCode 和你配置的模型提供方生成修复补丁。补丁通过单元测试和完整的集成测试矩阵后，工作流会向 `master` 提交 PR，并请求审阅。同一时间只保留一个待处理的自动修复 PR。

### 配置修复所用的模型提供方

请在仓库的 [Actions 变量](https://github.com/Stark-X/omp-intercom/settings/variables/actions)和 [Actions 密钥](https://github.com/Stark-X/omp-intercom/settings/secrets/actions)中添加以下配置。

| 配置项 | 位置 | 值 |
| --- | --- | --- |
| `REPAIR_BASE_URL` | 变量 | GitHub 托管运行器可以访问的 API 地址前缀，例如 `https://gateway.example.com/v1` 或 `https://openrouter.ai/api/v1`。 |
| `REPAIR_MODEL` | 变量 | 提供方的确切模型 ID。请选择支持工具调用的模型。 |
| `REPAIR_API_KEY` | 密钥 | 该 API 端点的访问密钥。 |
| `REPAIR_API` | 可选变量 | `chat-completions`（默认）、`responses` 或 `anthropic-messages`。 |

修复代理会根据所选协议，将 `/chat/completions`、`/responses` 或 `/messages` 附加到 API 地址前缀。代理只能修改适配器源码、技能和项目文档。要自动创建 PR，请在 [Actions 设置](https://github.com/Stark-X/omp-intercom/settings/actions)中启用 **Allow GitHub Actions to create and approve pull requests**。测试和兼容性报告使用本地模型测试替身，无需配置修复所用的模型提供方。

可选的 Actions 变量 `INTERCOM_REVIEWER` 指定修复 PR 的审阅者，默认为仓库所有者。

## 发布

PR 合并到 `master` 后，由 push 事件触发 **Tests**。Node 20/24 单测和固定版本的 Pi/OMP 集成测试全部通过后，发布任务才检查该提交对应的已合并 PR。修改 `src/` 中的源码或资源（文档、许可证或声明文件除外）、`skills/`、`package.json` 或 `package-lock.json` 才符合补丁发布条件；重命名时也检查原路径。PR 构建、未关联已合并 PR 的直接推送，以及只修改文档、测试或 CI 的 PR 不发版。

发布任务同时递增两个包版本文件中的版本号，原子推送版本提交和 tag，最后创建 GitHub Release。分支和 tag 规则需允许任务使用 `GITHUB_TOKEN` 推送。只有已通过测试的提交仍是 `master` 的最新提交时才会生成新版本；主干已前进则停止，不发布未经测试的代码。

要补发，在 **Actions → Tests → Run workflow** 选择 `master`，填入已合并的插件 PR 编号。工作流会重新测试选中的主干提交，并验证它包含该 PR。如果版本提交和匹配的 tag 已存在，就沿用它们，不重复递增版本。
