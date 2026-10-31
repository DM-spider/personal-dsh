# 阶段 0 · 飞书载体实验

目的：在写任何业务代码之前，确定"点击账号 → 左侧弹出手机尺寸原生飞书页面"这件事在当前宿主上到底能不能做、以什么形态做。

## 已核实的技术约束（来自宿主实现，不是推测）

| 约束 | 内容 | 后果 |
|---|---|---|
| webview 需要租约 | 主进程在 `will-attach-webview` 校验 `src === about:blank#<lease>`、owner、`partition`，任一不符即拒绝挂载 | 裸 `<webview src="https://feishu.cn">` 一定失败，必须先 `acquire` |
| 租约来自私有桥 | `window.dshDesktop.browser.acquire(workspaceString)` → `{ lease, partition }`，`protocolVersion: 1` | 能用，但不在公开 SDK 内；升级可能失效 |
| 分区按 workspace 字符串 | 同一字符串复用同一分区，不同字符串各自独立 | 四个身份 = 四个字符串 = 四份 cookie，理论上可并发 |
| 分区是内存态 | `dsh-sidebar-browser-<uuid>`，无 `persist:` 前缀 | **重启后必须重新登录**；这是当前最大的产品缺陷 |
| 导航白名单 | 仅 http/https，且排除 DSH 自身地址 | 飞书可载入 |
| 仅主框架可导航 | `will-frame-navigate` 只拦主框架 | 页面内部跳转不受影响 |
| 权限全拒 | 权限请求/检查/设备权限一律 false | 摄像头、通知等飞书能力可能受限，需实测 |

## 操作步骤

1. 左侧栏底部会出现"飞书工作台"图标，点开。
2. 观察"载体自检"卡片：页面环境、`dshDesktop`、`webview 标签`、上报通道。
3. 点顶部任一圆形账号（设计 / 项目 / 合作 / 工作）。
4. 观察左侧手机面板：是否在 5 秒内出现真实页面；飞书登录页是否正常显示；窄屏下是否是可用的移动布局。
5. 用另一个账号再开一次，确认两个身份可以分别登录、互不串号。
6. 关闭 dsh 后重新打开，再点同一账号，观察是否仍需重新登录。
7. 点"右栏打开飞书"作为对照：受支持的 Browser tab 是否能正常打开飞书。

## 观察项与判据

| 编号 | 观察项 | 通过判据 |
|---|---|---|
| O1 | 租约申请 | 日志出现"探针租约成功"，含 partition |
| O2 | webview 挂载 | 5 秒内出现 `webview-attached` |
| O3 | 飞书页面载入 | 出现 `page-loaded`，URL 为 feishu.cn 且非 about:blank |
| O4 | 手机布局 | 390px 宽下飞书为可用布局，不是被裁切的桌面版 |
| O5 | 多身份隔离 | A 登录后开 B，B 显示未登录；回到 A 仍是 A |
| O6 | 重启保持 | 重启后同一身份无需重新扫码 |
| O7 | 后台消息 | 面板关闭后另一身份仍能收消息（后续 R2 再验） |

## 数据落点

客户端把每步上报到 `/feishu-lab/report`，宿主半部追加写入：

```
%DSH_HOME%\feishu-lab\diagnostics.jsonl
```

一行一条：`{ seq, at, event, data }`。上报失败不影响界面，日志卡片里仍能看到。

## 结论模板

实测后回填 `docs/decisions/0001-feishu-carrier.md`：

- 选哪条路线（私有租约自建浮层 / 受支持右栏 tab / 外挂辅助程序）
- O1–O6 的实际结果
- 已知缺陷（尤其是重启掉登录）是否可接受
- 对方案 §5.2 的修订
