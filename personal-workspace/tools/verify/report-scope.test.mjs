import assert from 'node:assert/strict'
import test from 'node:test'
import { matchProject } from '../../packages/plugin-daily-report/project-scope.js'

const work = { name: '工作项目', path: 'D:\\Projects\\Work', scope: 'work' }
const study = { name: '学习项目', path: 'D:\\Projects\\Study', scope: 'study' }

test('work and study accept only sessions in their own projects', () => {
  const projects = [work, study]
  assert.equal(matchProject(work.path, projects, 'work').project, work)
  assert.equal(matchProject(study.path + '\\lesson', projects, 'study').project, study)
  assert.equal(matchProject(study.path, projects, 'work').matched, false)
  assert.equal(matchProject(work.path, projects, 'study').matched, false)
  assert.equal(matchProject('D:\\Other', projects, 'work').matched, false)
})

test('an empty category never falls back to all sessions', () => {
  assert.equal(matchProject(work.path, [], 'work').matched, false)
  assert.equal(matchProject(work.path, [work], 'study').matched, false)
  for (const cwd of [null, undefined, '', ' ']) {
    assert.equal(matchProject(cwd, [work, study], 'work').matched, false)
  }
})

test('matching respects directory boundaries, casing and separators', () => {
  assert.equal(matchProject('d:/projects/WORK/src', [work], 'work').project, work)
  assert.equal(matchProject(work.path + '-other', [work], 'work').matched, false)
  assert.equal(matchProject(work.path + '\\src', [{ ...work, path: work.path + '\\' }], 'work').matched, true)
})

test('nested projects belong to the most specific directory, regardless of order', () => {
  const nested = { name: '学习子项目', path: work.path + '\\Lessons', scope: 'study' }
  for (const projects of [[work, nested], [nested, work]]) {
    assert.equal(matchProject(nested.path + '\\chapter-1', projects, 'study').project, nested)
    assert.equal(matchProject(nested.path + '\\chapter-1', projects, 'work').matched, false)
    assert.equal(matchProject(work.path + '\\src', projects, 'work').project, work)
  }
})
