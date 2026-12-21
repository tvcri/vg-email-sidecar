const { test, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')

// Seam: swap the db and gmail functions before the processor destructures them.
const db = require('../src/db.js')
const gmail = require('../src/gmail.js')
const { easternToday } = require('../src/pause.js')

const TODAY = easternToday()
const addDays = (civil, n) => {
  const [y, m, d] = civil.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10)
}
const TOMORROW = addDays(TODAY, 1)

let event, request, pool, prior, gmailResult, sentCalls, marked, errors
db.getPendingEmailEvents = async () => [event]
db.getServiceRequest = async () => request
db.getVolunteersByCapability = async () => pool
db.getPriorOpenCount = async () => prior
db.markNotificationSent = async (id, ids) => { marked.push({ id, status: 'sent', ids }) }
db.markNotificationFailed = async (id) => { marked.push({ id, status: 'failed' }) }
gmail.sendEmail = async (msg) => { sentCalls.push(msg); return gmailResult }

const { pollOnce, isNudge, nudgeExpired } = require('../src/email-processor.js')
const { GET_PRIOR_OPEN_COUNT } = require('../src/queries.js')
const { getMailboxForKind } = require('../src/config.js')

const none = { pauseStartDate: null, pauseEndDate: null, pauseScope: null }
const pausedAll = { pauseStartDate: null, pauseEndDate: null, pauseScope: 'all' }
const NUDGES = ['two_week_nudge', 'one_week_nudge', 'last_chance']
const alerts = () => errors.filter(e => e.includes('LAST CHANCE NOT SENT'))
const setEvent = (eventType, sendBefore = TOMORROW) => {
  event = { id: 7, eventType, serviceRequestId: 70, payload: { sendBefore } }
}

const realError = console.error
beforeEach(() => {
  delete process.env.TEST_RECIPIENTS
  sentCalls = []
  marked = []
  errors = []
  console.error = (...args) => errors.push(args.join(' '))
  prior = 1
  gmailResult = { success: true }
  request = {
    id: 70, requestNumber: null, serviceName: 'Ride: Shopping', villageId: 1, status: 'Open',
    serviceDate: '2030-06-10', memberName: 'Example, Pat', description: 'Weekly shop', volunteerPersonId: null,
  }
  pool = [
    { id: 1, fullName: 'A, Pat', email: 'a@example.test', ...pausedAll },
    { id: 3, fullName: 'C, Lee', email: 'c@example.test', ...none },
  ]
})
afterEach(() => {
  console.error = realError
  delete process.env.TEST_RECIPIENTS
})

test('a one-week nudge after two emails is the 3rd request, to unpaused volunteers', async () => {
  setEvent('one_week_nudge')
  prior = 2
  await pollOnce()
  assert.equal(sentCalls.length, 1)
  assert.equal(sentCalls[0].bcc, 'c@example.test')
  assert.equal(sentCalls[0].to, undefined)
  assert.equal(sentCalls[0].subject, '3rd SR Request #70-For Example, Pat-Service Date: 6/10/2030')
  assert.match(sentCalls[0].html, /THIRD REQUEST Weekly shop/)
  assert.deepEqual(marked, [{ id: 7, status: 'sent', ids: [3] }])
})

test('a 14-day nudge after one email is the 2nd request', async () => {
  setEvent('two_week_nudge')
  await pollOnce()
  assert.match(sentCalls[0].subject, /^2nd SR Request #70-/)
})

test('a last chance says so instead of an ordinal', async () => {
  setEvent('last_chance')
  prior = 3
  await pollOnce()
  assert.equal(sentCalls[0].subject, 'Last chance SR Request #70-For Example, Pat-Service Date: 6/10/2030')
  assert.match(sentCalls[0].html, /LAST CHANCE Weekly shop/)
  assert.doesNotMatch(sentCalls[0].html, /FOURTH REQUEST/)
  assert.deepEqual(alerts(), [])
})

test('a last chance with no description still prints the prefix, never "null"', async () => {
  setEvent('last_chance')
  request.description = null
  await pollOnce()
  assert.match(sentCalls[0].html, /<td>LAST CHANCE\s*<\/td>/)
})

test('test mode puts [TEST] in front of Last chance', async () => {
  process.env.TEST_RECIPIENTS = 'test@example.test'
  setEvent('last_chance')
  await pollOnce()
  assert.match(sentCalls[0].subject, /^\[TEST\] Last chance SR Request #70-/)
  assert.equal(sentCalls[0].bcc, 'test@example.test')
})

for (const eventType of NUDGES) {
  test(`${eventType}: a request no longer Open is marked sent without emailing`, async () => {
    for (const status of ['Confirmed', 'Member cancelled', 'Unmatched']) {
      setEvent(eventType, TODAY) // expired too: being filled wins, so no alert
      request.status = status
      marked = []
      await pollOnce()
      assert.deepEqual(marked, [{ id: 7, status: 'sent', ids: [] }], status)
    }
    assert.equal(sentCalls.length, 0)
    assert.deepEqual(alerts(), [])
  })

  test(`${eventType}: on or after sendBefore nothing is emailed`, async () => {
    setEvent(eventType, TODAY)
    await pollOnce()
    assert.equal(sentCalls.length, 0)
    assert.deepEqual(marked, [{ id: 7, status: 'failed' }])
    assert.equal(alerts().length, eventType === 'last_chance' ? 1 : 0)
  })

  test(`${eventType} is a nudge from the services mailbox`, () => {
    assert.equal(isNudge(eventType), true)
    assert.equal(getMailboxForKind(eventType), 'services@villagecommonri.org')
  })
}

test('open is not a nudge and never expires', async () => {
  assert.equal(isNudge('open'), false)
  event = { id: 7, eventType: 'open', serviceRequestId: 70, payload: null }
  await pollOnce()
  assert.equal(sentCalls.length, 1)
})

test('nudgeExpired compares civil dates and refuses a row with no deadline', () => {
  assert.equal(nudgeExpired({ payload: { sendBefore: '2026-12-23' } }, '2026-12-22'), false)
  assert.equal(nudgeExpired({ payload: { sendBefore: '2026-12-23' } }, '2026-12-23'), true)
  assert.equal(nudgeExpired({ payload: '{"sendBefore":"2026-12-23"}' }, '2026-12-22'), false)
  assert.equal(nudgeExpired({ payload: null }, '2026-12-22'), true)
})

test('every way a last chance can fail raises the alert line once', async () => {
  setEvent('last_chance')
  const cases = {
    'no volunteers': () => { pool = [] },
    'Gmail failure': () => { gmailResult = { success: false, error: 'quota' } },
    'thrown error': () => { request.serviceDate = 5 },
    'request missing': () => { request = null },
  }
  const base = { pool, gmailResult, request: { ...request } }
  for (const [name, breakIt] of Object.entries(cases)) {
    pool = base.pool
    gmailResult = base.gmailResult
    request = { ...base.request }
    errors = []
    marked = []
    breakIt()
    await pollOnce()
    assert.equal(alerts().length, 1, name)
    assert.match(alerts()[0], /SR #70/, name)
    assert.deepEqual(marked, [{ id: 7, status: 'failed' }], name)
  }
})

test('a one-week nudge that fails does not raise the last-chance alert', async () => {
  setEvent('one_week_nudge')
  gmailResult = { success: false, error: 'quota' }
  await pollOnce()
  assert.deepEqual(marked, [{ id: 7, status: 'failed' }])
  assert.deepEqual(alerts(), [])
})

test('every volunteer paused: marked sent to nobody, no alert', async () => {
  setEvent('last_chance')
  pool = [pool[0]]
  await pollOnce()
  assert.equal(sentCalls.length, 0)
  assert.deepEqual(marked, [{ id: 7, status: 'sent', ids: [] }])
  assert.deepEqual(alerts(), [])
})

test('the prior count covers every volunteer email that reached somebody', () => {
  for (const type of ['open', ...NUDGES]) assert.ok(GET_PRIOR_OPEN_COUNT.includes(`'${type}'`), type)
  assert.match(GET_PRIOR_OPEN_COUNT, /JSON_LENGTH\(recipients\)/)
})
