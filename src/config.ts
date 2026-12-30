import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export type Mode = "external" | "supervised"

export interface ResolvedOptions {
  readonly mode: Mode
  readonly configPath: string
  readonly binary: string
  readonly socketPath: string
  readonly database?: string
  readonly envFile?: string
  readonly lockFile: string
  readonly envFileEnv: Readonly<Record<string, string>>
}

export const DEFAULT_CONFIG_PATH = "~/.config/opencode/litestream/litestream.yml"
export const DEFAULT_STATE_DIR = "~/.local/state/opencode-litestream"
export const DEFAULT_SOCKET_PATH = `${DEFAULT_STATE_DIR}/litestream.sock`
export const DEFAULT_LOCK_PATH = `${DEFAULT_STATE_DIR}/supervisor.lock`

export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ConfigError"
  }
}

export function expandHome(value: string, home = os.homedir()): string {
  if (value === "~") return home
  if (value.startsWith("~/")) return path.join(home, value.slice(2))
  return value
}

function readStringOption(options: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = options[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== "string") throw new ConfigError(`Option "${key}" must be a string`)
  const trimmed = value.trim()
  if (!trimmed) throw new ConfigError(`Option "${key}" must not be empty`)
  return trimmed
}

function parseMode(options: Readonly<Record<string, unknown>>): Mode {
  const raw = options.mode
  if (raw === undefined || raw === null) return "external"
  if (raw !== "external" && raw !== "supervised") {
    throw new ConfigError('Option "mode" must be either "external" or "supervised"')
  }
  return raw
}

export function parseEnvFile(contents: string): Record<string, string> {
  const result: Record<string, string> = {}
  const lines = contents.replace(/^\uFEFF/, "").split(/\r?\n/)

  for (let index = 0; index < lines.length; index += 1) {
    let line = lines[index]?.trim() ?? ""
    if (!line || line.startsWith("#")) continue
    if (line.startsWith("export ")) line = line.slice("export ".length).trim()

    const equals = line.indexOf("=")
    if (equals <= 0) throw new ConfigError(`Invalid env file line ${index + 1}: expected KEY=VALUE`)

    const key = line.slice(0, equals).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new ConfigError(`Invalid env file key on line ${index + 1}`)
    }

    const rawValue = line.slice(equals + 1).trim()
    let value: string
    const quote = rawValue[0]
    let closingQuote = -1
    if (quote === '"' || quote === "'") {
      for (let position = 1; position < rawValue.length; position += 1) {
        const character = rawValue[position]
        if (quote === '"' && character === "\\") {
          position += 1
          continue
        }
        if (character === quote) {
          closingQuote = position
          break
        }
      }
    }

    if (closingQuote > 0) {
      const trailing = rawValue.slice(closingQuote + 1).trim()
      if (trailing && !trailing.startsWith("#")) {
        throw new ConfigError(`Invalid env file line ${index + 1}: unexpected text after closing quote`)
      }
      const inner = rawValue.slice(1, closingQuote)
      value =
        quote === '"'
          ? inner.replace(/\\(["\\nrt])/g, (_match, escaped: string) => {
              if (escaped === "n") return "\n"
              if (escaped === "r") return "\r"
              if (escaped === "t") return "\t"
              return escaped
            })
          : inner
    } else if (quote === '"' || quote === "'") {
      throw new ConfigError(`Invalid env file line ${index + 1}: unterminated quoted value`)
    } else {
      // Unquoted values may end with a whitespace-separated comment.
      value = rawValue.replace(/\s+#.*$/, "").trim()
    }

    result[key] = value
  }

  return result
}

export interface ResolveDependencies {
  readonly home?: string
  readonly platform?: NodeJS.Platform
  readonly fs?: Pick<typeof fs, "statSync" | "readFileSync">
}

export function loadEnvFile(filePath: string, deps: ResolveDependencies = {}): Record<string, string> {
  const fileSystem = deps.fs ?? fs
  const platform = deps.platform ?? process.platform

  let stats: fs.Stats
  try {
    stats = fileSystem.statSync(filePath)
  } catch {
    throw new ConfigError(`Env file not found or unreadable: ${filePath}`)
  }
  if (!stats.isFile()) throw new ConfigError(`Env file is not a regular file: ${filePath}`)

  if (platform !== "win32" && (stats.mode & 0o077) !== 0) {
    const mode = (stats.mode & 0o777).toString(8).padStart(3, "0")
    throw new ConfigError(`Env file ${filePath} is accessible by group or others (mode ${mode}); run: chmod 600 ${filePath}`)
  }

  let contents: string
  try {
    contents = fileSystem.readFileSync(filePath, "utf8")
  } catch {
    throw new ConfigError(`Unable to read env file: ${filePath}`)
  }
  return parseEnvFile(contents)
}

export function resolveOptions(options: Readonly<Record<string, unknown>>, deps: ResolveDependencies = {}): ResolvedOptions {
  const home = deps.home ?? os.homedir()
  const platform = deps.platform ?? process.platform
  const mode = parseMode(options)

  const configRaw = readStringOption(options, "config") ?? DEFAULT_CONFIG_PATH
  const binaryRaw = readStringOption(options, "binary") ?? "litestream"
  const socketRaw = readStringOption(options, "socket") ?? DEFAULT_SOCKET_PATH
  const databaseRaw = readStringOption(options, "database")
  const envFileRaw = readStringOption(options, "envFile")
  const lockRaw = readStringOption(options, "lockFile") ?? DEFAULT_LOCK_PATH

  const configPath = path.resolve(home, expandHome(configRaw, home))
  const binary = binaryRaw.includes("/") || binaryRaw.startsWith("~") ? path.resolve(home, expandHome(binaryRaw, home)) : binaryRaw
  const socketPath = path.resolve(home, expandHome(socketRaw, home))
  if (platform !== "win32" && Buffer.byteLength(socketPath) > 100) {
    throw new ConfigError(
      `Control socket path is too long for a Unix socket (${Buffer.byteLength(socketPath)} bytes): ${socketPath}. Set the "socket" option to a shorter path, such as /tmp/opencode-litestream-${typeof process.getuid === "function" ? process.getuid() : "user"}.sock, and use the same path in litestream.yml.`,
    )
  }
  const database = databaseRaw ? path.resolve(home, expandHome(databaseRaw, home)) : undefined
  const lockFile = path.resolve(home, expandHome(lockRaw, home))

  const envFile = envFileRaw ? path.resolve(home, expandHome(envFileRaw, home)) : undefined
  const envFileEnv = envFile ? loadEnvFile(envFile, deps) : {}

  const resolved: ResolvedOptions = {
    mode,
    configPath,
    binary,
    socketPath,
    lockFile,
    envFileEnv,
    ...(database ? { database } : {}),
    ...(envFile ? { envFile } : {}),
  }
  return resolved
}
