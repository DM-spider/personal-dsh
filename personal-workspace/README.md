# 个人工作平台 · 插件工作区

基于 dsh 桌面版，提供会话、报告和改进三个板块。侧栏脚部的 PDSH 入口统一收纳各面板入口；宽侧栏在入口上方浮出同宽菜单，窄侧栏在图标右侧浮出菜单，可分别启停。

## 源码与配置

| 包 | 用途 | 配置入口 |
|---|---|---|
| `plugin-session-sync` | 跨电脑的 Agent 会话采集、导出与上传 | `cordis.patch.yml`、面板设置 |
| `plugin-daily-report` | 工作与学习的日报、周报、月报，按项目生成的多份周报及批注 | `cordis.patch.yml`、面板设置 |
| `plugin-evolution` | AI 使用复盘与项目问题卡片 | 面板设置、`cordis.patch.yml` |
| `plugin-workspace-nav` | 侧栏脚部的 PDSH 入口菜单 | `cordis.patch.yml` |

插件通过宿主 `plugin_manager` 的 `install_bundle` 安装，目标为包目录绝对路径。不要直接修改宿主 profile 的包清单。各插件独立打包，不跨插件导入内部实现。

`cordis.patch.yml` 中保留本机使用的安装配置。运行期设置在插件对应的 `.session-sync`、`.report`、`.evolution` 目录，不提交到仓库。本机数据根为仓库下的 `.data`，存放报告、改进记录和恢复备份。

## 功能与文档

- [使用说明](docs/使用说明.md)：日常操作及路径保存方式。
- [会话同步设计](docs/会话同步设计.md)：角色、Git 仓库及消息协议。
- [报告设计](docs/报告设计.md)：采集、生成、保存和批注边界。
- [报告规则](docs/报告规则.md)：日报项目结构、工作周报个人模板、项目周报单章结构、周月报两章结构、事实与表达规范。
- [报告批注方案](docs/报告批注方案.md)：单篇修改和修改说明的保存方式。
- [会话与报告项目模型方案](docs/会话与报告项目模型方案.md)：Git 会话目录按项目（或项目分组）→ 会话组织；日报按项目汇总本机与已下载会话。
- [前端设计契约](docs/前端设计契约.md)：当前面板布局、样式与交互约定。

项目周报从本周工作日报中提取指定项目的内容，只写该项目的一章；项目由面板手填的文件夹锚定，文件夹名对应日报中的项目标题，另可填正式项目名称用于周报标题。每个项目一份，可一次生成本周全部项目。

报告中的“立即生成”独立读取资料与当前规则，不读取历史批注；“按批注修改报告”仅处理当前报告的待修改批注，并更新同一份正文。手改报告仍受原有生成保护，不批量重写历史稿件。

改进分为项目问题与 AI 使用复盘。项目问题用独立卡片保存标题、描述，并支持粘贴最多 6 张截图；卡片存放在 `<数据根>/evolution/issues/<id>/`，可编辑、移除并导出集中处理清单。AI 复盘复用报告插件的会话来源与模型，按 cron 定时生成，每次运行保留一张独立复盘卡片；保存位置可在面板查看和修改，状态刷新不扫描会话。两部分都不自动修改代码或发布。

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
- `tools/release/manifest.mjs`：生成安装版本与回滚信息，供人工发布或恢复流程使用。
- `tools/recovery/recover.mjs`：列出安装状态、备份和恢复 profile 配置。
- `tools/verify/durability.mjs`：检查数据与备份完整性。
- `tools/verify/smoke.mjs`：调用真实业务接口，使用前确认目标运行环境。

具体参数见脚本开头的用法。运行期数据与恢复备份不作为源码清理对象。

## 维护约定

代码注释使用简体中文。文件操作先校验路径，会话采集保持来源只读；不提交聊天、附件、凭据或真实会话样例。保留在用的配置兼容逻辑，避免既有设置失效。
