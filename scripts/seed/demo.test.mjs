import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  AUTOMATION_RUNS,
  BIG_LIST,
  DEPENDENCIES,
  SERVICE_ACCOUNT,
  blockedIndexes,
  hasDependency,
  ownerNotifiedActions,
  CUSTOM_FIELDS,
  LOAD_FIELD,
  STRUCTURE,
  assigneeIndexFor,
  commentText,
  doc,
  dueDateFor,
  hasComment,
  hasSubtask,
  keyFor,
  loadScoreFor,
  priorityFor,
  statusIndexFor,
  storyPointsFor,
  subtaskTitle,
  tagsFor,
  taskTitle,
  textOf,
  tierFor,
} from './data.mjs'

test('the same index always gives the same task, so a re-run finds it by title', () => {
  for (let i = 0; i < 200; i++) {
    assert.equal(taskTitle('Bugs', i), taskTitle('Bugs', i))
    assert.equal(dueDateFor(i), dueDateFor(i))
    assert.deepEqual(tagsFor(i), tagsFor(i))
  }
  assert.equal(taskTitle('Bugs', 0), 'Draft onboarding flow (Bugs #1)')
})

test('titles are unique inside a List, including the big one', () => {
  const titles = new Set()
  for (let i = 0; i < BIG_LIST.count; i++) titles.add(taskTitle(BIG_LIST.list, i))
  assert.equal(titles.size, BIG_LIST.count)
})

test('a few hundred demo tasks over three Spaces, with every field varied', () => {
  const lists = STRUCTURE.flatMap((s) => [...s.lists, ...s.folders.flatMap((f) => f.lists)])
  const total = lists.reduce((n, l) => n + l.tasks, 0)
  assert.ok(total >= 200 && total <= 400, `total ${total}`)
  assert.equal(STRUCTURE.length, 3)
  const priorities = new Set(Array.from({ length: 30 }, (_, i) => priorityFor(i)))
  assert.ok(priorities.size >= 4)
  assert.equal(new Set(Array.from({ length: 30 }, (_, i) => statusIndexFor(i))).size, 3)
  assert.ok(Array.from({ length: 30 }, (_, i) => assigneeIndexFor(i, 3)).includes(-1))
  assert.ok(Array.from({ length: 30 }, (_, i) => dueDateFor(i)).includes(undefined))
  assert.ok(Array.from({ length: 30 }, (_, i) => hasSubtask(i)).some(Boolean))
  assert.ok(Array.from({ length: 30 }, (_, i) => hasComment(i)).some(Boolean))
})

test('due dates are UTC midnights; a comment body round-trips through its text', () => {
  assert.match(dueDateFor(1), /^\d{4}-\d{2}-\d{2}T00:00:00Z$/)
  assert.equal(textOf(doc(commentText('X'))), 'Kickoff note: X')
  assert.equal(subtaskTitle('A'), 'A - checklist')
})

test('idempotency keys are stable per entity', () => {
  assert.equal(keyFor('task', 'Bugs', 3), keyFor('task', 'Bugs', 3))
  assert.notEqual(keyFor('task', 'Bugs', 3), keyFor('task', 'Bugs', 4))
})

test('the demo custom fields are Story points (Number) and Customer tier (Dropdown), values are stable and sometimes empty', () => {
  assert.deepEqual(
    CUSTOM_FIELDS.map((f) => [f.name, f.type]),
    [
      ['Story points', 'NUMBER'],
      ['Customer tier', 'DROPDOWN'],
    ],
  )
  assert.deepEqual(CUSTOM_FIELDS[1].options, ['Free', 'Pro', 'Enterprise'])
  const points = Array.from({ length: 30 }, (_, i) => storyPointsFor(i))
  const tiers = Array.from({ length: 30 }, (_, i) => tierFor(i))
  assert.ok(points.includes(undefined) && points.some((p) => typeof p === 'number'))
  assert.ok(tiers.includes(undefined))
  assert.deepEqual(new Set(tiers.filter(Boolean)), new Set(CUSTOM_FIELDS[1].options))
  for (let i = 0; i < 30; i++) assert.equal(tierFor(i), tierFor(i))
})

test('the big List has a Load score Number field with values on most tasks', () => {
  assert.deepEqual([LOAD_FIELD.name, LOAD_FIELD.type], ['Load score', 'NUMBER'])
  const scores = Array.from({ length: 50 }, (_, i) => loadScoreFor(i))
  assert.ok(scores.includes(undefined))
  assert.ok(scores.filter((s) => s !== undefined).every((s) => s >= 0 && s < 1000))
})

const listSize = (name) =>
  STRUCTURE.flatMap((s) => [...s.lists, ...s.folders.flatMap((f) => f.lists)]).find((l) => l.name === name)?.tasks

test('slice 10: the dependencies sit in a seeded List, never on one task twice, with some blocked and one resolved', () => {
  const size = listSize(DEPENDENCIES.list)
  assert.ok(size, `${DEPENDENCIES.list} is a seeded List`)
  const pairs = new Set()
  for (const { from, relation, to } of DEPENDENCIES.links) {
    assert.ok(from >= 0 && from < size && to >= 0 && to < size, `${from}->${to} inside the List`)
    assert.notEqual(from, to)
    assert.ok(['WAITING_ON', 'BLOCKING', 'LINKED'].includes(relation))
    const pair = [from, to].sort().join('-')
    assert.ok(!pairs.has(pair), `one link per pair (${pair})`)
    pairs.add(pair)
  }
  const blocked = blockedIndexes()
  assert.ok(blocked.size >= 2, `blocked tasks: ${[...blocked]}`)
  // a task that waits only on a completed task is not blocked: the resolved case
  const resolved = DEPENDENCIES.links.find((l) => l.relation === 'WAITING_ON' && statusIndexFor(l.to) === 2)
  assert.ok(resolved && !blocked.has(resolved.from))
  assert.ok(DEPENDENCIES.links.some((l) => l.relation === 'LINKED'))
})

test('slice 10: blockedIndexes reads BLOCKING from the other side and ignores LINKED', () => {
  assert.deepEqual([...blockedIndexes([{ from: 2, relation: 'BLOCKING', to: 7 }])], [7])
  assert.deepEqual([...blockedIndexes([{ from: 4, relation: 'BLOCKING', to: 7 }])], [])
  assert.deepEqual([...blockedIndexes([{ from: 1, relation: 'LINKED', to: 2 }])], [])
})

test('slice 10: hasDependency finds an existing link by relation and other task, so a re-run adds nothing', () => {
  const list = { waitingOn: [{ dependencyId: 'd1', task: { id: 't2' } }], blocking: [], linked: [] }
  assert.equal(hasDependency(list, 'WAITING_ON', 't2'), true)
  assert.equal(hasDependency(list, 'BLOCKING', 't2'), false)
  assert.equal(hasDependency(list, 'WAITING_ON', 't3'), false)
  assert.equal(hasDependency(undefined, 'LINKED', 't2'), false)
})

test('slice 10: the automation-run tasks are in the first Space and start unfinished, so completing them runs the rule', () => {
  const first = STRUCTURE[0]
  const names = [...first.lists, ...first.folders.flatMap((f) => f.lists)].map((l) => l.name)
  assert.ok(names.includes(AUTOMATION_RUNS.list), 'the rule lives on the first Space')
  assert.ok(AUTOMATION_RUNS.indexes.length >= 2)
  for (const i of AUTOMATION_RUNS.indexes) {
    assert.ok(i < listSize(AUTOMATION_RUNS.list))
    assert.notEqual(statusIndexFor(i), 2, `task ${i} is not seeded complete`)
  }
})

test('slice 10: a demo service account has a stable name', () => {
  assert.equal(SERVICE_ACCOUNT, 'Demo agent')
})

test('review r1: an existing "Done to QA" rule gets the owner added to its notification, once', () => {
  const old = [
    { type: 'ADD_COMMENT', text: 'Ready for QA.', personIds: null },
    { type: 'SEND_NOTIFICATION', personIds: ['ana'], message: 'A task is ready for QA', text: null },
  ]
  const fixed = ownerNotifiedActions(old, 'owner')
  assert.deepEqual(fixed, [
    { type: 'ADD_COMMENT', text: 'Ready for QA.' },
    { type: 'SEND_NOTIFICATION', personIds: ['ana', 'owner'], message: 'A task is ready for QA' },
  ])
  assert.equal(ownerNotifiedActions(fixed, 'owner'), null, 'nothing to change on a re-run')
  assert.equal(ownerNotifiedActions(old, undefined), null)
})
