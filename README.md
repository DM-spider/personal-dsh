# personal-dsh

基于 DeepSeek Harness 桌面版的个人工作平台插件组合。

项目以归档与报告为主要功能，同时包含飞书身份切换和自进化实验模块。

## 目录

- [`personal-workspace/`](personal-workspace/)：插件源码、设计文档与开发工具
- [`个人工作平台-V1开发方案.md`](personal-workspace/docs/个人工作平台-V1开发方案.md)：初始开发方案
- [`个人工作平台-V1-可行性评估.md`](personal-workspace/docs/个人工作平台-V1-可行性评估.md)：可行性评估

## 功能

- **文档归档**：扫描来源文件夹、复制归档、去重、项目分类及同步副本
- **工作与学习报告**：按项目目录读取 dsh、Codex 和 Claude 会话，生成日报、周报与月报
- **跨电脑会话同步**：上传端推送最近 30 天的会话，收集端从独立 Git 仓库拉取
- **cron 定时任务**：工作与学习各周期独立配置，支持旧日报配置迁移
- **飞书身份工作台**：本机飞书账号扫描与切换
- **自进化实验**：记录优化需求、问题、方案和尝试状态

## 开发与验证

安装和配置说明见 [`personal-workspace/README.md`](personal-workspace/README.md)。使用可运行的 Node.js 执行：

```powershell
node personal-workspace/tools/verify/verify.mjs --workspace personal-workspace
node --test personal-workspace/tools/verify/report-scope.test.mjs personal-workspace/tools/verify/report-schedule.test.mjs personal-workspace/tools/verify/report-schedule-api.test.mjs personal-workspace/tools/verify/session-sync.test.mjs
```

运行期数据、个人插件配置、会话记录、依赖和临时预览文件不纳入版本控制。
