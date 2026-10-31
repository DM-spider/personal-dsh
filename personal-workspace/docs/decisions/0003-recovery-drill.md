# 0003 恢复演练：坏插件装进来会怎样

日期：2026-10-29
状态：已完成
目的：证明"改坏了能回来"不是纸面承诺。

## 演练对象

一个故意会炸的宿主插件 `@local/drill-broken`：`apply()` 直接 `throw`。

## 第一幕：清单非法

第一次安装时，我写的 `package.json` 带了 UTF-8 BOM，插件管理器解析失败：

```
dsh: installation rejected: Cannot validate installed package @local/drill-broken:
SyntaxError: Unexpected token '﻿'
dsh: restored package.json, pnpm-lock.yaml, and node_modules.
```

结果：**安装被拒绝，并且 profile 自动还原**。这是插件管理器自带的安全属性，不是我们写的。

## 第二幕：运行期抛错

去掉 BOM 重新安装，包被装上，但激活失败：

```
dsh: warning: 1 entry did not activate
drill-broken (@local/drill-broken): Error: drill: intentional failure at apply()
```

此时实测：

| 检查项 | 结果 |
|---|---|
| 飞书 `/feishu-lab/feishu/state` | 200 |
| 归档 `/archive/status` | 200 |
| 日报 `/report/status` | 200 |
| 自进化 `/evolution/status` | 200 |

也就是说：**一个插件在 `apply()` 时抛错，宿主只把它标记为未激活，其它插件毫无影响。**

## 第三幕：清理

用受支持的 `remove_bundle` 移除：

- 四个路由仍然全部 200；
- profile 的 `package.json` 与 `cordis.patch.yml` 都不再包含 `drill-broken`；
- 重新生成 `release/manifest.json`，插件列表回到 5 个已装包（无演练包）。

## 结论与边界

1. 宿主对**插件级故障**的隔离是可靠的（Cordis fiber 级别），这一条可以写进使用说明。
2. 本演练**没有覆盖**"进程被杀 / 断电 / 插件把宿主主进程搞崩"的情况——那是另一类故障，只能靠 `recover.mjs` + 重启。
3. 演练也暴露了一个真实风险：**写文件时的编码**（BOM、GBK）会以很难定位的方式破坏配置。后续任何自动生成配置的代码，都必须显式指定 UTF-8 无 BOM。

## 复现方法

```powershell
# 1. 建一个 apply() 直接 throw 的包
# 2. 安装
plugin_manager install_bundle <包目录>
# 3. 检查其它插件路由是否仍为 200
# 4. 移除
plugin_manager remove_bundle @local/drill-broken
```
