import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import plugin from "../src/index.js"
import { createFakeContext as fakeContext, fakeLitestreamScript, makeTempDir, waitFor, writeExecutable } from "./helpers.js"

function setupFixture() {
  const dir = makeTempDir("ols-plug-")
  const binary = path.join(dir, "litestream")
  const configPath = path.join(dir, "litestream.yml")
  const stateDir = path.join(dir, "state")
  const socketPath = path.join(dir, "run", "litestream.sock")
  const lockFile = path.join(dir, "run", "supervisor.lock")
  fs.mkdirSync(stateDir, { recursive: true })
  fs.writeFileSync(configPath, "dbs: []\n")
  writeExecutable(binary, fakeLitestreamScript)
  return { dir, binary, configPath, stateDir, socketPath, lockFile }
}

function toolContext(): { signal: AbortSignal } {
  return { signal: new AbortController().signal }
}

async function runSetup(context: unknown): Promise<() => void | Promise<void>> {
  const cleanup = await plugin.setup(context as never)
  assert.equal(typeof cleanup, "function")
  return cleanup as () => void | Promise<void>
}

test("external mode registers tools, never spawns Litestream, and returns daemon status/sync", async () => {
  const fixture = setupFixture()
  const marker = path.join(fixture.dir, "replicate-marker")
  const previousMarker = process.env.FAKE_REPLICATE_MARKER
  process.env.FAKE_REPLICATE_MARKER = marker
  try {
    const fake = fakeContext({
      mode: "external",
      config: fixture.configPath,
      binary: fixture.binary,
      socket: fixture.socketPath,
      database: "/work/opencode.db",
    })
    const cleanup = await runSetup(fake.context)
    assert.deepEqual([...fake.tools.keys()].sort(), ["litestream_status", "litestream_sync"])
    assert.equal(fs.existsSync(marker), false, "external mode must not spawn replicate")

    const status = await fake.tools.get("litestream_status")!.execute({}, toolContext())
    const statusPayload = JSON.parse(String(status.content))
    assert.equal(statusPayload.ok, true)
    assert.equal(statusPayload.mode, "external")
    assert.equal(statusPayload.databasePath, "/work/opencode.db")
    assert.equal(statusPayload.socketPath, fixture.socketPath)
    assert.equal(statusPayload.supervisor, null)
    assert.match(statusPayload.daemon.info.stdout, /"version":"0.5.21"/)
    assert.match(statusPayload.daemon.list.stdout, /replicating/)
    assert.match(statusPayload.local.stdout, /local_txid/)

    const sync = await fake.tools.get("litestream_sync")!.execute({}, toolContext())
    const syncPayload = JSON.parse(String(sync.content))
    assert.equal(syncPayload.ok, true)
    assert.match(syncPayload.result.stdout, /replica_txid":2/)
    assert.equal(syncPayload.databasePath, "/work/opencode.db")

    assert.equal(fs.existsSync(marker), false, "external tools must not spawn replicate")
    await cleanup()
    assert.equal(fake.isDisposed(), true)
  } finally {
    if (previousMarker === undefined) delete process.env.FAKE_REPLICATE_MARKER
    else process.env.FAKE_REPLICATE_MARKER = previousMarker
    fs.rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test("supervised mode starts Litestream, reports it, redacts env secrets, and cleans up", async () => {
  const fixture = setupFixture()
  const envFile = path.join(fixture.dir, "env")
  fs.writeFileSync(envFile, `FAKE_STATE=${fixture.stateDir}\nFAKE_SECRET=very-secret-value\n`, { mode: 0o600 })
  fs.chmodSync(envFile, 0o600)

  const fake = fakeContext({
    mode: "supervised",
    config: fixture.configPath,
    binary: fixture.binary,
    socket: fixture.socketPath,
    database: "/work/opencode.db",
    envFile,
    lockFile: fixture.lockFile,
  })
  const cleanup = await runSetup(fake.context)
  try {
    await waitFor(
      () =>
        fs.existsSync(path.join(fixture.stateDir, "launches")) &&
        fs.readFileSync(path.join(fixture.stateDir, "launches"), "utf8").includes("pid="),
      { label: "supervised Litestream launch" },
    )
    await waitFor(() => fs.existsSync(fixture.lockFile), { label: "supervisor lock" })
    assert.equal(fs.existsSync(path.dirname(fixture.socketPath)), true, "socket directory must be created")

    let payload: Record<string, any> | undefined
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      const result = await fake.tools.get("litestream_status")!.execute({}, toolContext())
      payload = JSON.parse(String(result.content))
      if (payload?.supervisor?.state === "running") break
      await new Promise((resolve) => setTimeout(resolve, 25))
    }

    assert.equal(payload?.mode, "supervised")
    assert.equal(payload?.supervisor?.state, "running")
    assert.equal(payload?.ok, true)
    assert.match(payload?.daemon?.info?.stdout ?? "", /\[REDACTED\]/)
    assert.match(payload?.daemon?.info?.stdout ?? "", /"version":"0.5.21"/)
    assert.doesNotMatch(JSON.stringify(payload), /very-secret-value/)
  } finally {
    await cleanup()
  }

  assert.equal(fs.existsSync(fixture.lockFile), false)
  assert.match(fs.readFileSync(path.join(fixture.stateDir, "terms"), "utf8"), /term/)
  assert.equal(fake.isDisposed(), true)
  fs.rmSync(fixture.dir, { recursive: true, force: true })
})

test("setup failures leave the plugin loaded and tools return clear errors", async () => {
  const fixture = setupFixture()
  try {
    const missing = fakeContext({
      config: path.join(fixture.dir, "missing.yml"),
      binary: fixture.binary,
    })
    const missingCleanup = await runSetup(missing.context)
    assert.deepEqual([...missing.tools.keys()].sort(), ["litestream_status", "litestream_sync"])
    const missingStatus = JSON.parse(String((await missing.tools.get("litestream_status")!.execute({}, toolContext())).content))
    assert.equal(missingStatus.ok, false)
    assert.match(missingStatus.error, /config not found or unreadable/)
    const missingSync = JSON.parse(String((await missing.tools.get("litestream_sync")!.execute({}, toolContext())).content))
    assert.equal(missingSync.ok, false)
    assert.match(missingSync.error, /config not found or unreadable/)
    await missingCleanup()
    assert.equal(missing.isDisposed(), true)

    const invalidEnv = path.join(fixture.dir, "bad.env")
    fs.writeFileSync(invalidEnv, "R2_SECRET_ACCESS_KEY=secret-value\n", { mode: 0o644 })
    fs.chmodSync(invalidEnv, 0o644)
    const invalid = fakeContext({
      config: fixture.configPath,
      binary: fixture.binary,
      database: "/work/opencode.db",
      envFile: invalidEnv,
    })
    const invalidCleanup = await runSetup(invalid.context)
    const invalidStatus = JSON.parse(String((await invalid.tools.get("litestream_status")!.execute({}, toolContext())).content))
    assert.equal(invalidStatus.ok, false)
    assert.match(invalidStatus.error, /accessible by group or others/)
    await invalidCleanup()

    const failingBinary = path.join(fixture.dir, "litestream-fail")
    writeExecutable(
      failingBinary,
      `#!/bin/sh\necho "config parse error" >&2\nexit 1\n`,
    )
    const failing = fakeContext({
      config: fixture.configPath,
      binary: failingBinary,
      database: "/work/opencode.db",
    })
    const failingCleanup = await runSetup(failing.context)
    const failingStatus = JSON.parse(String((await failing.tools.get("litestream_status")!.execute({}, toolContext())).content))
    assert.equal(failingStatus.ok, false)
    assert.match(failingStatus.error, /configuration validation failed: config parse error/)
    await failingCleanup()
    assert.equal(failing.isDisposed(), true)
  } finally {
    fs.rmSync(fixture.dir, { recursive: true, force: true })
  }
})
