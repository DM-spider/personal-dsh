/**
 * 个人工作平台 · 跨插件共享契约
 *
 * 约定：这个包只有类型和常量，没有可执行代码，也不被任何插件在运行时 import。
 * 插件之间不共享运行状态，只共享这些描述结构。
 */

/** 统一运行记录：四个插件的每次执行都写这个结构（见 V1 方案 §10）。 */
export interface RunRecord {
  /** 本次执行的唯一标识，格式 `<plugin>-<yyyyMMddHHmmss>-<短随机>`。 */
  runId: string
  plugin: string
  version: string
  /** manual | scheduled | retry | smoke */
  trigger: RunTrigger
  startedAt: string
  finishedAt?: string
  /** running | succeeded | partial | failed | skipped */
  status: RunStatus
  /** 毫秒。 */
  durationMs?: number
  /** 业务范围的键，用于投递去重（例如归档的一次扫描范围）。 */
  scope?: string
  errorCode?: string
  /** 脱敏证据位置：相对数据根目录的路径。 */
  evidencePath?: string
  /** 各插件自定义的计数与摘要，保持扁平可读。 */
  stats?: Record<string, number>
  message?: string
}

export type RunTrigger = 'manual' | 'scheduled' | 'retry' | 'smoke'
export type RunStatus = 'running' | 'succeeded' | 'partial' | 'failed' | 'skipped'

/** 插件健康状态，供总览与降级提示使用；只读。 */
export interface PluginHealth {
  plugin: string
  version: string
  status: 'ok' | 'degraded' | 'failed' | 'disabled'
  lastRunAt?: string
  lastRunStatus?: RunStatus
  /** 面向用户的短句，例如"来源目录不可读"。 */
  detail?: string
}

/** 飞书身份：数据模型区分登录主体与组织身份（见 V1 方案 D2）。 */
export interface FeishuIdentity {
  /** 稳定内部标识，不使用显示名作为主键。 */
  identityId: string
  loginSubjectId?: string
  organizationId?: string
  displayName: string
  /** online | offline | expired | unknown */
  connectionStatus: 'online' | 'offline' | 'expired' | 'unknown'
  /** 未读信号来源：title | dom | api | none */
  unreadSource?: 'title' | 'dom' | 'api' | 'none'
  unreadCount?: number
}

/** 归档的一条文件记录（见 V1 方案 §6.4）。 */
export interface ArchiveFileRecord {
  sourceId: string
  sourcePath: string
  firstSeenAt: string
  size: number
  mtimeMs: number
  sha256: string
  targetPath: string
  project: string
  version: number
  runId: string
  verified: boolean
  errorCode?: string
}
