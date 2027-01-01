import test from 'node:test'
import assert from 'node:assert/strict'
import { evaluateGate, operatorActionFor, operatorActionForStop, parkKindOf } from '../src/gate-policy.js'

function exact(overrides = {}) {
  return {
    stage: 'review',
    contractVersion: 1,
    capabilities: ['structured-blockers', 'structured-questions', 'report-freshness', 'structured-gates'],
    blockers: [],
    warnings: [],
    openQuestions: [],
    gates: {
      g1: { ready: false, blockers: [] },
      g2: { ready: true, reportFresh: true, allPass: true, blockers: [] },
    },
    ...overrides,
  }
}

test('evaluateGate сохраняет отдельные виды вопроса, FAIL, NOT TESTED, stale и warning', () => {
  const question = evaluateGate(exact({ openQuestions: [{ id: 'q1', question: 'Нужно?', blocking: true }] }), 'review')
  assert.equal(question.kind, 'question')
  assert.deepEqual(question.kinds, ['question'])
  const fail = evaluateGate(exact({ blockers: [{ code: 'report-fail', message: 'AC-1 FAIL' }] }), 'review')
  assert.equal(fail.kind, 'failure')
  const notTested = evaluateGate(exact({ blockers: [{ code: 'report-not-tested', message: 'AC-2 NOT TESTED' }] }), 'review')
  assert.equal(notTested.kind, 'not-tested')
  const stale = evaluateGate(exact({ blockers: [{ code: 'report-stale', message: 'отчёт устарел' }] }), 'review')
  assert.equal(stale.kind, 'stale')
  const warning = evaluateGate(exact({ warnings: [{ code: 'project-blocked', blocking: true, message: 'опасно' }] }), 'review')
  assert.equal(warning.kind, 'warning')
})

test('смешанные report-блокеры не теряют виды, а закрытый вопрос по state не паркует', () => {
  const mixed = evaluateGate(exact({
    blockers: [
      { code: 'report-fail', message: 'FAIL' },
      { code: 'report-not-tested', message: 'NOT TESTED' },
    ],
  }), 'review')
  assert.deepEqual(mixed.kinds.sort(), ['failure', 'not-tested'])
  const closed = evaluateGate(exact({
    openQuestions: [{ id: 'q1', question: 'Решено?', blocking: true, state: 'resolved' }],
  }), 'review')
  assert.equal(closed.ok, true)
})

test('parkKindOf читает сохранённый вид и различает capability/session/stage', () => {
  assert.equal(parkKindOf({ parkKind: 'not-tested', parkCode: 'gate-g2' }), 'not-tested')
  assert.equal(parkKindOf({ parkCode: 'gate-capability' }), 'capability')
  assert.equal(parkKindOf({ parkCode: 'session-unreadable' }), 'session')
  assert.equal(parkKindOf({ parkCode: 'stage-draft' }), 'stage')
})

test('operatorActionFor различает исправление FAIL, обновление отчёта и вопрос', () => {
  const question = operatorActionFor({ parkCode: 'gate-g2', parkKind: 'question' }, '001-001-a')
  const fail = operatorActionFor({ parkCode: 'gate-g2', parkKind: 'failure' }, '001-001-a')
  const stale = operatorActionFor({ parkCode: 'gate-g2', parkKind: 'stale' }, '001-001-a')
  assert.match(question, /вопрос/u)
  assert.match(fail, /FAIL\/NOT TESTED/u)
  assert.match(stale, /обновите отчёт/u)
  assert.equal(new Set([question, fail, stale]).size, 3)
  assert.match(operatorActionForStop('transport-unstable'), /проверьте сеть/u)
})
