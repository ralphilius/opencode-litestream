import assert from "node:assert/strict"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import fs from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import plugin from "../src/index.js"
import { createFakeContext, makeTempDir } from "./helpers.js"

const LITESTREAM_BIN = process.env.LITESTREAM_BIN
const skip = LITESTREAM_BIN ? false : "Set LITESTREAM_BIN to a Litestream v0.5.21 binary to run integration tests"

interface Fixture {
  readonly dir: string
  readonly db: string
  readonly config: string
  readonly socket: string
  readonly lockFile: string
  readonly replicaDir: string
  readonly logFile: string
}

function createFixture(prefix: string): Fixture {
  const dir = makeTempDir(prefix)
  const db = path.join(dir, "opencode.db")
  const config = path.join(dir, "litestream.yml")
  const socket = path.join(dir, "run", "litestream.sock")
  const lockFile = path.join(dir, "run", "supervisor.lock")
  const replicaDir = path.join(dir, "replica")
  const logFile = path.join(dir, "daemon.log")

  fs.mkdirSync(path.dirname(socket), { recursive: true })
  fs.writeFileSync(
    config,
    [
      "socket:",
      "  enabled: true",
      `  path: ${socket}`,
      "  permissions: 0600",
      "dbs:",
      `  - path: ${db}`,
      "    replica:",
      "      path: " + replicaDir,
      "",
    ].join("\n"),
  )
  return { dir, db, config, socket, lockFile, replicaDir, logFile }
}

function initializeDb(dbPath: string, initialRows: number): void {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec("PRAGMA journal_mode = WAL")
    db.exec("PRAGMA wal_autocheckpoint = 0")
    db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT NOT NULL)")
    const insert = db.prepare("INSERT INTO items (value) VALUES (?)")
    for (let index = 0; index < initialRows; index += 1) {
      insert.run(`initial-${index}`)
    }
  } finally {
    db.close()
  }
}

function appendRowsKeepingWriterOpen(dbPath: string, count: number, prefix: string): DatabaseSync {
  const db = new DatabaseSync(dbPath)
  db.exec("PRAGMA wal_autocheckpoint = 0")
  const insert = db.prepare("INSERT INTO items (value) VALUES (?)")
  for (let index = 0; index < count; index += 1) {
    insert.run(`${prefix}-${index}`)
  }
  return db
}

async function waitForAsync(predicate: () => Promise<boolean> | boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${String(lastError)}` : ""}`)
}

function startDaemon(binary: string, fixture: Fixture): ChildProcess {
  const logFd = fs.openSync(fixture.logFile, "a")
  try {
    return spawn(binary, ["replicate", "-config", fixture.config], {
      stdio: ["ignore", logFd, logFd],
      windowsHide: true,
    })
  } finally {
    fs.closeSync(logFd)
  }
}

async function stopDaemon(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, "exit")
  child.kill("SIGTERM")
  const force = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
  }, 5_000)
  try {
    await exited
  } finally {
    clearTimeout(force)
  }
}

function verifyRestore(binary: string, fixture: Fixture, expectedRows: number): void {
  const restoredPath = path.join(fixture.dir, "restored.db")
  execFileSync(
    binary,
    ["restore", "-config", fixture.config, "-o", restoredPath, "-integrity-check", "full", fixture.db],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  )
  const restored = new DatabaseSync(restoredPath, { readOnly: true })
  try {
    const count = restored.prepare("SELECT COUNT(*) AS count FROM items").get() as { count: number }
    assert.equal(count.count, expectedRows)
    const integrity = restored.prepare("PRAGMA integrity_check").all() as Array<Record<string, string>>
    assert.deepEqual(Object.values(integrity[0] ?? {}), ["ok"])
  } finally {
    restored.close()
  }
}

function toolContext(): { signal: AbortSignal } {
  return { signal: new AbortController().signal }
}

test("real Litestream: external mode reports daemon status, syncs live WAL rows, and restores", { skip }, async () => {
  const binary = LITESTREAM_BIN!
  const fixture = createFixture("ols-ext-")
  let daemon: ChildProcess | undefined
  try {
    initializeDb(fixture.db, 1)
    daemon = startDaemon(binary, fixture)
    await waitForAsync(() => fs.existsSync(fixture.socket), "Litestream control socket")

    const fake = createFakeContext({
      mode: "external",
      config: fixture.config,
      binary,
      socket: fixture.socket,
      database: fixture.db,
      lockFile: fixture.lockFile,
    })
    const cleanup = (await plugin.setup(fake.context as never)) as () => Promise<void>
    try {
      let statusPayload: Record<string, any> | undefined
      await waitForAsync(async () => {
        const result = await fake.tools.get("litestream_status")!.execute({}, toolContext())
        statusPayload = JSON.parse(String(result.content))
        return statusPayload?.ok === true
      }, "external mode status to become healthy")

      assert.equal(statusPayload?.mode, "external")
      assert.equal(statusPayload?.supervisor, null)
      assert.equal(statusPayload?.databasePath, fixture.db)
      assert.match(statusPayload?.daemon?.info?.stdout ?? "", /"version": "0\.5\.21"/)
      assert.match(statusPayload?.daemon?.list?.stdout ?? "", new RegExp(fixture.db.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
      assert.equal(fs.existsSync(fixture.lockFile), false, "external mode must not create a supervisor lock")

      const writer = appendRowsKeepingWriterOpen(fixture.db, 25, "live-wal")
      try {
        const syncResult = await fake.tools.get("litestream_sync")!.execute({}, toolContext())
        const syncPayload = JSON.parse(String(syncResult.content))
        assert.equal(syncPayload.ok, true, JSON.stringify(syncPayload))
        const syncJson = JSON.parse(syncPayload.result.stdout) as { txid: number; replica_txid: number }
        assert.ok(syncJson.txid > 0)
        assert.ok(syncJson.replica_txid >= syncJson.txid)
      } finally {
        writer.close()
      }
    } finally {
      await cleanup()
    }

    await stopDaemon(daemon)
    daemon = undefined
    verifyRestore(binary, fixture, 26)
  } finally {
    await stopDaemon(daemon)
    fs.rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test("real Litestream: supervised mode owns the daemon, blocks duplicates, syncs, and stops cleanly", { skip }, async () => {
  const binary = LITESTREAM_BIN!
  const fixture = createFixture("ols-sup-")
  try {
    initializeDb(fixture.db, 1)

    const fake = createFakeContext({
      mode: "supervised",
      config: fixture.config,
      binary,
      socket: fixture.socket,
      database: fixture.db,
      lockFile: fixture.lockFile,
    })
    const cleanup = (await plugin.setup(fake.context as never)) as () => Promise<void>
    try {
      let statusPayload: Record<string, any> | undefined
      await waitForAsync(async () => {
        const result = await fake.tools.get("litestream_status")!.execute({}, toolContext())
        statusPayload = JSON.parse(String(result.content))
        return statusPayload?.ok === true && statusPayload?.supervisor?.state === "running"
      }, "supervised mode status to become healthy")

      assert.equal(statusPayload?.mode, "supervised")
      assert.equal(statusPayload?.supervisor?.restarts, 0)
      assert.equal(typeof statusPayload?.supervisor?.pid, "number")
      assert.equal(fs.existsSync(fixture.lockFile), true)

      const duplicate = createFakeContext({
        mode: "supervised",
        config: fixture.config,
        binary,
        socket: fixture.socket,
        database: fixture.db,
        lockFile: fixture.lockFile,
      })
      const duplicateCleanup = (await plugin.setup(duplicate.context as never)) as () => Promise<void>
      try {
        const firstPid = statusPayload?.supervisor?.pid
        const duplicateStatusResult = await duplicate.tools.get("litestream_status")!.execute({}, toolContext())
        const duplicateStatus = JSON.parse(String(duplicateStatusResult.content))
        assert.equal(duplicateStatus.supervisor?.state, "running")
        assert.equal(duplicateStatus.supervisor?.pid, firstPid, "duplicate must share the existing daemon, not spawn another")
      } finally {
        await duplicateCleanup()
      }

      const writer = appendRowsKeepingWriterOpen(fixture.db, 30, "supervised-wal")
      try {
        const syncResult = await fake.tools.get("litestream_sync")!.execute({}, toolContext())
        const syncPayload = JSON.parse(String(syncResult.content))
        assert.equal(syncPayload.ok, true, JSON.stringify(syncPayload))
      } finally {
        writer.close()
      }
    } finally {
      await cleanup()
    }

    assert.equal(fs.existsSync(fixture.lockFile), false)
    await waitForAsync(() => !fs.existsSync(fixture.socket), "control socket removal after cleanup")
    verifyRestore(binary, fixture, 31)
  } finally {
    fs.rmSync(fixture.dir, { recursive: true, force: true })
  }
})
