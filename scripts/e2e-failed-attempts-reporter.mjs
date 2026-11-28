#!/usr/bin/env node
// Playwright reporter that writes only the failed attempts of a run (epic 14yq6g334tf, ClickUp 14yq6g333cd).
// Playwright's own JSON reporter kept every result with its output in one string and crashed on a 1080-test
// repeat run ("RangeError: Invalid string length"), so a run where every test passed exited 1. This keeps
// nothing for a passed attempt; the file has the shape scripts/e2e-failures.mjs reads ({ suites: [...] }).
//
// Used by frontend/playwright.config.ts: ['../scripts/e2e-failed-attempts-reporter.mjs', { outputFile }].
// Self-test (run by scripts/e2e-local.sh before every run): node scripts/e2e-failed-attempts-reporter.mjs --self-test
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { bigJumps, copyAll, failedAttempts, nearBudget, runErrors } from './e2e-failures.mjs'

const BAD = new Set(['failed', 'timedOut', 'interrupted'])
const KEPT = new Set(['trace', 'screenshot'])
/** Passed durations kept per test in the baseline; the jump check compares with their median. */
const BASELINE_RUNS = 5

/** A test's baseline entry as a list of durations (an older file kept a single number). */
const history = (value) =>
  (Array.isArray(value) ? value : [value]).filter((ms) => Number.isFinite(ms))

/** The baseline key of a test: its spec file and titles, so one title in two files keeps two histories (PR #51). */
const historyKey = (test) => test.titlePath().slice(2).join(' > ')

const median = (values) => {
  if (values.length === 0) return undefined
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

export default class FailedAttemptsReporter {
  constructor(options = {}) {
    this.outputFile = options.outputFile
    /** test -> its failed attempts only */
    this.failed = new Map()
    /** errors outside any test (global setup, a crashed worker): first line of each */
    this.errors = []
    /** passed tests that used more than half their time budget */
    this.slow = []
    // A 10 s -> 40 s regression under a 90 s budget never reaches half of it: each passed test is also compared with
    // the median of its last BASELINE_RUNS passed durations (options.baselineFile, title -> [ms, ...]), and a jump of
    // 2x and 10 s or more is named. A median, not the last run, so slow drift does not become the new normal (prl-r1).
    this.baselineFile = options.baselineFile
    this.before = {}
    this.durations = {}
    /** passed tests under half their budget that took 2x and 10 s or more longer than in the last run */
    this.jumps = []
  }

  /** A relative outputFile is relative to the config file's folder, wherever Playwright was started from. */
  onBegin(config) {
    const base = config?.configFile ? dirname(config.configFile) : config?.rootDir
    if (this.outputFile && !isAbsolute(this.outputFile) && base) this.outputFile = resolve(base, this.outputFile)
    if (this.baselineFile && !isAbsolute(this.baselineFile) && base) this.baselineFile = resolve(base, this.baselineFile)
    if (this.baselineFile && existsSync(this.baselineFile)) {
      try {
        const before = JSON.parse(readFileSync(this.baselineFile, 'utf8'))
        if (before && typeof before === 'object' && !Array.isArray(before)) this.before = before
      } catch {
        // An unreadable baseline counts as none: no jumps this run, a fresh file at the end.
      }
    }
  }

  onError(error) {
    this.errors.push(String(error?.message ?? error).split('\n')[0])
  }

  printsToStdio() {
    return false
  }

  onTestEnd(test, result) {
    if (result.status === 'passed' && test.timeout > 0 && result.duration > test.timeout / 2) {
      this.slow.push({ title: test.titlePath().slice(3).join(' > '), duration: result.duration, timeout: test.timeout })
    } else if (this.baselineFile && result.status === 'passed' && Number.isFinite(result.duration)) {
      const title = test.titlePath().slice(3).join(' > ')
      const before = median(history(this.before[historyKey(test)]))
      if (Number.isFinite(before) && result.duration >= 2 * before && result.duration - before >= 10_000) {
        this.jumps.push({ title, duration: result.duration, before, timeout: test.timeout })
      }
    }
    if (this.baselineFile && result.status === 'passed' && Number.isFinite(result.duration)) {
      this.durations[historyKey(test)] = result.duration
    }
    if (!BAD.has(result.status)) return
    const attempts = this.failed.get(test) ?? []
    attempts.push({
      status: result.status,
      retry: result.retry,
      attachments: (result.attachments ?? [])
        .filter((a) => a.path && KEPT.has(a.name))
        .map((a) => ({ name: a.name, path: a.path })),
    })
    this.failed.set(test, attempts)
  }

  /** The report for the tests that failed or were flaky; a passed test is not in it. */
  report() {
    const specs = []
    for (const [test, results] of this.failed) {
      const status = test.outcome()
      if (status !== 'unexpected' && status !== 'flaky') continue
      // titlePath(): ['', project, file, ...describes, title]
      specs.push({
        title: test.titlePath().slice(3).join(' > '),
        file: test.location?.file,
        repeat: test.repeatEachIndex ?? 0,
        tests: [{ status, results }],
      })
    }
    return { suites: [{ title: '', specs }], errors: this.errors, slow: this.slow, jumps: this.jumps }
  }

  onEnd() {
    if (this.baselineFile) {
      mkdirSync(dirname(this.baselineFile), { recursive: true })
      const next = {}
      for (const [title, value] of Object.entries(this.before)) next[title] = history(value)
      for (const [title, ms] of Object.entries(this.durations))
        next[title] = [...(next[title] ?? []), ms].slice(-BASELINE_RUNS)
      writeFileSync(this.baselineFile, JSON.stringify(next))
    }
    if (!this.outputFile) return
    mkdirSync(dirname(this.outputFile), { recursive: true })
    writeFileSync(this.outputFile, JSON.stringify(this.report()))
  }
}

function selfTest() {
  const check = (ok, message) => {
    if (!ok) throw new Error(`e2e-failed-attempts-reporter self-test: ${message}`)
  }
  const dir = mkdtempSync(join(tmpdir(), 'e2e-reporter-'))
  try {
    const out = join(dir, 'results.json')
    const reporter = new FailedAttemptsReporter({ outputFile: out })
    const big = 'x'.repeat(64 * 1024)
    const fakeTest = (title, outcome, repeatEachIndex = 0) => ({
      titlePath: () => ['', 'chromium', 'a.spec.ts', title],
      location: { file: 'a.spec.ts' },
      outcome: () => outcome,
      repeatEachIndex,
    })
    // A run far bigger than the 1080 tests that crashed the JSON reporter, each attempt with a large output.
    for (let i = 0; i < 20_000; i++) {
      reporter.onTestEnd(fakeTest(`passes ${i}`, 'expected'), {
        status: 'passed',
        retry: 0,
        stdout: [big],
        attachments: [{ name: 'trace', path: '/nowhere' }],
      })
    }
    const hard = fakeTest('fails hard', 'unexpected')
    reporter.onTestEnd(hard, {
      status: 'failed',
      retry: 0,
      stdout: [big],
      attachments: [
        { name: 'trace', path: '/t.zip' },
        { name: 'screenshot', path: '/s.png' },
        { name: 'video', path: '/v.webm' },
      ],
    })
    // --repeat-each: each repeat of a test is its own test case with the same title. Their traces must land in
    // separate folders, or a later repeat overwrites an earlier one's evidence (ClickUp 14yq6g333cd).
    const traces = [0, 1, 2].map((n) => {
      const path = join(dir, `repeat-${n}`, 'trace.zip')
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, `trace of repeat ${n}`)
      return path
    })
    for (const n of [0, 1, 2]) {
      reporter.onTestEnd(fakeTest('repeated', 'unexpected', n), {
        status: 'failed',
        retry: 0,
        attachments: [{ name: 'trace', path: traces[n] }],
      })
    }
    // A test that passed but used more than half its time budget is named, so it is fixed before load tips it
    // over (dependencies.spec.ts:70 passed in 9-11 s idle and timed out at 30 s on a busy machine).
    const near = { ...fakeTest('near budget', 'expected'), timeout: 30_000 }
    reporter.onTestEnd(near, { status: 'passed', retry: 0, duration: 16_000, attachments: [] })
    const roomy = { ...fakeTest('roomy', 'expected'), timeout: 30_000 }
    reporter.onTestEnd(roomy, { status: 'passed', retry: 0, duration: 14_000, attachments: [] })
    const flaky = fakeTest('flaky one', 'flaky')
    reporter.onTestEnd(flaky, { status: 'timedOut', retry: 0, attachments: [{ name: 'trace', path: '/f.zip' }] })
    reporter.onTestEnd(flaky, { status: 'passed', retry: 1, attachments: [] })
    reporter.onEnd()

    // A relative outputFile is taken from the config's folder, not the working directory, and an error outside any
    // test (a global setup that threw, a crashed worker) is kept in the report too (review on PR #37).
    const cfgDir = join(dir, 'cfg')
    const relative = new FailedAttemptsReporter({ outputFile: 'nested/results.json' })
    relative.onBegin({ configFile: join(cfgDir, 'playwright.config.ts'), rootDir: join(cfgDir, 'e2e') })
    relative.onError({ message: 'warm-up: the backend did not answer\n    at stack' })
    relative.onEnd()
    const nested = join(cfgDir, 'nested', 'results.json')
    check(existsSync(nested), 'a relative outputFile is resolved against the config folder')
    const errors = JSON.parse(readFileSync(nested, 'utf8')).errors ?? []
    check(errors.length === 1 && errors[0] === 'warm-up: the backend did not answer', `run errors kept (${JSON.stringify(errors)})`)
    check(runErrors({ errors }).length === 1 && runErrors({}).length === 0, 'runErrors reads the kept errors')

    const slow = nearBudget(JSON.parse(readFileSync(out, 'utf8')))
    check(slow.length === 1 && slow[0].title === 'near budget' && slow[0].duration === 16_000 && slow[0].timeout === 30_000,
      `tests past half their budget are listed (${JSON.stringify(slow)})`)

    check(statSync(out).size < 4096, `the report holds only the failed attempts (${statSync(out).size} bytes)`)
    const found = failedAttempts(JSON.parse(readFileSync(out, 'utf8')))
    check(found.length === 5, `expected 5 failed attempts, got ${found.length}`)
    check(found[0].title === 'fails hard' && found[0].final === 'failed' && found[0].files.length === 2, 'hard failure')
    check(found[4].title === 'flaky one' && found[4].final.startsWith('flaky') && found[4].files.length === 1, 'flaky')

    const copied = join(dir, 'copied')
    const log = console.log
    console.log = () => {}
    try {
      copyAll(found.filter((a) => a.title === 'repeated'), copied)
    } finally {
      console.log = log
    }
    for (const n of [0, 1, 2]) {
      const folder = join(copied, n === 0 ? 'repeated-attempt0' : `repeated-repeat${n}-attempt0`)
      const kept = existsSync(folder) ? readFileSync(join(folder, 'trace-trace.zip'), 'utf8') : 'missing'
      check(kept === `trace of repeat ${n}`, `repeat ${n} keeps its own trace folder (got ${kept})`)
    }

    // A big jump that stays under half the budget (10 s -> 40 s of 90 s) is named against the last run's durations
    // in baselineFile; small or slight changes are not, and the baseline keeps tests this run did not run
    // (14yq6g334bn part 4).
    const baseline = join(dir, 'durations.json')
    writeFileSync(baseline, JSON.stringify({ 'a.spec.ts > jumped': 10_000, 'a.spec.ts > steady': 10_000, 'a.spec.ts > quick': 1_000, 'a.spec.ts > untouched': 5_000 }))
    const jumpOut = join(dir, 'jumps.json')
    const jumpy = new FailedAttemptsReporter({ outputFile: jumpOut, baselineFile: baseline })
    jumpy.onBegin({})
    const timed = (title, duration) =>
      jumpy.onTestEnd({ ...fakeTest(title, 'expected'), timeout: 90_000 }, { status: 'passed', retry: 0, duration, attachments: [] })
    timed('jumped', 40_000)
    timed('steady', 14_000)
    timed('quick', 5_000)
    timed('new one', 30_000)
    jumpy.onEnd()
    const jumps = bigJumps(JSON.parse(readFileSync(jumpOut, 'utf8')))
    check(jumps.length === 1 && jumps[0].title === 'jumped' && jumps[0].before === 10_000 && jumps[0].duration === 40_000,
      `a big jump under half the budget is listed (${JSON.stringify(jumps)})`)
    const kept = JSON.parse(readFileSync(baseline, 'utf8'))
    check(JSON.stringify(kept['a.spec.ts > jumped']) === '[10000,40000]' && JSON.stringify(kept['a.spec.ts > new one']) === '[30000]' &&
      JSON.stringify(kept['a.spec.ts > untouched']) === '[5000]',
      `the baseline adds this run to each test's history and keeps tests not run (${JSON.stringify(kept)})`)
    // Review prl-r1: slow drift must not become the new normal. Against the median of the last runs, a test that
    // creeps 10 -> 14 -> 18 -> 25 s is named at 25 s (each step alone is under 2x), and a jump that stays is still
    // named on the next run, until it is most of the history.
    const driftFile = join(dir, 'drift.json')
    writeFileSync(driftFile, JSON.stringify({ 'a.spec.ts > creep': [10_000, 10_000, 10_000], 'a.spec.ts > stays': [10_000, 10_000, 10_000] }))
    const runOnce = (durations) => {
      const out = join(dir, 'drift-out.json')
      const r = new FailedAttemptsReporter({ outputFile: out, baselineFile: driftFile })
      r.onBegin({})
      for (const [title, duration] of Object.entries(durations))
        r.onTestEnd({ ...fakeTest(title, 'expected'), timeout: 90_000 }, { status: 'passed', retry: 0, duration, attachments: [] })
      r.onEnd()
      return bigJumps(JSON.parse(readFileSync(out, 'utf8'))).map((j) => j.title)
    }
    check(JSON.stringify(runOnce({ creep: 14_000, stays: 40_000 })) === '["stays"]', 'drift run 1')
    check(JSON.stringify(runOnce({ creep: 18_000, stays: 40_000 })) === '["stays"]', 'a jump that stays is named again')
    const third = runOnce({ creep: 25_000 })
    check(JSON.stringify(third) === '["creep"]', `a slow creep is named against the median (${JSON.stringify(third)})`)
    const history = JSON.parse(readFileSync(driftFile, 'utf8'))['a.spec.ts > creep']
    check(Array.isArray(history) && history.length <= 5, `the history is capped (${JSON.stringify(history)})`)
    // PR #51 review: the history is kept per file and title, so the same title in another spec file is not compared
    // with it.
    const sameFile = join(dir, 'same-title.json')
    writeFileSync(sameFile, JSON.stringify({ 'a.spec.ts > same': [10_000, 10_000, 10_000] }))
    const sameOut = join(dir, 'same-out.json')
    const same = new FailedAttemptsReporter({ outputFile: sameOut, baselineFile: sameFile })
    same.onBegin({})
    const inFile = (file) => ({ titlePath: () => ['', 'chromium', file, 'same'], location: { file }, outcome: () => 'expected', repeatEachIndex: 0, timeout: 90_000 })
    same.onTestEnd(inFile('b.spec.ts'), { status: 'passed', retry: 0, duration: 40_000, attachments: [] })
    same.onEnd()
    check(bigJumps(JSON.parse(readFileSync(sameOut, 'utf8'))).length === 0, 'the same title in another file is not a jump')
    const sameKept = JSON.parse(readFileSync(sameFile, 'utf8'))
    check(JSON.stringify(sameKept['a.spec.ts > same']) === '[10000,10000,10000]' && JSON.stringify(sameKept['b.spec.ts > same']) === '[40000]',
      `histories are kept per file (${JSON.stringify(sameKept)})`)
    check(bigJumps({}).length === 0, 'a report without jumps lists none')
    // No baseline file yet (a first run): nothing is a jump, and the file is written.
    const fresh = join(dir, 'fresh', 'durations.json')
    const first = new FailedAttemptsReporter({ outputFile: join(dir, 'first.json'), baselineFile: fresh })
    first.onBegin({})
    first.onTestEnd({ ...fakeTest('jumped', 'expected'), timeout: 90_000 }, { status: 'passed', retry: 0, duration: 40_000, attachments: [] })
    first.onEnd()
    check(bigJumps(JSON.parse(readFileSync(join(dir, 'first.json'), 'utf8'))).length === 0 && existsSync(fresh),
      'a first run lists no jumps and writes the baseline')

    const config = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../frontend/playwright.config.ts'), 'utf8')
    check(!/\[\s*['"]json['"]/.test(config), "playwright.config.ts must not use Playwright's 'json' reporter")
    check(config.includes('e2e-failed-attempts-reporter.mjs'), 'playwright.config.ts uses this reporter')
    console.log('e2e-failed-attempts-reporter self-test: ok')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  if (process.argv[2] === '--self-test') selfTest()
  else {
    console.error('usage: e2e-failed-attempts-reporter.mjs --self-test (as a reporter: see frontend/playwright.config.ts)')
    process.exit(2)
  }
}
