import { execFile } from "node:child_process"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { ConfigError, expandHome, type ResolvedOptions } from "./config.js"

const execFileAsync = promisify(execFile)
const SECRET_KEY_PATTERN = /KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL/i
const SYNC_WAIT_TIMEOUT_SECONDS = 30
const SYNC_COMMAND_TIMEOUT_MS = 45_000

export interface CommandResult {
  readonly ok: boolean
  readonly exitCode: number | null
  readonly signal: string | null
  readonly stdout: string
  readonly stderr: string
  readonly error?: string
}

export interface DatabaseInfo {
  readonly path: string
  readonly replica: string
}

export interface RunOptions {
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
  readonly baseEnv?: NodeJS.ProcessEnv
}

export interface StatusResult {
  readonly ok: boolean
  readonly info: CommandResult
  readonly list: CommandResult
  readonly local: CommandResult
}

export function buildChildEnv(extraEnv: Readonly<Record<string, string>>, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...baseEnv, ...extraEnv }
}

export function redactSecrets(text: string, env: NodeJS.ProcessEnv): string {
  let redacted = text
  for (const [key, value] of Object.entries(env)) {
    if (!value || value.length < 4 || !SECRET_KEY_PATTERN.test(key)) continue
    redacted = redacted.split(value).join("[REDACTED]")
  }
  return redacted
}

function stringifyOutput(value: unknown): string {
  if (typeof value === "string") return value
  if (Buffer.isBuffer(value)) return value.toString("utf8")
  return ""
}

export function parseDatabases(stdout: string): DatabaseInfo[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    throw new ConfigError("Litestream databases command did not return valid JSON")
  }
  if (!Array.isArray(parsed)) {
    throw new ConfigError("Litestream databases command returned an unexpected value")
  }

  return parsed.map((item, index) => {
    if (!item || typeof item !== "object") {
      throw new ConfigError(`Litestream databases entry ${index + 1} is invalid`)
    }
    const record = item as { path?: unknown; replica?: unknown }
    if (typeof record.path !== "string" || !record.path.trim()) {
      throw new ConfigError(`Litestream databases entry ${index + 1} has no database path`)
    }
    return {
      path: record.path,
      replica: typeof record.replica === "string" ? record.replica : "unknown",
    }
  })
}

export function selectDatabasePath(
  databases: readonly DatabaseInfo[],
  requested: string | undefined,
  home = os.homedir(),
): string {
  if (databases.length === 0) {
    throw new ConfigError("No databases are configured in the Litestream configuration")
  }

  if (requested) {
    const resolved = path.resolve(home, expandHome(requested, home))
    const match = databases.find((database) => path.resolve(database.path) === resolved)
    if (!match) {
      throw new ConfigError(
        `Database ${resolved} is not configured for Litestream. Configured databases: ${databases.map((database) => database.path).join(", ")}`,
      )
    }
    return match.path
  }

  if (databases.length === 1) return databases[0]!.path

  const opencodeDatabase = path.resolve(home, ".local/share/opencode/opencode.db")
  const match = databases.find((database) => path.resolve(database.path) === opencodeDatabase)
  if (match) return match.path

  throw new ConfigError(
    `Multiple databases are configured for Litestream; set option "database" to one of: ${databases.map((database) => database.path).join(", ")}`,
  )
}

export class LitestreamClient {
  constructor(private readonly options: ResolvedOptions) {}

  private run(args: readonly string[], runOptions: RunOptions = {}): Promise<CommandResult> {
    const baseEnv = runOptions.baseEnv ?? process.env
    const env = buildChildEnv(this.options.envFileEnv, baseEnv)
    const timeoutMs = runOptions.timeoutMs ?? 15_000
    const options: Parameters<typeof execFileAsync>[2] = {
      env,
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      encoding: "utf8",
      windowsHide: true,
      ...(runOptions.signal ? { signal: runOptions.signal } : {}),
    }

    return execFileAsync(this.options.binary, [...args], options).then(
      ({ stdout, stderr }) => ({
        ok: true,
        exitCode: 0,
        signal: null,
        stdout: redactSecrets(stringifyOutput(stdout), env),
        stderr: redactSecrets(stringifyOutput(stderr), env),
      }),
      (error: unknown) => {
        const failure = error as {
          code?: number | string | null
          signal?: string | null
          killed?: boolean
          stdout?: unknown
          stderr?: unknown
          message?: string
        }
        const stderr = redactSecrets(stringifyOutput(failure.stderr), env)
        const stdout = redactSecrets(stringifyOutput(failure.stdout), env)
        const exitCode = typeof failure.code === "number" ? failure.code : null
        let message: string
        if (failure.code === "ENOENT") {
          message = `Litestream binary not found: ${this.options.binary}`
        } else if (failure.killed) {
          message = `Litestream command timed out after ${timeoutMs}ms`
        } else {
          const detail = stderr.trim() || redactSecrets(failure.message ?? "", env).trim()
          message = detail || "Litestream command failed"
        }
        return {
          ok: false,
          exitCode,
          signal: failure.signal ?? null,
          stdout,
          stderr,
          error: message,
        }
      },
    )
  }

  validate(runOptions: RunOptions = {}): Promise<CommandResult> {
    return this.run(["databases", "-config", this.options.configPath, "-json"], runOptions)
  }

  info(runOptions: RunOptions = {}): Promise<CommandResult> {
    return this.run(["info", "-socket", this.options.socketPath, "-json"], runOptions)
  }

  list(runOptions: RunOptions = {}): Promise<CommandResult> {
    return this.run(["list", "-socket", this.options.socketPath, "-json"], runOptions)
  }

  localStatus(runOptions: RunOptions = {}): Promise<CommandResult> {
    return this.run(["status", "-config", this.options.configPath, "-json"], runOptions)
  }

  async status(runOptions: RunOptions = {}): Promise<StatusResult> {
    const [info, list, local] = await Promise.all([
      this.info(runOptions),
      this.list(runOptions),
      this.localStatus(runOptions),
    ])
    return {
      ok: info.ok && list.ok && local.ok,
      info,
      list,
      local,
    }
  }

  sync(runOptions: RunOptions = {}): Promise<CommandResult> {
    if (!this.options.database) {
      return Promise.resolve({
        ok: false,
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: "",
        error: "No Litestream database path was resolved",
      })
    }
    return this.run(
      [
        "sync",
        "-socket",
        this.options.socketPath,
        "-wait",
        "-timeout",
        String(SYNC_WAIT_TIMEOUT_SECONDS),
        "-json",
        this.options.database,
      ],
      { timeoutMs: SYNC_COMMAND_TIMEOUT_MS, ...runOptions },
    )
  }
}
