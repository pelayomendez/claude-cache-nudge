import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

import { MIN, priceOf } from './model.js'
import { HANDOFF_PROMPT, bandView, shouldCompactAtEnd, folderOf, herdrNotifyArgv, idleCompactionOn, isConversationReplaced, isIdleCompactAhead, settingsFrom, shouldNudge, shouldResetAfterLoad } from './nudge.js'

const OPUS = priceOf('claude-opus-5-5')
const HOUR_CACHE = settingsFrom({})
const at50 = { now: 50 * MIN, lastRequestAt: 1, nudgedFor: 0, isWarming: false, ctx: 120_000, price: OPUS }

test('settings: defaults, sane overrides, garbage ignored, and a five-minute cache', () => {
  expect(HOUR_CACHE).toEqual({ remindAfterMs: 50 * MIN, minTokens: undefined, isHourCache: true, idleCompactAt: 200_000 })
  expect(settingsFrom({ CACHE_NUDGE_REMIND_MIN: '40', CACHE_NUDGE_MIN_TOKENS: '60000' })).toMatchObject({ remindAfterMs: 40 * MIN, minTokens: 60_000 })
  expect(settingsFrom({ CACHE_NUDGE_REMIND_MIN: '59' }).remindAfterMs).toBe(50 * MIN)
  expect(settingsFrom({ CACHE_NUDGE_REMIND_MIN: '-5', CACHE_NUDGE_MIN_TOKENS: '1e9' })).toMatchObject({ remindAfterMs: 50 * MIN, minTokens: undefined })
  expect(settingsFrom({ CLAUDE_CODE_PROMPT_CACHE_TTL: '5m' }).isHourCache).toBe(false)
  expect(settingsFrom({ FORCE_PROMPT_CACHING_5M: '1' }).isHourCache).toBe(false)
  expect(settingsFrom({ CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: '50000' }).idleCompactAt).toBe(100_000)
})

test('nudges once, at minute 50 of idle, while the cache is warm and the context worth it', () => {
  expect(shouldNudge(at50, HOUR_CACHE)).toBe(true)
  expect(shouldNudge({ ...at50, now: 45 * MIN }, HOUR_CACHE)).toBe(false)
  expect(shouldNudge({ ...at50, now: 61 * MIN }, HOUR_CACHE)).toBe(false)
  expect(shouldNudge({ ...at50, nudgedFor: 1 }, HOUR_CACHE)).toBe(false)
  expect(shouldNudge({ ...at50, isWarming: true }, HOUR_CACHE)).toBe(false)
  expect(shouldNudge({ ...at50, lastRequestAt: 0 }, HOUR_CACHE)).toBe(false)
  // Opus 5.5's threshold is ~38k tokens; a set minimum replaces it.
  expect(shouldNudge({ ...at50, ctx: 30_000 }, HOUR_CACHE)).toBe(false)
  expect(shouldNudge({ ...at50, ctx: 30_000 }, { ...HOUR_CACHE, minTokens: 20_000 })).toBe(true)
  expect(shouldNudge(at50, settingsFrom({ FORCE_PROMPT_CACHING_5M: '1' }))).toBe(false)
})

test('keep-warm cannot hold a conversation Claude Code will idle-compact', () => {
  expect(isIdleCompactAhead(250_000, HOUR_CACHE, true)).toBe(true)
  expect(isIdleCompactAhead(250_000, HOUR_CACHE, false)).toBe(false)
  expect(isIdleCompactAhead(150_000, HOUR_CACHE, true)).toBe(false)
})

test('the herdr body is one --body= argument, so a folder named like a flag stays text', () => {
  expect(herdrNotifyArgv('herdr', 'Cache cools in 10m', '--rm · 120k')).toEqual(['herdr', 'notification', 'show', 'Cache cools in 10m', '--body=--rm · 120k', '--sound', 'done'])
  expect(folderOf('/Users/me/work/api/')).toBe('api')
})

test('the handoff request is a plain visible prompt that ends by saying where it wrote', () => {
  expect(HANDOFF_PROMPT).toContain('Write a handoff')
  expect(HANDOFF_PROMPT).toContain('/clear')
})

const START = { cwd: '/w/api', surface: 'terminal', isInteractive: true } as const

function engine(on: On, ctx: number) {
  // The size Claude Code reports; 0 is none, as after a /clear or a compaction until the next response.
  let size = ctx
  // Not 0: a last request at 0 reads as none yet.
  const clock = mock.clock(on, { now: 1_000_000 })
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/w/api' }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 1_000_000, percent: 12, tokens: size || undefined }, rateLimits: [] } }) as never)
  on('command.register', () => ({ value: undefined }) as never)
  const notices: string[] = []
  on('ui.notify', ($, e) => (notices.push(e.text), { value: { isSent: true, channel: 'terminal_bell' } }) as never)
  const runs: string[][] = []
  on('process.run', ($, e) => (runs.push([...e.argv]), { value: { exitCode: 0, stdout: '', stderr: '' } }) as never)
  const prompts: string[] = []
  on('prompt.submit', ($, e) => (prompts.push(e.text), { text: e.text }) as never)
  on('ui.open', () => ({ value: { isPlaced: true } }) as never)
  on('ui.close', () => ({ value: undefined }) as never)
  on('config.list', () => ({ value: [] }) as never)
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => h($.ui.resolve(e).Box, {}) as never)
  const toasts: string[] = []
  on('ui.toast', ($, e) => (toasts.push(e.text), { value: undefined }) as never)
  let forks = 0
  on('model.fork', () => (forks++, { value: { isAnswered: true, text: 'ok', usage: { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: ctx, cache_creation_input_tokens: 0 } } }) as never)
  return { clock, notices, runs, prompts, toasts, forks: () => forks, setSize: (tokens: number) => void (size = tokens) }
}

async function request($: Parameters<TestBody>[0]) {
  await $.turn.start({ text: 'hi', turnId: 't' } as never)
}

test('in herdr, an idle large session is nudged once: the band, a system notification and herdr', async ($, on) => {
  mock.env(on, { HERDR_ENV: '1', HERDR_BIN_PATH: '/opt/herdr' })
  on('turn.start', ($$, e) => ({ turnId: e.turnId }))
  const seen = engine(on, 120_000)
  await $.session.start(START)
  await request($)
  await seen.clock.advance(49 * MIN)
  expect(seen.notices).toEqual([])
  await seen.clock.advance(MIN + 1000)
  expect(seen.notices).toEqual(['api · 120k tokens'])
  expect(seen.runs).toEqual([['/opt/herdr', 'notification', 'show', 'Cache cools in 10m', '--body=api · 120k tokens', '--sound', 'done']])
  const band = await $.ui.mount({ plugin: 'cache-nudge', surface: 'terminal', component: 'AbovePrompt', props: { hasSurvey: false, isWorking: false, maxRows: 3, bodyColumns: 100, scroll: { offset: 0, bodyRows: 3 }, view: {} } } as never)
  const drawn = JSON.stringify(await band.drawn())
  for (const text of ['cache 10m left · 120k', 'yellow', '"label":"warm"', '"label":"handoff"', '"label":"more"']) expect(drawn).toContain(text)
  await seen.clock.advance(30 * MIN)
  expect(seen.notices).toHaveLength(1)
})

test('the band: green countdown, amber in the last ten minutes, red when cold, hidden when small', () => {
  const base = { now: 18 * MIN, lastRequestAt: 0.0001, ctx: 120_000, minTokens: 38_462, isCompactAhead: false, columns: 100 }
  expect(bandView(base)).toEqual({ text: 'cache 42m left · 120k', color: 'green', buttons: ['more'], isQuiet: true })
  expect(bandView({ ...base, now: 52 * MIN })).toEqual({ text: 'cache 8m left · 120k', color: 'yellow', buttons: ['warm', 'handoff', 'more'] })
  expect(bandView({ ...base, now: 61 * MIN })).toEqual({ text: 'cache cold · next message re-caches 120k', color: 'red', buttons: [] })
  expect(bandView({ ...base, ctx: 20_000 })).toBeUndefined()
  expect(bandView({ ...base, lastRequestAt: 0 })).toBeUndefined()
  expect(bandView({ ...base, now: 52 * MIN, isCompactAhead: true })?.buttons).toEqual(['handoff', 'more'])
  expect(bandView({ ...base, warmDeadline: 18 * MIN + 192 * MIN })).toEqual({ text: 'warm 3h12m · 120k', color: 'green', buttons: ['stop', 'more'] })
  expect(bandView({ ...base, columns: 40 })?.buttons).toEqual(['more'])
  expect(bandView({ ...base, columns: 24 })).toEqual({ text: 'cache 42m left · 120k', color: 'green', buttons: [], isQuiet: true })
  expect(bandView({ ...base, columns: 18 })).toEqual({ text: 'cache 42m left', color: 'green', buttons: [], isQuiet: true })
  // Amber: '[ warm ] [ handoff ] [ more ]' after the text needs 50 columns; below that only [ more ].
  const amber = { ...base, now: 52 * MIN }
  expect(bandView({ ...amber, columns: 52 })?.buttons).toEqual(['warm', 'handoff', 'more'])
  expect(bandView({ ...amber, columns: 45 })?.buttons).toEqual(['more'])
})

test('idle compaction needs its own row, auto-compact, and no DISABLE_AUTO_COMPACT', () => {
  expect(idleCompactionOn({}, {})).toBe(true)
  expect(idleCompactionOn({ idleCompaction: false }, {})).toBe(false)
  expect(idleCompactionOn({ autoCompactEnabled: false }, {})).toBe(false)
  expect(idleCompactionOn({}, { DISABLE_AUTO_COMPACT: '1' })).toBe(false)
})

const BAND_PROPS = { hasSurvey: false, isWorking: false, maxRows: 3, bodyColumns: 100, scroll: { offset: 0, bodyRows: 3 }, view: {} }
const typed = (args: string) => ({ command: 'nudge', args, origin: { kind: 'composer' as const }, presentation: { isFullscreen: false, columns: 100 } })

test('keep-warm pings every 50 minutes until its hours are up, then ends once and the band goes back to the countdown', async ($, on) => {
  mock.env(on, {})
  on('turn.start', ($$, e) => ({ turnId: e.turnId }))
  const seen = engine(on, 120_000)
  await $.session.start(START)
  await request($)
  await seen.clock.advance(MIN)
  await $.command.run(typed('3') as never)
  const band = async () => JSON.stringify(await (await $.ui.mount({ plugin: 'cache-nudge', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS } as never)).drawn())
  expect(await band()).toContain('warm 3h')
  await seen.clock.advance(50 * MIN)
  expect(seen.forks()).toBe(1)
  await seen.clock.advance(3 * 60 * MIN)
  expect(seen.forks()).toBe(3)
  expect(seen.toasts.filter(text => text === 'Keep-warm ended')).toHaveLength(1)
  expect(await band()).not.toContain('warm 3h')
})

test('/nudge <hours> refuses keep-warm on a conversation Claude Code will idle-compact', async ($, on) => {
  mock.env(on, {})
  on('turn.start', ($$, e) => ({ turnId: e.turnId }))
  const seen = engine(on, 250_000)
  await $.session.start(START)
  await request($)
  const answer = await $.command.run(typed('3') as never)
  expect(answer.text).toContain('idle-compaction size')
  await seen.clock.advance(60 * MIN)
  expect(seen.forks()).toBe(0)
})

test('the panel draws its bar, costs and controls', async ($, on) => {
  mock.env(on, {})
  on('turn.start', ($$, e) => ({ turnId: e.turnId }))
  const seen = engine(on, 120_000)
  await $.session.start(START)
  await request($)
  await seen.clock.advance(18 * MIN)
  const pane = await $.ui.mount({ plugin: 'cache-nudge', surface: 'terminal', component: 'Pane', requestId: 'cache-nudge', props: { bodyColumns: 80, bodyRows: 20 } } as never)
  const drawn = JSON.stringify(await pane.drawn())
  for (const text of ['42m left', 'Next message ', 'Away for ', 'cheapest', 'Keep warm 4h', 'Write handoff', '"hotkey":"w"']) expect(drawn).toContain(text)
})

test('compact after keep-warm: only with the toggle on, you still away, the cache warm and the conversation worth it', () => {
  const base = { isOn: true, now: 300 * MIN, lastTurnAt: 10 * MIN, warmStartedAt: 11 * MIN, lastPingAt: 270 * MIN, lastRequestAt: 270 * MIN, ctx: 120_000, minTokens: 38_462 }
  expect(shouldCompactAtEnd(base)).toBe(true)
  expect(shouldCompactAtEnd({ ...base, isOn: false })).toBe(false)
  expect(shouldCompactAtEnd({ ...base, lastTurnAt: 280 * MIN })).toBe(false)
  expect(shouldCompactAtEnd({ ...base, lastPingAt: undefined, lastTurnAt: 5 * MIN })).toBe(true)
  expect(shouldCompactAtEnd({ ...base, now: 330 * MIN })).toBe(false)
  expect(shouldCompactAtEnd({ ...base, ctx: 20_000 })).toBe(false)
})

test('with the toggle on, keep-warm ends in a compaction when you never came back', async ($, on) => {
  mock.env(on, { CACHE_NUDGE_COMPACT_AFTER_WARM: '1' })
  on('turn.start', ($$, e) => ({ turnId: e.turnId }))
  const compacts: string[] = []
  on('command.run', { command: 'compact' }, ($$, e) => (compacts.push(e.command), { text: '' }) as never)
  const seen = engine(on, 120_000)
  await $.session.start(START)
  await request($)
  await seen.clock.advance(MIN)
  await $.command.run(typed('2') as never)
  const band = JSON.stringify(await (await $.ui.mount({ plugin: 'cache-nudge', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS } as never)).drawn())
  expect(band).toContain('then compact')
  await seen.clock.advance(2 * 60 * MIN + MIN)
  expect(compacts).toEqual(['compact'])
})

test('a size that disappears with no request since is a swapped conversation', () => {
  expect(isConversationReplaced(120_000, 0, false)).toBe(true)
  expect(isConversationReplaced(120_000, 0, true)).toBe(false)
  expect(isConversationReplaced(0, 0, false)).toBe(false)
  expect(isConversationReplaced(120_000, 90_000, false)).toBe(false)
})

test('a swap another hook vetoed leaves the clock alone', async ($, on) => {
  mock.env(on, {})
  on('turn.start', ($$, e) => ({ turnId: e.turnId }))
  // A test sits beneath the plugin and cannot answer { id }, which is core's: a veto is what it can say.
  on('session.load', () => ({ skip: 'on hold' }))
  const seen = engine(on, 120_000)
  await $.session.start(START)
  await request($)
  await seen.clock.advance(10 * MIN)
  expect(await $.session.load({ messages: [] })).toEqual({ skip: 'on hold' })
  const band = JSON.stringify(await (await $.ui.mount({ plugin: 'cache-nudge', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS } as never)).drawn())
  expect(band).toContain('cache 50m left')
})

test('a compaction no hook of the mod saw (classic.SessionStart and session.compact skipped) is read from the size going away', async ($, on) => {
  mock.env(on, {})
  on('turn.start', ($$, e) => ({ turnId: e.turnId }))
  const seen = engine(on, 120_000)
  await $.session.start(START)
  await request($)
  await seen.clock.advance(10 * MIN)
  // Nothing but the size says the conversation was replaced; the next tick reads it.
  seen.setSize(0)
  await seen.clock.advance(MIN)
  await seen.clock.advance(60 * MIN)
  expect(seen.notices).toEqual([])
  // Its next request starts the clock again, and the nudge comes at minute 50 of that idle.
  await request($)
  seen.setSize(60_000)
  await seen.clock.advance(51 * MIN)
  expect(seen.notices).toHaveLength(1)
})

test('a request sent after a swap is not wiped by the size still reading gone', async ($, on) => {
  mock.env(on, {})
  on('turn.start', ($$, e) => ({ turnId: e.turnId }))
  const seen = engine(on, 120_000)
  await $.session.start(START)
  await request($)
  await seen.clock.advance(10 * MIN)
  seen.setSize(0)
  await request($)
  await seen.clock.advance(MIN)
  seen.setSize(60_000)
  await seen.clock.advance(50 * MIN)
  expect(seen.notices).toHaveLength(1)
})

test('a load resets the clock unless classic.SessionStart ran meanwhile and set it from the last response', () => {
  expect(shouldResetAfterLoad(2, 2)).toBe(true)
  expect(shouldResetAfterLoad(2, 3)).toBe(false)
})
