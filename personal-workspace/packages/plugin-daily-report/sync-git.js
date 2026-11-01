/** Git transport protocol v1. No shell, force push, autostash or repository creation. */
import { execFile } from 'node:child_process'
import { mkdir, lstat, realpath, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

function git(root, args) {
  return new Promise((accept, reject) => {
    execFile('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-C', root, ...args], {
      windowsHide: true, timeout: 90_000, maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never', GIT_EDITOR: 'true' },
    }, (error, stdout, stderr) => {
      if (error) return reject(new Error((stderr || error.message).trim().replace(/(https?:\/\/)[^/@\s]+@/g, '$1***@').slice(0, 1200)))
      accept(args.includes('-z') ? stdout : stdout.trim())
    })
  })
}

async function inspectRepo(root) {
  const top = await git(root, ['rev-parse', '--show-toplevel'])
  if ((await realpath(top)).toLowerCase() !== (await realpath(root)).toLowerCase()) throw new Error('请选择会话仓库根目录，不能使用其他仓库的子目录')
  const gitDir = resolve(root, await git(root, ['rev-parse', '--git-common-dir']))
  const branch = await git(root, ['symbolic-ref', '--short', 'HEAD'])
  const upstream = await git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])
  const remote = await git(root, ['config', '--get', `branch.${branch}.remote`])
  const remoteRef = await git(root, ['config', '--get', `branch.${branch}.merge`])
  if (!remote || remote === '.') throw new Error('请配置远端跟踪分支')
  // Never return embedded HTTP credentials to the UI.
  const raw = await git(root, ['remote', 'get-url', remote])
  const remoteUrl = raw.replace(/(https?:\/\/)[^/@\s]+@/g, '$1***@').replace(/[?#].*$/, '')
  return { gitDir, branch, upstream, remote, remoteRef, remoteUrl }
}

async function withRepoLock(root, operation) {
  const info = await inspectRepo(root)
  const lock = join(info.gitDir, 'session-sync.lock')
  try { await mkdir(lock) } catch (error) {
    if (error.code === 'EEXIST') throw new Error('会话仓库正在同步；若上次进程意外退出，请确认没有同步任务后移除 .git/session-sync.lock')
    throw error
  }
  try {
    await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }))
    return await operation(info)
  } finally { await rm(lock, { recursive: true, force: true }) }
}

async function assertClean(root, info) {
  if (await git(root, ['status', '--porcelain'])) throw new Error('会话仓库存在未提交文件，请先处理后重试；不会自动暂存或覆盖')
  for (const name of ['MERGE_HEAD', 'rebase-merge', 'rebase-apply']) {
    const file = join(info.gitDir, name)
    const exists = await lstat(file).then(() => true, () => false)
    if (exists) throw new Error('仓库有未完成的合并或变基，请先处理')
  }
}

async function receive(root, info) {
  await git(root, ['fetch', '--no-tags', info.remote])
  const ahead = Number(await git(root, ['rev-list', '--count', `${info.upstream}..HEAD`]))
  if (ahead) throw new Error('收集端存在未推送提交，请先处理或切换上传端完成上传')
  await git(root, ['merge', '--ff-only', info.upstream])
}

export async function refreshArchive(root) {
  return withRepoLock(root, async info => { await assertClean(root, info); await receive(root, info); return { ok: true } })
}
