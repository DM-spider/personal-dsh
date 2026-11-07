# 个人工作平台 · 插件工作区

基于官方 dsh 桌面版的个人办公插件组合。四个在用插件（归档、报告、自进化、顶栏导航）独立成包，可分别安装、停用、升级；不修改宿主本体。飞书工作台源码保留在 `plugin-feishu-lab/`，当前未安装，需要时可单独装回；导航入口不受影响。

## 目录

```
personal-workspace/
├─ packages/
│  ├─ plugin-feishu-lab/      # 飞书身份工作台（可选，当前未安装）
│  ├─ plugin-workspace-nav/   # 顶栏导航：各插件注册自己的入口
│  ├─ plugin-archive/         # 文档归档（已交付：核心链路）
│  ├─ plugin-daily-report/    # 报告：日报 / 周报 / 月报
│  └─ plugin-evolution/       # 自进化实验
├─ docs/
│  ├─ decisions/              # 决策记录，一事一文
│  └─ stage0-*.md             # 阶段 0 实验说明与结论
└─ tools/                     # 开发期脚本（安装、检查、恢复）
```

## 设计契约与面板技能

- 设计契约：[前端设计契约](docs/前端设计契约.md)。定义 token、布局、九种状态、交互和交付闸门；当前是 v0.1 草案，确认后冻结。
- 面板技能：用户级 `~/.agents/skills/panel-design`，跨项目可用；技能先找项目契约，没有就按模板生成。新增或修改面板前加载，先出半页 brief 让用户确认，再实现，最后用三档宽度的截图和视觉模型自检，P1 清零才交付。
- 硬规则：一个区域一个主操作；操作属于容器；新增项追加到末尾；关闭浮层焦点回到触发点；只用 token，不写魔法数字。

## 已交付

### 会话（独立插件 session-sync）

顶栏「会话」是独立入口。收集端只拉取，上传端按项目/设备/Agent 导出最近 N 天消息（默认 7 天，面板可配置）并自动提交、推送到独立私有 Git 仓库。支持 cron 定时、手动运行、断网暂存和来源异常提示。角色、路径和来源集中在「同步设置」，来源沿用路径列表，通过点击添加、移除保存配置。

`@local/plugin-archive` 的 bundle patch 现在插入两条独立插件行：`archive`（文档归档）和 `session-sync`（会话同步，模块 `@local/plugin-archive/session-sync`）。两者各自启停、各自配置、各自面板；共用同一个 npm 包只是分发方式，生命周期互不影响。完整配置、数据协议和限制见 [会话同步设计](docs/会话同步设计.md)。

### 文档归档（plugin-archive）

只读扫描来源目录，把候选文件复制到 `<数据根>/documents/<日期>/<项目>/`，边复制边算 sha256，校验通过才改名落地；同名不同内容用指纹后缀区分版本；同一来源同一内容重复运行不产生副本。

- 配置在 `packages/plugin-archive/cordis.patch.yml`：`dataRoot` 为数据根，`sources[]` 为来源目录（`id` + `path`）。改完重新 install 一次即可生效。
- 数据布局：`archive/index.json`（索引）、`archive/runs/<日期>/<runId>.json`（运行记录）、`logs/archive/<日期>.jsonl`（操作日志）、`documents/`（副本）。
- 界面：左栏「文档归档」面板，可看来源可读性、索引数量、上次运行统计与错误，并有「运行一次」。
- 接口：`GET /archive/status`、`POST /archive/run`（body 可带 `{"trigger":"manual|scheduled|retry|smoke"}`）、`POST /archive/preview`（只读预览，body 可带 `{"sources":[{"id","path"}]}`，不复制不写索引）、`POST /archive/undo`（body `{"targetPath":...}` 或 `{"sourcePath":...}`）。
- 撤销语义：只删我们自己复制、且 SHA256 仍与索引一致的副本；副本被改过就拒绝；撤销后来源未变不会再复制回来，来源一变更会自动重新归档。来源永远不碰。
- 已验收：正常文件、同名不同内容、同内容不同路径、锁定文件（EBUSY 记为失败且不留临时文件，解锁后自动补上）、连续两次运行幂等、临时文件与 `~$` 锁文件被跳过、源文件指纹不变。
- 尚未覆盖：超大文件、磁盘空间不足、目标卷权限不足。

### 飞书身份工作台（plugin-feishu-lab，可选）

**当前状态：已从 profile 卸载**。源码、桥脚本和安装补丁都保留着，需要时按「插件安装」那一节重新 `install_bundle` 即可；卸载后顶栏只保留工作台导航，不再有飞书账号条。以下是保留的实现说明。

一个原生飞书客户端 + 一键切换：扫描账号 → 点圆圈 → 切换并把飞书带到前台。详见 `docs/decisions/0002-feishu-switch-native.md`。

- 接口：`GET /feishu-lab/feishu/state`（运行/锁屏/窗口/当前账号，只读、不弹浮层）、`GET /feishu-lab/feishu/accounts`（扫描，会短暂弹浮层）、`POST /feishu-lab/feishu/switch`。
- 顶栏只放飞书自己的账号条：`飞书` 标签 + 账号圆点 + 状态；点「飞书」打开工作台，停用这个插件只影响它自己的条和工作台入口。
- 异常状态：飞书未运行、屏幕锁定、扫描失败、切换失败都有独立文案；界面每 10 秒刷新一次状态，窗口重新获得焦点时立即刷新。**窗口缩到托盘时不算异常、不亮红点**，点切换/扫描会自动唤回窗口再执行（状态轮询本身不唤醒，避免窗口自己弹出）。
- 未读提示：**本版未实现，相关代码已移除**。实测结论：飞书原生客户端只给当前账号渲染未读角标，其它账号在界面上不存在，读不到任何信号；窗口缩到托盘或停在非消息页时，连当前账号也读不到。要做只能走开放平台 API，属于后续范围。

### 顶栏导航（plugin-workspace-nav）

只做顶栏导航，不引用飞书，也不写死任何面板：

- 在 `shell.overlay` 注册导航条，并声明 `workspace.nav.entry` 子槽位；各面板插件自己注册入口（归档 30 / 报告 40 / 会话 50 / 自进化 60）。
- 导航条固定 `left: 200`；不扫描宿主菜单文本，也不用双击。
- 窗口宽度 ≤ 840 时导航收成「导航 ▾」菜单（↑ / ↓ / Esc 可用）。
- 停飞书只少「工作台」，停报告只少「报告」，导航条不会出现死按钮。

### 报告 · 日报 / 周报 / 月报（plugin-daily-report）

一套扫描，三种周期。日报读当天会话，周报/月报读已生成的日报汇总，三种周期均支持手动生成与独立 cron 定时任务。三个来源可配：dsh 会话（`ctx.sessionQuery`）、Codex（`~/.codex/sessions`）、Claude Code（`~/.claude/projects`）。

- 面板：顶栏点「报告」直接进，站内切日/周/月，翻期间、生成；只显示本期的规模与文件路径，正文默认展开（可收起、可复制）。
- 项目范围：工作、学习分别展示各自的项目文件夹，只有落在对应目录（及子目录）里的会话才算数；当前类型未添加项目时不能生成日报，不会退回统计全部会话。嵌套项目按最具体的目录确定归属，避免同时计入两类报告。
- 两个空间：工作与学习各一套日/周/月，共用会话来源和保存根目录，文件分别落在 `<输出>/work|study/<周期>/<期间>/`；面板直接显示当前类型的项目和报告完整文件路径。报告页以归档页为视觉基准，正文在前，项目、定时任务、来源与存储依次在后；宽屏批注栏吸附在正文旁，窄屏上下堆叠；共用的会话来源和保存根目录收进「来源与存储设置」折叠项。历史报告不会因项目类型调整而移动或重写。
- 产出：`<输出>/<daily|weekly|monthly>/<期间>/`，含 `draft.md`（正文）、`edit-N.md`（手改版）、`final.md`（定稿）、`meta.json`（扫描统计与模型信息）。
- 周期口径：日 = 当地 00:00–24:00；周 = 周一到周日；月 = 自然月。窗口按 Asia/Shanghai 算。
- 判定：只有 `turn/end.reason.kind === completed` 才算完成；工具报错带工具名与来源；产物只认 `write`/`edit` 的路径和 `present` 的文件。
- 注入过滤：`<goal_round>`（自动续跑）、运行时上下文快照、时间采样、审批策略变更这类注入消息不算用户请求；没有真实请求的轮次并到上一轮，避免同一段 Objective 重复十几遍。
- 正文：日报把会话压成摘要后交给当前默认模型（`ctx.llm.stream`）。工作日报输出 `今天做了什么 / 未完成事项 / 问题与建议`；工作周报、月报按项目组织，输出 `本周或本月重点 / 项目进展 / 下周或下月计划 / 待确认与疑问 / 问题与建议`。学习日报输出 `今天学了什么 / 理解与产出 / 还没弄懂 / 建议`；学习周报、月报输出 `本周或本月学习重点 / 掌握情况 / 待巩固 / 下周或下月计划 / 建议`。周报、月报只读已生成的日报。报告调用固定低推理档（`low`），避免思考占满输出预算把正文截断；档位不被支持时自动退回默认档。模型不可用或输出被截断时自动重试，仍失败退回确定性汇总并记 `meta.model.fallback`。
- 汇报口径：周报、月报面向领导汇报，按业务项目归并，项目名只从日报正文里取（客户、系统、产品或交付物），核心项目排前面。内部代号先写中文含义再补代号，进度不用 `3/6` 计数，产出只写本期新增部分。没做的检查、没验证的效果、待取的编号统一放进「待确认与疑问」，那是留给用户自己的疑问区；记录里没出现的动作不算用户漏做。
- 批注：预览里选中文字就能加批注，不选文字可以写整篇。批注存在期间目录的 `annotations.json`，正文和 `final.md` 永远干净；用内容哈希和原句关联，改名不影响，重新生成后区分「当前稿 / 上一版 / 原句已不在」。重新生成周报/月报时，这一期的批注会作为修改意见带入；批注不写进正文，也不自动改提示词规则。
- 协作复盘：工作、学习的日/周/月报告共用五个维度：目标与边界、上下文提供、任务组织、过程纠偏、结果验收。最后的“问题与建议”或“建议”只选有依据的 1–3 条，每条用“维度：具体问题”作标题，依次写记录依据、问题与影响、下次动作、如何验证；证据不足时明确无法判断，不要求填满维度或推荐工具。正常探索、工具故障和 Agent 未遵守指令不直接归咎于用户；知识卡点保留在学习内容章节。日报只谈当天事件，周月报保留来源日期，跨天实际记录才支持习惯或趋势判断，旧建议不代表已经执行或改善。摘要缺失不代表行为未发生，模型不可用时的确定性汇总不生成协作评价。规范用于新生成的报告，历史报告需手动重新生成才会更新。
- 表达：六类报告共用 `REPORT_WRITING_RULES`，先写结果和状态，再补必要依据。使用完整短句、具体对象和常用词，先解释功能或知识，再按需写文件名；保留“尚未验证”等限制。字数是目标，不为压缩省略必要事实。规则参考 Daimonia 的 [STC 通用规则](https://github.com/daimonia-ai/STC-Simplified-Technical-Chinese/blob/main/rules/for-all.md)、[文档规则](https://github.com/daimonia-ai/STC-Simplified-Technical-Chinese/blob/main/rules/for-document.md)与[改写规则](https://github.com/daimonia-ai/STC-Simplified-Technical-Chinese/blob/main/rules/rewrite.md)，按报告场景改编（读取日期：2026-11-02；原规则许可：[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)）。保留报告原有章节和复盘字段，不采用聊天回执格式；规则随插件提供，生成报告时不联网读取 STC，也不安装额外依赖。
- 版本保护：手改过 `draft.md` 再生成会另存 `draft-N.md`；定稿写 `final.md`，之后重新生成不覆盖它。
- 定时：工作与学习各自的日报、周报、月报均使用独立的五段式 cron 与开关，按上海时间执行，并按任务分别去重。旧日报配置保留，新增任务默认关闭；默认周报在周一凌晨汇总上一周，月报在月初凌晨汇总上个月。配置存在插件 `.report/config.json`，旧 `schedule` 字段兼容映射到 `schedules.work.daily`。
- 接口：`GET /report/status?period=&key=`、`POST /report/generate|save|finalize|config`、`GET|POST /report/annotations`、`POST /report/annotations/edit|remove`。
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
# 确定性验证：包清单、patch 行 id、语法、locale、图标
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

`.ps1` 必须带 **UTF-8 BOM**。Windows PowerShell 5.1 会把无 BOM 的脚本按 ANSI 读取，中文注释会让整个脚本解析失败——表现是所有桥接动作返回 `bridge-failed`，前端看起来就是"点了没反应"。编辑工具默认写出无 BOM 的 UTF-8，所以每次改完 `.ps1` 都要补回 BOM；`verify.mjs` 会检查这一点。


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

### 界面回归验证

三个页面遵循简约原则：保留路径、必要操作和执行结果；避免重复说明、装饰标签和无意义的空状态，不提供悬停说明提示。会话只去掉全局保存、取消按钮。路径沿用添加/移除的操作方式，点击后才保存配置；填写、失焦或执行同步都不会提交尚未添加的路径。角色和定时任务保留各自原有的提交方式，失败时保留输入并反馈错误。仓库与来源路径使用相同输入框和柔和的焦点样式。会话设置直接显示，不折叠，各条目录保持完整路径，不提取共同根目录。

视觉以原有归档、日报页面为基准：浅灰背景、白色圆角卡片，沿用原有字号、间距、路径框与按钮。会话页面采用同一套样式；同步设置只保留角色、仓库和完整来源路径，常驻显示，不单列项目根目录或设备标识输入项，设备由程序自动识别。

路径组件的设计范围只包括路径展示/输入行及其右侧的添加、移除操作区，沿用原有尺寸、悬停和焦点反馈。「添加」与「移除」均放在框外右边，同为 56×30px，使用固定 56px 操作列，与路径框间隔 8px；移除未显示时也保留占位，确保上下对齐。调整这些局部样式不连带修改面板布局、路径内容或保存规则；路径仍在明确点击添加/移除时保存。

归档、报告与会话统一使用相同的界面基础组件，仍各自打包，不依赖其他插件的运行时状态。`tools/verify/panel-ui.browser.mjs` 使用真实 React 和无头 Chrome，接口全部由虚构数据替代，覆盖来源添加与移除、路径显式保存、输入保留、定时隔离、角色切换、报告默认收起、批注框进入视口、批注栏不越过面板底部、导航入口注册、首次配置及窄窗口布局；`tools/verify/report-shots.mjs` 用同一套虚构数据输出 1440 / 1024 / 420 三档截图，供视觉自检；`tools/verify/workspace-nav.browser.mjs` 渲染真实顶栏组件，验证飞书卸载后其它入口仍在、页面出现「编辑」按钮时浮层不移动。

在临时依赖项目里准备 `react@18.3.1`、`react-dom@18.3.1`，让 `NODE_PATH` 包含可用的 Playwright，然后从仓库根目录执行：

```powershell
node personal-workspace/tools/verify/panel-ui.browser.mjs --deps <临时依赖项目绝对路径>
node personal-workspace/tools/verify/report-shots.mjs --deps <临时依赖项目绝对路径>
node personal-workspace/tools/verify/workspace-nav.browser.mjs --deps <临时依赖项目绝对路径>
```

截图默认写到被 Git 忽略的 `.fixtures/panel-ui-screenshots/` 与 `.fixtures/report-shots/`。测试不安装插件，也不读取真实会话。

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
