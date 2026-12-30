import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import {
  acquireLock,
  acquireSupervisor,
  isProcessAlive,
  LitestreamSupervisor,
  readLock,
  releaseLock,
  type SupervisorOptions,
} from "../src/supervisor.js"
import { deadPid, fakeLitestreamScript, makeTempDir, sleep, testLogger, waitFor, writeExecutable } from "./helpers.js"

interface Fixture {
  readonly dir: string
  readonly binary: string
  readonly stateDir: string
  readonly lockFile: string
  options(overrides?: Partial<SupervisorOptions>): SupervisorOptions
}

function makeFixture(): Fixture {
  const dir = makeTempDir("opencode-litestream-supervisor-")
  const binary = path.join(dir, "litestream")
  const stateDir = path.join(dir, "state")
  const lockFile = path.join(dir, "locks", "supervisor.lock")
  fs.mkdirSync(stateDir, { recursive: true })
  writeExecutable(binary, fakeLitestreamScript)
  return {
    dir,
    binary,
    stateDir,
    lockFile,
    options(overrides = {}) {
      return {
        configPath: path.join(dir, "litestream.yml"),
        binary,
        lockFile,
        envFileEnv: {
          FAKE_STATE: stateDir,
          FAKE_SECRET: "very-secret-value",
        },
        logger: testLogger(),
        backoffMs: [50, 100],
        stopTimeoutMs: 2_000,
        ...overrides,
      }
    },
  }
}

function readLines(file: string): string[] {
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
}

test("live lock prevents a duplicate supervisor from spawning", async () => {
  const fixture = makeFixture()
  const logger = testLogger()
  const lock = acquireLock(fixture.lockFile, path.join(fixture.dir, "litestream.yml"))
  assert.equal(lock.acquired, true)
  assert.ok(lock.owner)

  const lease = acquireSupervisor(fixture.options({ logger }))
  try {
    const snapshot = lease.supervisor.snapshot()
    assert.equal(snapshot.state, "external")
    assert.equal(snapshot.externalOwner?.pid, process.pid)
    assert.equal(snapshot.pid, null)
    await sleep(150)
    assert.equal(readLines(path.join(fixture.stateDir, "launches")).length, 0)
    assert.ok(logger.lines.some((line) => line.includes("already managed")))
  } finally {
    await lease.release()
    assert.equal(fs.existsSync(fixture.lockFile), true, "external lock must remain untouched")
    releaseLock(fixture.lockFile, lock.owner.token)
    fs.rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test("stale lock is replaced and supervised Litestream starts", async () => {
  const fixture = makeFixture()
  const stalePid = await deadPid()
  assert.equal(isProcessAlive(stalePid), false)
  fs.mkdirSync(path.dirname(fixture.lockFile), { recursive: true })
  fs.writeFileSync(
    fixture.lockFile,
    JSON.stringify({
      pid: stalePid,
      hostname: "stale-host",
      startedAt: new Date(0).toISOString(),
      configPath: "/stale",
      token: "stale-token",
    }),
  )

  const lease = acquireSupervisor(fixture.options())
  try {
    await waitFor(() => readLines(path.join(fixture.stateDir, "launches")).length === 1, { label: "fake Litestream to start" })
    await waitFor(() => lease.supervisor.snapshot().state === "running", { label: "running state" })
    const snapshot = lease.supervisor.snapshot()
    assert.equal(snapshot.state, "running")
    assert.equal(typeof snapshot.pid, "number")
    const currentLock = readLock(fixture.lockFile)
    assert.equal(currentLock?.pid, process.pid)
    assert.notEqual(currentLock?.token, "stale-token")
    assert.equal(currentLock?.childPid, snapshot.pid)
    assert.ok(readLines(path.join(fixture.stateDir, "launches")).includes(`pid=${snapshot.pid}`))
  } finally {
    await lease.release()
    assert.equal(fs.existsSync(fixture.lockFile), false)
    fs.rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test("a live child pid under a dead parent lock prevents a duplicate supervisor", async () => {
  const fixture = makeFixture()
  const logger = testLogger()
  const deadParentPid = await deadPid()
  fs.mkdirSync(path.dirname(fixture.lockFile), { recursive: true })
  fs.writeFileSync(
    fixture.lockFile,
    JSON.stringify({
      pid: deadParentPid,
      childPid: process.pid,
      hostname: "test-host",
      startedAt: new Date(0).toISOString(),
      configPath: path.join(fixture.dir, "litestream.yml"),
      token: "orphan-token",
    }),
  )

  const lease = acquireSupervisor(fixture.options({ logger }))
  try {
    const snapshot = lease.supervisor.snapshot()
    assert.equal(snapshot.state, "external")
    assert.equal(snapshot.pid, null)
    assert.equal(snapshot.externalOwner?.pid, deadParentPid)
    assert.equal(snapshot.externalOwner?.childPid, process.pid)
    await sleep(150)
    assert.equal(readLines(path.join(fixture.stateDir, "launches")).length, 0)
    assert.ok(logger.lines.some((line) => line.includes("orphaned Litestream pid")))
  } finally {
    await lease.release()
    assert.equal(fs.existsSync(fixture.lockFile), true, "orphan lock must remain untouched")
    fs.rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test("leases share one process and stop it only after the final release", async () => {
  const fixture = makeFixture()
  const options = fixture.options()
  const first = acquireSupervisor(options)
  const second = acquireSupervisor(options)
  try {
    await waitFor(() => readLines(path.join(fixture.stateDir, "launches")).length === 1, { label: "first launch" })
    await waitFor(() => first.supervisor.snapshot().state === "running", { label: "running state" })

    await first.release()
    await sleep(150)
    assert.equal(readLines(path.join(fixture.stateDir, "launches")).length, 1)
    assert.equal(second.supervisor.snapshot().state, "running")
    assert.equal(fs.existsSync(fixture.lockFile), true)

    await second.release()
    await waitFor(() => readLines(path.join(fixture.stateDir, "terms")).length === 1, { label: "SIGTERM cleanup" })
    assert.equal(fs.existsSync(fixture.lockFile), false)
    assert.equal(second.supervisor.snapshot().state, "stopped")
    assert.equal(readLines(path.join(fixture.stateDir, "launches")).length, 1)
  } finally {
    await first.release()
    await second.release()
    fs.rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test("supervisor restarts after a crash, backs off, and redacts secrets", async () => {
  const fixture = makeFixture()
  const logger = testLogger()
  fs.writeFileSync(path.join(fixture.stateDir, "crash-once"), "")
  const lease = acquireSupervisor(fixture.options({ logger }))
  try {
    await waitFor(() => readLines(path.join(fixture.stateDir, "launches")).length === 2, { label: "restart after crash" })
    await waitFor(() => lease.supervisor.snapshot().state === "running", { label: "running after restart" })

    const snapshot = lease.supervisor.snapshot()
    assert.equal(snapshot.restarts, 1)
    assert.equal(snapshot.lastExit?.code, 7)
    assert.equal(snapshot.lastExit?.signal, null)
    const logs = logger.lines.join("\n")
    assert.match(logs, /exited unexpectedly/)
    assert.match(logs, /\[REDACTED\]/)
    assert.doesNotMatch(logs, /very-secret-value/)
  } finally {
    await lease.release()
    fs.rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test("stop force-kills a child that ignores SIGTERM", async () => {
  const fixture = makeFixture()
  const stubborn = path.join(fixture.dir, "stubborn-litestream")
  writeExecutable(
    stubborn,
    `#!/bin/sh
echo "pid=$$" >> "$FAKE_STATE/launches"
trap '' TERM INT
while true; do sleep 0.1; done
`,
  )
  const logger = testLogger()
  const supervisor = new LitestreamSupervisor(fixture.options({ binary: stubborn, logger, stopTimeoutMs: 100 }))
  try {
    supervisor.start()
    await waitFor(() => readLines(path.join(fixture.stateDir, "launches")).length === 1, { label: "stubborn launch" })
    await waitFor(() => supervisor.snapshot().state === "running", { label: "stubborn running" })
    const pid = supervisor.snapshot().pid
    assert.equal(typeof pid, "number")

    const started = Date.now()
    await supervisor.stop()
    assert.ok(Date.now() - started >= 100)
    assert.equal(supervisor.snapshot().state, "stopped")
    assert.equal(isProcessAlive(pid as number), false)
    assert.equal(fs.existsSync(fixture.lockFile), false)
  } finally {
    await supervisor.stop()
    fs.rmSync(fixture.dir, { recursive: true, force: true })
  }
})
