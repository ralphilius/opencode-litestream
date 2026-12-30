import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { ConfigError, expandHome, loadEnvFile, parseEnvFile, resolveOptions } from "../src/config.js"
import { makeTempDir } from "./helpers.js"

test("expandHome handles tilde forms", () => {
  assert.equal(expandHome("~", "/home/tester"), "/home/tester")
  assert.equal(expandHome("~/config/file", "/home/tester"), "/home/tester/config/file")
  assert.equal(expandHome("/absolute/path", "/home/tester"), "/absolute/path")
})

test("parseEnvFile handles comments, export, quotes, and escapes", () => {
  const parsed = parseEnvFile(
    [
      "\uFEFF# comment",
      "",
      "export R2_ACCESS_KEY_ID=abc123",
      'R2_SECRET_ACCESS_KEY="secret\\nwith\\"quote"',
      "AWS_REGION='us-east-1' # inline comment",
      "PLAIN=value # trailing comment",
      "HASH=value#not-a-comment",
    ].join("\n"),
  )

  assert.deepEqual(parsed, {
    R2_ACCESS_KEY_ID: "abc123",
    R2_SECRET_ACCESS_KEY: 'secret\nwith"quote',
    AWS_REGION: "us-east-1",
    PLAIN: "value",
    HASH: "value#not-a-comment",
  })
})

test("parseEnvFile rejects malformed lines and keys", () => {
  assert.throws(() => parseEnvFile("NO_EQUALS"), ConfigError)
  assert.throws(() => parseEnvFile("9BAD=value"), ConfigError)
  assert.throws(() => parseEnvFile("BAD-NAME=value"), ConfigError)
})

test("loadEnvFile requires owner-only permissions", () => {
  const dir = makeTempDir("opencode-litestream-env-")
  try {
    const file = path.join(dir, "env")
    fs.writeFileSync(file, "R2_ACCESS_KEY_ID=abc123\n", { mode: 0o600 })
    fs.chmodSync(file, 0o600)
    assert.deepEqual(loadEnvFile(file), { R2_ACCESS_KEY_ID: "abc123" })

    fs.chmodSync(file, 0o640)
    assert.throws(() => loadEnvFile(file, { platform: "linux" }), /accessible by group or others/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("resolveOptions applies defaults and resolves relative paths from home", () => {
  const defaultsHome = "/home/tester"
  const defaults = resolveOptions({}, { home: defaultsHome, platform: "linux" })
  assert.equal(defaults.mode, "external")
  assert.equal(defaults.binary, "litestream")
  assert.equal(defaults.configPath, path.join(defaultsHome, ".config/opencode/litestream/litestream.yml"))
  assert.equal(defaults.socketPath, path.join(defaultsHome, ".local/state/opencode-litestream/litestream.sock"))
  assert.equal(defaults.lockFile, path.join(defaultsHome, ".local/state/opencode-litestream/supervisor.lock"))
  assert.equal(defaults.database, undefined)
  assert.deepEqual(defaults.envFileEnv, {})
  assert.equal(defaults.envFile, undefined)

  const home = makeTempDir("ols-home-")
  try {
    fs.writeFileSync(path.join(home, "private.env"), "R2_ACCOUNT_ID=test-account\n", { mode: 0o600 })
    fs.chmodSync(path.join(home, "private.env"), 0o600)

    const custom = resolveOptions(
      {
        mode: "supervised",
        config: "~/custom/litestream.yml",
        binary: "~/bin/litestream",
        socket: "/tmp/ols-test.sock",
        database: "~/data/opencode.db",
        envFile: "~/private.env",
        lockFile: "~/locks/litestream.lock",
      },
      { home, platform: "linux" },
    )
    assert.equal(custom.mode, "supervised")
    assert.equal(custom.configPath, path.join(home, "custom/litestream.yml"))
    assert.equal(custom.binary, path.join(home, "bin/litestream"))
    assert.equal(custom.socketPath, "/tmp/ols-test.sock")
    assert.equal(custom.database, path.join(home, "data/opencode.db"))
    assert.equal(custom.envFile, path.join(home, "private.env"))
    assert.equal(custom.lockFile, path.join(home, "locks/litestream.lock"))
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("resolveOptions rejects invalid modes, invalid option types, and overlong socket paths", () => {
  assert.throws(() => resolveOptions({ mode: "daemon" }), /must be either "external" or "supervised"/)
  assert.throws(() => resolveOptions({ config: 42 }), /Option "config" must be a string/)
  assert.throws(() => resolveOptions({ config: "   " }), /must not be empty/)
  assert.throws(
    () => resolveOptions({ socket: `/${"x".repeat(101)}` }, { home: "/home/tester", platform: "linux" }),
    /Control socket path is too long/,
  )
})
