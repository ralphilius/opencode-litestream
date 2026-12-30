import fs from "node:fs"
import path from "node:path"
import { Plugin } from "@opencode/plugin"
import { ConfigError, resolveOptions, type Mode, type ResolvedOptions } from "./config.js"
import { LitestreamClient, parseDatabases, selectDatabasePath, type CommandResult, type StatusResult } from "./litestream.js"
import { acquireSupervisor, type Logger, type SupervisorLease, type SupervisorSnapshot } from "./supervisor.js"

const PREFIX = "[opencode-litestream]"
const logger: Logger = {
  info: (message) => console.info(`${PREFIX} ${message}`),
  warn: (message) => console.warn(`${PREFIX} ${message}`),
  error: (message) => console.error(`${PREFIX} ${message}`),
  debug: (message) => console.debug(`${PREFIX} ${message}`),
}

interface ReadyState {
  readonly resolved: ResolvedOptions
  readonly client: LitestreamClient
  readonly databasePath: string
  readonly lease?: SupervisorLease
}

interface StatusPayload {
  readonly ok: boolean
  readonly mode: Mode | null
  readonly configPath: string | null
  readonly binary: string | null
  readonly socketPath: string | null
  readonly databasePath: string | null
  readonly supervisor: SupervisorSnapshot | null
  readonly daemon: {
    readonly info: CommandResult
    readonly list: CommandResult
  } | null
  readonly local: CommandResult | null
  readonly error?: string
}

interface SyncPayload {
  readonly ok: boolean
  readonly mode: Mode | null
  readonly databasePath: string | null
  readonly socketPath: string | null
  readonly result: CommandResult | null
  readonly error?: string
}

async function ensureConfigFile(resolved: ResolvedOptions): Promise<void> {
  try {
    const stats = await fs.promises.stat(resolved.configPath)
    if (!stats.isFile()) throw new Error("not a regular file")
  } catch {
    throw new ConfigError(`Litestream config not found or unreadable: ${resolved.configPath}`)
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function failedStatus(resolved: ResolvedOptions | undefined, error: string): StatusPayload {
  return {
    ok: false,
    mode: resolved?.mode ?? null,
    configPath: resolved?.configPath ?? null,
    binary: resolved?.binary ?? null,
    socketPath: resolved?.socketPath ?? null,
    databasePath: resolved?.database ?? null,
    supervisor: null,
    daemon: null,
    local: null,
    error,
  }
}

function failedSync(resolved: ResolvedOptions | undefined, error: string): SyncPayload {
  return {
    ok: false,
    mode: resolved?.mode ?? null,
    databasePath: resolved?.database ?? null,
    socketPath: resolved?.socketPath ?? null,
    result: null,
    error,
  }
}

export default Plugin.define({
  id: "opencode-litestream",
  async setup(ctx) {
    let resolved: ResolvedOptions | undefined
    let ready: ReadyState | undefined
    let lease: SupervisorLease | undefined
    let startupError: string | undefined

    try {
      resolved = resolveOptions((ctx.options ?? {}) as Readonly<Record<string, unknown>>)
      await ensureConfigFile(resolved)

      const baseClient = new LitestreamClient(resolved)
      const validation = await baseClient.validate()
      if (!validation.ok) {
        throw new ConfigError(`Litestream configuration validation failed: ${validation.error ?? "unknown error"}`)
      }

      const databases = parseDatabases(validation.stdout)
      const databasePath = selectDatabasePath(databases, resolved.database)
      const withDatabase: ResolvedOptions = { ...resolved, database: databasePath }
      const client = new LitestreamClient(withDatabase)

      if (withDatabase.mode === "supervised") {
        await fs.promises.mkdir(path.dirname(withDatabase.socketPath), { recursive: true, mode: 0o700 })
        lease = acquireSupervisor({
          configPath: withDatabase.configPath,
          binary: withDatabase.binary,
          lockFile: withDatabase.lockFile,
          envFileEnv: withDatabase.envFileEnv,
          logger,
        })
      }

      resolved = withDatabase
      ready = {
        resolved: withDatabase,
        client,
        databasePath,
        ...(lease ? { lease } : {}),
      }
      logger.info(`Loaded in ${withDatabase.mode} mode for ${databasePath}`)
    } catch (error) {
      startupError = errorMessage(error)
      if (lease) {
        await lease.release()
        lease = undefined
      }
      logger.error(`Setup failed: ${startupError}`)
    }

    let registration: { dispose(): Promise<void> } | undefined
    try {
      registration = await ctx.tool.transform((editor) => {
        editor.add({
          name: "litestream_status",
          description:
            "Show Litestream daemon status from its control socket and local replication status for the configured OpenCode SQLite database. Read-only.",
          input: {
            type: "object",
            properties: {},
            additionalProperties: false,
          },
          options: { codemode: true },
          execute: async (_input, context) => {
            if (!ready) {
              const payload = failedStatus(resolved, startupError ?? "opencode-litestream is not configured")
              return {
                content: JSON.stringify(payload, null, 2),
                metadata: { ok: false, mode: payload.mode },
              }
            }

            const status: StatusResult = await ready.client.status(
              context?.signal ? { signal: context.signal } : {},
            )
            const payload: StatusPayload = {
              ok: status.ok,
              mode: ready.resolved.mode,
              configPath: ready.resolved.configPath,
              binary: ready.resolved.binary,
              socketPath: ready.resolved.socketPath,
              databasePath: ready.databasePath,
              supervisor: ready.lease ? ready.lease.supervisor.snapshot() : null,
              daemon: { info: status.info, list: status.list },
              local: status.local,
            }
            return {
              content: JSON.stringify(payload, null, 2),
              metadata: { ok: payload.ok, mode: payload.mode },
            }
          },
        })

        editor.add({
          name: "litestream_sync",
          description:
            "Ask the running Litestream daemon to sync the configured OpenCode SQLite database to its replica immediately, waiting up to 30 seconds for remote confirmation.",
          input: {
            type: "object",
            properties: {},
            additionalProperties: false,
          },
          options: { codemode: true },
          execute: async (_input, context) => {
            if (!ready) {
              const payload = failedSync(resolved, startupError ?? "opencode-litestream is not configured")
              return {
                content: JSON.stringify(payload, null, 2),
                metadata: { ok: false, mode: payload.mode },
              }
            }

            const result = await ready.client.sync(context?.signal ? { signal: context.signal } : {})
            const payload: SyncPayload = {
              ok: result.ok,
              mode: ready.resolved.mode,
              databasePath: ready.databasePath,
              socketPath: ready.resolved.socketPath,
              result,
            }
            return {
              content: JSON.stringify(payload, null, 2),
              metadata: { ok: payload.ok, mode: payload.mode },
            }
          },
        })
      })
    } catch (error) {
      if (lease) await lease.release()
      throw error
    }

    return async () => {
      if (lease) await lease.release()
      await registration.dispose()
    }
  },
})
