import assert from 'node:assert/strict'
import test from 'node:test'
import { containsPath, matchProject, migrateProjects, normalizeProjects } from '../../packages/plugin-daily-report/project-scope.js'

const projects = normalizeProjects([
  { name: '漏损智能体', scope: 'work', paths: ['D:\\Projects\\Work', '/Users/me/Developer/water-loss-agent'] },
  { name: '学习笔记', scope: 'study', paths: ['D:\\Projects\\Study'] },
])
const [work, study] = projects

test('Windows and Mac paths map to the same manually named project', () => {
  for (const cwd of ['d:/projects/WORK/src', '/Users/me/Developer/water-loss-agent', '/Users/me/Developer/water-loss-agent/subproject/src']) {
    assert.equal(matchProject({ cwd }, projects, 'work').project, work)
  }
  assert.equal(matchProject(study.paths[0] + '\\lesson', projects, 'study').project, study)
  assert.equal(matchProject(study.paths[0], projects, 'work').matched, false)
  assert.equal(matchProject(work.paths[0], projects, 'study').matched, false)
  assert.equal(matchProject('D:\\Other', projects, 'work').matched, false)
})

test('empty project settings never fall back to all sessions', () => {
  assert.equal(matchProject(work.paths[0], [], 'work').matched, false)
  assert.deepEqual(normalizeProjects([]), [])
  for (const cwd of [null, undefined, '', ' ']) assert.equal(matchProject(cwd, projects, 'work').matched, false)
})

test('matching respects directory boundaries and normalizes separators and traversal', () => {
  assert.equal(containsPath('D:\\Projects\\Work\\', 'd:/projects/work/src'), true)
  assert.equal(containsPath(work.paths[0], work.paths[0] + '-other'), false)
  assert.equal(containsPath(work.paths[1], work.paths[1] + '/../other'), false)
  assert.equal(containsPath('relative', '/relative'), false)
  assert.equal(containsPath('/', '/agent/src'), true)
  assert.equal(containsPath('D:\\', 'd:/agent/src'), true)
  assert.equal(containsPath('D:\\', 'e:/agent/src'), false)
  assert.equal(containsPath('\\\\server\\share', '//SERVER/share/agent'), true)
})

test('nested projects use the longest matching path before filtering scope', () => {
  const nested = normalizeProjects([{ name: '学习子项目', scope: 'study', paths: [work.paths[0] + '/Lessons'] }])[0]
  for (const list of [[work, nested], [nested, work]]) {
    assert.equal(matchProject(nested.paths[0] + '/chapter-1', list, 'study').project, nested)
    assert.equal(matchProject(nested.paths[0] + '/chapter-1', list, 'work').matched, false)
    assert.equal(matchProject(work.paths[0] + '/src', list, 'work').project, work)
  }
})

test('archive metadata names do not decide project membership', () => {
  assert.equal(matchProject({ category: work.name, project: work.name, cwd: '/unrelated' }, projects, 'work').matched, false)
  assert.equal(matchProject({ category: 'unknown', archived: true, cwd: work.paths[1] }, projects, 'work').project, work)
  assert.equal(matchProject({ projectPath: work.paths[0] }, projects, 'work').project, work)
})

test('manually selected archive directories provide a path fallback', () => {
  const archived = normalizeProjects([{ name: '同步项目', scope: 'work', paths: ['/archive/work'] }])[0]
  const session = { cwd: '/remote/unknown', archivePaths: ['/archive/work/device/dsh/session'] }
  assert.equal(matchProject(session, [...projects, archived], 'work').project, archived)
  assert.equal(matchProject({ ...session, cwd: study.paths[0] }, [...projects, archived], 'work').matched, false)
  assert.equal(matchProject({ ...session, projectPath: work.paths[0] }, [...projects, archived], 'work').project, work)
})

test('projects require a name, a supported scope and at least one absolute path', () => {
  for (const paths of [[], ['relative'], ['C:relative'], [null], 'not-a-list']) {
    assert.throws(() => normalizeProjects([{ name: '项目', paths }]), /路径/)
  }
  assert.throws(() => normalizeProjects([{ name: ' ', paths: ['/work'] }]), /名称/)
  assert.throws(() => normalizeProjects([{ name: '项目', scope: 'other', paths: ['/work'] }]), /类型/)
  assert.throws(() => normalizeProjects({}), /列表/)
})

test('duplicate paths in one project are deduplicated and ambiguous projects are rejected', () => {
  const normalized = normalizeProjects([{ name: ' 项目 ', paths: ['D:\\Work', 'd:/work/', '/Users/me/work'] }])
  assert.equal(normalized[0].name, '项目')
  assert.deepEqual(normalized[0].paths, ['D:/Work', '/Users/me/work'])
  assert.throws(() => normalizeProjects([{ name: '甲', paths: ['/work'] }, { name: '乙', scope: 'study', paths: ['/WORK/'] }]), /同一路径/)
  assert.throws(() => normalizeProjects([{ name: 'Agent', paths: ['/work'] }, { name: 'agent', paths: ['/other'] }]), /名称重复/)
  const scopes = normalizeProjects([{ name: '项目', paths: ['/work'] }, { name: '项目', scope: 'study', paths: ['/study'] }])
  assert.notEqual(scopes[0].id, scopes[1].id)
})

test('legacy migration merges names, keeps all distinct valid paths and preserves scopes', () => {
  const result = migrateProjects({ projects: [
    { name: '项目', path: 'D:\\Work', scope: 'work' },
    { name: '项目', path: '/Users/me/work', scope: 'work' },
    { name: '项目', path: 'd:/work/', scope: 'work' },
    { path: 'D:\\Study', scope: 'study' },
  ] })
  assert.deepEqual(result[0].paths, ['D:/Work', '/Users/me/work'])
  assert.equal(result[1].name, 'Study')
  assert.equal(result[1].scope, 'study')
  assert.deepEqual(normalizeProjects(result), result)
  const repeated = migrateProjects({ categories: Array.from({ length: 100 }, () => ({ name: '项目', paths: ['/work', '/other'] })) })
  assert.deepEqual(repeated[0].paths, ['/work', '/other'])
})

test('category migration keeps manual paths without depending on aliases', () => {
  const result = migrateProjects({ categories: [
    { name: '工作', scope: 'work', paths: ['/work', '/work/', 'relative'], match: ['shenshui'] },
    { name: '另一个项目', scope: 'study', paths: ['/work', '/study'] },
    { name: '只有别名', paths: [], match: ['alias'] },
  ], projectAliases: [{ match: 'agent', name: '旧别名' }] })
  assert.equal(result.length, 2)
  assert.deepEqual(result[0].paths, ['/work'])
  assert.deepEqual(result[1].paths, ['/study'])
  assert.deepEqual(migrateProjects({ categories: [], projects: [{ name: '旧项目', path: '/old' }] }), [])
})
