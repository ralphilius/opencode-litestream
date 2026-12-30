import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import type { ResolvedOptions } from "../src/config.js"
import { LitestreamClient, parseDatabases, redactSecrets, selectDatabasePath } from "../src/litestream.js"
import { fakeLitestreamScript, makeTempDir, writeExecutable } from "./helpers.js"

function fixture(binary = "litestream", env: Record<string, string> = {}): ResolvedOptions {
  return {
    mode: "external",
    configPath: "/tmp/litestream.yml",
    binary,
    socketPath: "/tmp/litestream.sock",
    database: "/work/opencode.db",
    lockFile: "/tmp/opencode-litestream-test.lock",
    envFileEnv: env,
  }
}

test("redactSecrets removes secret-like environment values", () => {
  const text = "key=abc123 token=tok_123 connection=postgres://user:abc123@db"
  const redacted = redactSecrets(text, {
    R2_ACCESS_KEY_ID: "abc123",
    R2_SECRET_ACCESS_KEY: "tok_123",
    R2_ACCOUNT_ID: "account-not-redacted",
    SHORT_TOKEN: "abc",
  })
  assert.equal(redacted, "key=[REDACTED] token=[REDACTED] connection=postgres://user:[REDACTED]@db")
})

test("parseDatabases validates CLI JSON and selectDatabasePath picks the right target", () => {
  const databases = parseDatabases(
    JSON.stringify([
      { path: "/home/tester/.local/share/opencode/opencode.db", replica: "s3" },
      { path: "/home/tester/other.db", replica: "file" },
    ]),
  )
  assert.deepEqual(databases, [
    { path: "/home/tester/.local/share/opencode/opencode.db", replica: "s3" },
    { path: "/home/tester/other.db", replica: "file" },
  ])

  assert.equal(
    selectDatabasePath(databases, undefined, "/home/tester"),
    "/home/tester/.local/share/opencode/opencode.db",
  )
  assert.equal(selectDatabasePath(databases, "~/other.db", "/home/tester"), "/home/tester/other.db")
  assert.equal(selectDatabasePath([databases[1]!], "~/other.db", "/home/tester"), "/home/tester/other.db")
  assert.equal(selectDatabasePath([databases[1]!], undefined, "/home/tester"), "/home/tester/other.db")

  assert.throws(() => selectDatabasePath([], undefined, "/home/tester"), /No databases are configured/)
  assert.throws(
    () => selectDatabasePath(databases, "~/missing.db", "/home/tester"),
    /is not configured for Litestream/,
  )
  assert.throws(
    () => selectDatabasePath([databases[1]!, { path: "/home/tester/third.db", replica: "s3" }], undefined, "/home/tester"),
    /Multiple databases are configured/,
  )
  assert.throws(() => parseDatabases("not json"), /did not return valid JSON/)
  assert.throws(() => parseDatabases("{}"), /returned an unexpected value/)
  assert.throws(() => parseDatabases('[{"replica":"file"}]'), /has no database path/)
})

test("LitestreamClient validates config and calls daemon control commands with expected flags", async () => {
  const dir = makeTempDir("opencode-litestream-client-")
  try {
    const binary = path.join(dir, "litestream")
    const stateDir = path.join(dir, "state")
    fs.mkdirSync(stateDir, { recursive: true })
    writeExecutable(binary, fakeLitestreamScript)
    const client = new LitestreamClient(fixture(binary, { FAKE_STATE: stateDir, FAKE_SECRET: "very-secret-value" }))

    const validation = await client.validate()
    assert.equal(validation.ok, true)
    const databases = parseDatabases(validation.stdout)
    assert.deepEqual(databases, [{ path: "/work/opencode.db", replica: "file" }])

    const status = await client.status()
    assert.equal(status.ok, true)
    assert.match(status.info.stdout, /"version":"0.5.21"/)
    assert.match(status.info.stdout, /\[REDACTED\]/)
    assert.match(status.list.stdout, /replicating/)
    assert.match(status.local.stdout, /local_txid/)

    const sync = await client.sync()
    assert.equal(sync.ok, true)
    assert.match(sync.stdout, /replica_txid":2/)
    assert.doesNotMatch(sync.stdout, /very-secret-value/)

    const calls = fs.readFileSync(path.join(stateDir, "arguments"), "utf8").trim().split("\n")
    assert.equal(calls[0], "databases -config /tmp/litestream.yml -json")
    assert.ok(calls.includes("info -socket /tmp/litestream.sock -json"))
    assert.ok(calls.includes("list -socket /tmp/litestream.sock -json"))
    assert.ok(calls.includes("status -config /tmp/litestream.yml -json"))
    assert.ok(calls.includes("sync -socket /tmp/litestream.sock -wait -timeout 30 -json /work/opencode.db"))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("LitestreamClient returns structured failures for bad exit codes and missing binaries", async () => {
  const dir = makeTempDir("opencode-litestream-client-fail-")
  try {
    const failing = path.join(dir, "litestream-fail")
    writeExecutable(
      failing,
      `#!/bin/sh\necho "level=ERROR failed with $FAKE_SECRET" >&2\nexit 3\n`,
    )
    const client = new LitestreamClient(fixture(failing, { FAKE_SECRET: "top-secret-value" }))
    const failed = await client.sync()
    assert.equal(failed.ok, false)
    assert.equal(failed.exitCode, 3)
    assert.match(failed.stderr, /\[REDACTED\]/)
    assert.doesNotMatch(failed.stderr, /top-secret-value/)
    assert.doesNotMatch(failed.error ?? "", /top-secret-value/)

    const failedValidation = await client.validate()
    assert.equal(failedValidation.ok, false)
    assert.equal(failedValidation.exitCode, 3)

    const status = await client.status()
    assert.equal(status.ok, false)
    assert.equal(status.info.ok, false)
    assert.equal(status.list.ok, false)
    assert.equal(status.local.ok, false)

    const missing = await new LitestreamClient(fixture(path.join(dir, "missing"))).info()
    assert.equal(missing.ok, false)
    assert.equal(missing.exitCode, null)
    assert.match(missing.error ?? "", /Litestream binary not found/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
