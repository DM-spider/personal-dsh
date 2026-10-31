/**
 * 运行记录的组装与补全工具。
 *
 * 这里只是"怎么把 RunRecord 填完整"的纯函数式描述，运行时实现由各插件的
 * lib/run-record.js 负责；保持契约与实现分离，避免插件互相 import。
 */

import type { RunRecord, RunStatus, RunTrigger } from './index'

export interface RunRecordInit {
  plugin: string
  version: string
  trigger?: RunTrigger
  scope?: string
  evidencePath?: string
}

/** 新一次执行的初始记录：status 一定是 running。 */
export declare function startRun(init: RunRecordInit): RunRecord

/** 结束记录：补 finishedAt、durationMs、status、stats 与错误。 */
export declare function finishRun(
  record: RunRecord,
  patch: {
    status: RunStatus
    stats?: Record<string, number>
    errorCode?: string
    message?: string
  },
): RunRecord
