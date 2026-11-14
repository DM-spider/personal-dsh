# 个人工作平台 · 插件工作区

基于 dsh 桌面版，提供归档、会话、报告和自进化四个板块。侧栏 PDSH 分组由独立插件注册，各板块可分别启停。

## 源码与配置

| 包 | 用途 | 配置入口 |
|---|---|---|
| `plugin-archive` | 文档归档及独立的 `session-sync` 模块 | `cordis.patch.yml`、面板设置 |
| `plugin-daily-report` | 工作与学习的日报、周报、月报及批注 | `cordis.patch.yml`、面板设置 |
| `plugin-evolution` | 需求、问题、方案和尝试记录 | `cordis.patch.yml` |
| `plugin-workspace-nav` | 汇总各插件注册的侧栏入口 | `cordis.patch.yml` |

插件通过宿主 `plugin_manager` 的 `install_bundle` 安装，目标为包目录绝对路径。不要直接修改宿主 profile 的包清单。各插件独立打包，不跨插件导入内部实现。

`cordis.patch.yml` 中保留本机使用的安装配置。运行期设置在插件对应的 `.archive`、`.session-sync`、`.report`、`.evolution` 目录，不提交到仓库。数据根目录存放归档副本、报告、自进化记录和恢复备份。

## 功能与文档

- [使用说明](docs/使用说明.md)：日常操作及路径保存方式。
- [归档设计](docs/归档设计.md)：文件筛选、去重、副本和撤销语义。
- [会话同步设计](docs/会话同步设计.md)：角色、Git 仓库及消息协议。
- [报告设计](docs/报告设计.md)：采集、生成、保存和批注边界。
- [报告规则](docs/报告规则.md)：日报项目结构、周月报两章结构、事实与表达规范。
- [报告批注方案](docs/报告批注方案.md)：单篇修改和修改说明的保存方式。
- [会话与报告项目模型方案](docs/会话与报告项目模型方案.md)：Git 会话目录按分类、项目、会话组织；日报按项目汇总本机与已下载会话。
- [前端设计契约](docs/前端设计契约.md)：当前面板布局、样式与交互约定。

报告中的“立即生成”独立读取资料与当前规则，不读取历史批注；“按批注修改报告”仅处理当前报告的待修改批注，并更新同一份正文。手改报告仍受原有生成保护，不批量重写历史稿件。

自进化生成方案、记录尝试及发布记录；代码修改、安装和宿主重启需由执行者明确操作，不代表自动发布。

## 开发验证

以下命令从仓库根目录执行，需要可用的 Node.js：

```bash
node personal-workspace/tools/verify/verify.mjs --workspace personal-workspace
node --test personal-workspace/tools/verify/*.test.mjs
```

浏览器夹具需要外部临时依赖项目中的 React、React DOM 和可通过 `NODE_PATH` 加载的 Playwright：

```bash
node personal-workspace/tools/verify/panel-ui.browser.mjs --deps <依赖项目绝对路径> --output output/playwright/panels
node personal-workspace/tools/verify/report-shots.mjs --deps <依赖项目绝对路径> --output output/playwright/reports
node personal-workspace/tools/verify/workspace-nav.browser.mjs --deps <依赖项目绝对路径>
```

夹具使用虚构接口数据，不能替代真实宿主或真实模型验收。截图是可重新生成的临时产物。

## 发布与恢复工具

以下工具仍服务于当前功能，不自动执行真实业务：

- `tools/release/candidate.mjs`：隔离候选代码、应用前快照及候选清理。
- `tools/release/manifest.mjs`：生成安装版本与回滚信息，自进化模块会调用。
- `tools/recovery/recover.mjs`：列出安装状态、备份和恢复 profile 配置。
- `tools/verify/durability.mjs`：检查数据与备份完整性。
- `tools/verify/smoke.mjs`：调用真实业务接口，使用前确认目标运行环境。

具体参数见脚本开头的用法。运行期数据与恢复备份不作为源码清理对象。

## 维护约定

代码注释使用简体中文。文件操作先校验路径，归档保持来源只读；不提交聊天、附件、凭据或真实会话样例。保留在用的配置兼容逻辑，避免既有设置失效。
