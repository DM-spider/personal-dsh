# 个人工作平台 · 插件工作区

基于官方 dsh 桌面版的个人办公插件组合。四个业务插件（飞书、归档、报告、自进化）独立成包，可分别安装、停用、升级；不修改宿主本体。

## 目录

```
personal-workspace/
├─ packages/
│  ├─ plugin-feishu-lab/      # 飞书身份工作台（已交付：一键切换）
│  ├─ plugin-archive/         # 文档归档（已交付：核心链路）
│  ├─ plugin-daily-report/    # 报告：日报 / 周报 / 月报
│  ├─ plugin-evolution/       # 自进化（待建）
│  └─ contracts/              # 共享类型与常量（只有 .d.ts，无运行时代码）
├─ docs/
│  ├─ decisions/              # 决策记录，一事一文
│  └─ stage0-*.md             # 阶段 0 实验说明与结论
└─ tools/                     # 开发期脚本（安装、检查、恢复）
```

## 已交付

### 文档归档（plugin-archive）

只读扫描来源目录，把候选文件复制到 `<数据根>/documents/<日期>/<项目>/`，边复制边算 sha256，校验通过才改名落地；同名不同内容用指纹后缀区分版本；同一来源同一内容重复运行不产生副本。

- 配置在 `packages/plugin-archive/cordis.patch.yml`：`dataRoot` 为数据根，`sources[]` 为来源目录（`id` + `path`）。改完重新 install 一次即可生效。
- 数据布局：`archive/index.json`（索引）、`archive/runs/<日期>/<runId>.json`（运行记录）、`logs/archive/<日期>.jsonl`（操作日志）、`documents/`（副本）。
- 界面：左栏「文档归档」面板，可看来源可读性、索引数量、上次运行统计与错误，并有「运行一次」。
- 接口：`GET /archive/status`、`POST /archive/run`（body 可带 `{"trigger":"manual|scheduled|retry|smoke"}`）、`POST /archive/preview`（只读预览，body 可带 `{"sources":[{"id","path"}]}`，不复制不写索引）、`POST /archive/undo`（body `{"targetPath":...}` 或 `{"sourcePath":...}`）。
- 撤销语义：只删我们自己复制、且 SHA256 仍与索引一致的副本；副本被改过就拒绝；撤销后来源未变不会再复制回来，来源一变更会自动重新归档。来源永远不碰。
- 已验收：正常文件、同名不同内容、同内容不同路径、锁定文件（EBUSY 记为失败且不留临时文件，解锁后自动补上）、连续两次运行幂等、临时文件与 `~$` 锁文件被跳过、源文件指纹不变。
- 尚未覆盖：超大文件、磁盘空间不足、目标卷权限不足。

### 飞书身份工作台（plugin-feishu-lab）

一个原生飞书客户端 + 一键切换：扫描账号 → 点圆圈 → 切换并把飞书带到前台。详见 `docs/decisions/0002-feishu-switch-native.md`。

- 接口：`GET /feishu-lab/feishu/state`（运行/锁屏/窗口/当前账号，只读、不弹浮层）、`GET /feishu-lab/feishu/accounts`（扫描，会短暂弹浮层）、`POST /feishu-lab/feishu/switch`。
- 异常状态：飞书未运行、屏幕锁定、扫描失败、切换失败都有独立文案；界面每 10 秒刷新一次状态，窗口重新获得焦点时立即刷新。**窗口缩到托盘时不算异常、不亮红点**，点切换/扫描会自动唤回窗口再执行（状态轮询本身不唤醒，避免窗口自己弹出）。
- 未读提示：**本版未实现，相关代码已移除**。实测结论：飞书原生客户端只给当前账号渲染未读角标，其它账号在界面上不存在，读不到任何信号；窗口缩到托盘或停在非消息页时，连当前账号也读不到。要做只能走开放平台 API，属于后续范围。

### 报告 · 日报 / 周报 / 月报（plugin-daily-report）

一套扫描，三种周期。日报读当天会话，周报/月报读已生成的日报汇总，三种周期均支持手动生成与独立 cron 定时任务。三个来源可配：dsh 会话（`ctx.sessionQuery`）、Codex（`~/.codex/sessions`）、Claude Code（`~/.claude/projects`）。

- 面板：顶栏点「报告」直接进，站内切日/周/月，翻期间、生成；只显示本期的规模与文件路径，正文默认不展开（可预览、可复制）。
- 项目范围：工作、学习分别展示各自的项目文件夹，只有落在对应目录（及子目录）里的会话才算数；当前类型未添加项目时不能生成日报，不会退回统计全部会话。嵌套项目按最具体的目录确定归属，避免同时计入两类报告。
- 两个空间：工作与学习各一套日/周/月，共用会话来源和保存根目录，文件分别落在 `<输出>/work|study/<周期>/<期间>/`；面板直接显示当前类型的项目和报告完整文件路径。报告页以归档页为视觉基准，定时任务前置，项目直接展示，共用的会话来源和保存根目录收进「来源与存储设置」折叠项。历史报告不会因项目类型调整而移动或重写。
- 产出：`<输出>/<daily|weekly|monthly>/<期间>/`，含 `draft.md`（正文）、`edit-N.md`（手改版）、`final.md`（定稿）、`meta.json`（扫描统计与模型信息）。
- 周期口径：日 = 当地 00:00–24:00；周 = 周一到周日；月 = 自然月。窗口按 Asia/Shanghai 算。
- 判定：只有 `turn/end.reason.kind === completed` 才算完成；工具报错带工具名与来源；产物只认 `write`/`edit` 的路径和 `present` 的文件。
- 注入过滤：`<goal_round>`（自动续跑）、运行时上下文快照、时间采样、审批策略变更这类注入消息不算用户请求；没有真实请求的轮次并到上一轮，避免同一段 Objective 重复十几遍。
- 正文：日报把会话压成摘要后交给当前默认模型（`ctx.llm.stream`）写成 `今天做了什么 / 进行中 / 问题与阻塞`；周报、月报只读已生成的日报：周报输出 `本周重点 / 进展与产出 / 下周计划`（产出只留核心一两项，不写风险），月报输出 `本月重点 / 进展与产出 / 下月计划 / 风险与待确认`。模型不可用或输出被截断时自动重试，仍失败退回确定性汇总并记 `meta.model.fallback`。
- 版本保护：手改过 `draft.md` 再生成会另存 `draft-N.md`；定稿写 `final.md`，之后重新生成不覆盖它。
- 定时：工作与学习各自的日报、周报、月报均使用独立的五段式 cron 与开关，按上海时间执行，并按任务分别去重。旧日报配置保留，新增任务默认关闭；默认周报在周一凌晨汇总上一周，月报在月初凌晨汇总上个月。配置存在插件 `.report/config.json`，旧 `schedule` 字段兼容映射到 `schedules.work.daily`。
- 接口：`GET /report/status?period=&key=`、`POST /report/generate|save|finalize|config`。
- 已验收（2026-10-30）：日报 10 轮 / 289 次工具调用 / 11.5s；周报依据 3 天日报汇总 13.4s；月报依据 3 天日报 6.7s；注入文本 0 条、报错工具名 0 处「未知」。

### 自进化（plugin-evolution，第一阶段）

两个可直接编辑的入口 + 结构化状态。**这一版不会自己改代码，也不会自己发布。**

- 输入：`<数据根>/evolution/优化需求.md`、`运行问题.md`。程序只读，绝不改写正文。
- 状态：`evolution/state/items.json`，条目 ID 由"来源 + 标题"派生，正文变化只更新指纹并写回状态。
- 方案：`evolution/plans/<id>.md`，含目标与验收、允许修改范围、执行步骤、验证清单、回滚命令。
- 尝试预算：同一事项自动尝试上限 2 次；第二次失败即转 `blocked`，第三次会被拒绝（`attempts-exhausted`）。
- 接口：`GET /evolution/status`、`POST /evolution/scan|plan|attempt`。
- 已验收：模板自动创建、扫描 2 条、生成方案、失败两次转 blocked、第三次拒绝。
- **尚未实现**：隔离候选与代码修改、构建/测试验证、发布。这些是下一阶段，且必须建立在恢复工具之上。

### 手动恢复工具（tools/recovery）

不依赖任何插件，坏成什么样都能跑：

```powershell
# 看装了哪些、什么版本
node tools/recovery/recover.mjs list --profile "$env:DSH_PROFILE_DIR"
# 备份 profile 的四个配置文件
node tools/recovery/recover.mjs backup --profile "$env:DSH_PROFILE_DIR" --data "<数据根>"
# 回滚（恢复前会先给当前状态再备份一次）
node tools/recovery/recover.mjs restore --profile "$env:DSH_PROFILE_DIR" --data "<数据根>" --from <backupId>
node tools/recovery/recover.mjs prune --data "<数据根>" --keep 5
```

已验收：`list` 能看到 4 个插件与依赖、`backup` 写出四个文件、`restore` 先备份再恢复并提示重启、`prune` 按保留数清理。

### 发布工具（tools/）

```powershell
# 确定性验证：包清单、patch 行 id、语法、locale、图标（34 项）
node tools/verify/verify.mjs --workspace personal-workspace

# 隔离候选：改代码在副本里进行，避免 HMR 中途重载半成品
node tools/release/candidate.mjs create  --workspace <ws> --data <data> --package <包名> --id <条目ID>
node tools/release/candidate.mjs list    --data <data>
node tools/release/candidate.mjs apply   --workspace <ws> --data <data> --candidate <候选名>
node tools/release/candidate.mjs discard --data <data> --candidate <候选名>

# 发布记录：宿主版本、插件版本、数据版本、最近备份、回滚步骤
node tools/release/manifest.mjs --profile "$env:DSH_PROFILE_DIR" --data <data>

# 数据完整性自检：重启/换机前确认索引、状态、副本、备份都在且能解析
node tools/verify/durability.mjs --data <data>

# 端到端冒烟：直接打四个插件的真实接口（7 项）
node tools/verify/smoke.mjs --base "$env:DSH_WEB_URL"
```

已验收：验证 35 项全过；候选 create→apply（apply 前自动快照）→verify→discard 全链路；manifest 记录宿主 0.2.1-rc.3、6 个已装包、数据版本 1、回滚命令；durability 13 项全过（归档 9 条副本存在、自进化 2 条状态、3 份备份）。

### 改 PowerShell 脚本的硬性要求

`.ps1` 必须带 **UTF-8 BOM**。Windows PowerShell 5.1 会把无 BOM 的脚本按 ANSI 读取，中文注释会让整个脚本解析失败——表现是所有桥接动作返回 `bridge-failed`，前端看起来就是"点了没反应"。编辑工具默认写出无 BOM 的 UTF-8，所以每次改完 `.ps1` 都要补回 BOM；`verify.mjs` 现在会检查这一点（第 35 项）。


## 四条硬规矩

1. **一个插件一个包，自包含。** 不共享运行时状态，不互相 import 内部实现；可选协作只走版本化只读导出或事件。
2. **宿主接口集中在适配层。** 每个用到的宿主 API 都要标注 `公开` 或 `私有`；私有接口（例如 `window.dshDesktop.browser`）必须带版本断言，不满足就降级并提示，不允许裸调。
3. **入口只有一个。** 每个插件都提供"执行一次"的确定性入口，定时、手动、Agent 调用同一路径，不写第二套逻辑。
4. **运行记录先于功能。** 从第一个插件起就按统一结构记录：插件、版本、时间、runId、动作、状态、耗时、错误码、脱敏证据位置。

## 开发与安装

- 插件通过 `plugin_manager` 的 `install_bundle` 安装，目标传包目录的绝对路径；**不要**手改 profile 的 `package.json` 或 `cordis.patch.yml`。
- 停用用 `set_plugin(enabled: false)`，卸载用 `remove_bundle`。
- 本机 PATH 里没有 `node` / `pnpm` / `dsh`，统一用运行时自带的：

  ```
  C:\Users\xiaoxin\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe
  C:\Users\xiaoxin\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.mjs
  ```

- 改完代码跑一次包验证：`node tools/verify/verify.mjs --workspace personal-workspace`（清单、patch 行 id、JS 语法、locale、图标、`.ps1` 的 BOM 一次查完）。

## 命名与版本

- 包名：`@local/<用途>`，行 id 与包名末段一致。
- 每个 bundle 的 patch 只 `insert` 自己的行，不覆盖别人的行。
- 版本从 `0.1.0` 起；破坏性改动升次版本并写决策记录。

## 数据与路径

- 用户产物和索引一律写到配置的数据根目录，不写进源码仓库。
- 源码仓库不提交聊天内容、附件、令牌、真实会话样例。
- 所有路径先解析再校验范围；归档类扫描默认不跟随目录联接。

## 已知环境事实

- 宿主运行时 `0.2.1-rc.3`（RC），不是稳定版；私有接口升级即可能失效。
- 桌面主窗口 `webviewTag: true`，但 guest 必须由主进程签发租约才允许挂载。
- 租约分区是进程内内存分区（`dsh-sidebar-browser-<uuid>`，无 `persist:` 前缀）——重启后登录态不保留。适配层必须把这条写进能力说明。
