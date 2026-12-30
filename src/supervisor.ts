import { spawn, type ChildProcess } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { buildChildEnv, redactSecrets } from "./litestream.js"

export interface Logger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
  debug?(message: string): void
}

export type SupervisorState = "starting" | "running" | "backoff" | "external" | "stopping" | "stopped"

export interface LockOwner {
  readonly pid: number
  readonly hostname: string
  readonly startedAt: string
  readonly configPath: string
  readonly token: string
  readonly childPid?: number
}

export interface LockResult {
  readonly acquired: boolean
  readonly owner?: LockOwner
}

export interface SupervisorExit {
  readonly code: number | null
  readonly signal: string | null
  readonly error?: string
  readonly at: string
}

export interface SupervisorSnapshot {
  readonly state: SupervisorState
  readonly pid: number | null
  readonly restarts: number
  readonly lastExit: SupervisorExit | null
  readonly lastRestartDelayMs: number | null
  readonly lastError: string | null
  readonly lockFile: string
  readonly externalOwner: LockOwner | null
}

export interface SupervisorOptions {
  readonly configPath: string
  readonly binary: string
  readonly lockFile: string
  readonly envFileEnv: Readonly<Record<string, string>>
  readonly logger: Logger
  readonly backoffMs?: readonly number[]
  readonly stopTimeoutMs?: number
  readonly baseEnv?: NodeJS.ProcessEnv
}

const DEFAULT_BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const
const DEFAULT_STOP_TIMEOUT_MS = 10_000

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

export function readLock(lockFile: string): LockOwner | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockFile, "utf8")) as Partial<LockOwner>
    if (
      typeof parsed.pid !== "number" ||
      typeof parsed.hostname !== "string" ||
      typeof parsed.startedAt !== "string" ||
      typeof parsed.configPath !== "string" ||
      typeof parsed.token !== "string" ||
      (parsed.childPid !== undefined && typeof parsed.childPid !== "number")
    ) {
      return null
    }
    return parsed as LockOwner
  } catch {
    return null
  }
}

function updateLockChildPid(lockFile: string, token: string, childPid: number): void {
  const current = readLock(lockFile)
  if (!current || current.token !== token) return
  const updated: LockOwner = { ...current, childPid }
  const tempFile = `${lockFile}.${process.pid}.${token}.update.tmp`
  fs.writeFileSync(tempFile, JSON.stringify(updated), { mode: 0o600 })
  try {
    fs.renameSync(tempFile, lockFile)
  } catch (error) {
    try {
      fs.unlinkSync(tempFile)
    } catch {
      // Best-effort cleanup of the temp file.
    }
    throw error
  }
}

export function acquireLock(lockFile: string, configPath: string): LockResult {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true })
  const owner: LockOwner = {
    pid: process.pid,
    hostname: os.hostname(),
    startedAt: new Date().toISOString(),
    configPath,
    token: crypto.randomUUID(),
  }
  const payload = JSON.stringify(owner)

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const tempFile = `${lockFile}.${process.pid}.${owner.token}.tmp`
    fs.writeFileSync(tempFile, payload, { mode: 0o600 })
    try {
      fs.linkSync(tempFile, lockFile)
      return { acquired: true, owner }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      const existing = readLock(lockFile)
      if (
        existing &&
        (isProcessAlive(existing.pid) || (existing.childPid !== undefined && isProcessAlive(existing.childPid)))
      ) {
        return { acquired: false, owner: existing }
      }
      // The lock is malformed or its owner is gone. Remove it and retry the atomic link.
      try {
        fs.unlinkSync(lockFile)
      } catch (unlinkError) {
        if ((unlinkError as NodeJS.ErrnoException).code !== "ENOENT") throw unlinkError
      }
    } finally {
      try {
        fs.unlinkSync(tempFile)
      } catch {
        // The temp file is best-effort cleanup only.
      }
    }
  }

  const ownerAfterRetries = readLock(lockFile)
  return ownerAfterRetries ? { acquired: false, owner: ownerAfterRetries } : { acquired: false }
}

export function releaseLock(lockFile: string, token: string): void {
  const current = readLock(lockFile)
  if (!current || current.token !== token) return
  try {
    fs.unlinkSync(lockFile)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}

export class LitestreamSupervisor {
  private state: SupervisorState = "stopped"
  private child: ChildProcess | undefined
  private childPid: number | undefined
  private restarts = 0
  private lastExit: SupervisorExit | null = null
  private lastRestartDelayMs: number | null = null
  private lastError: string | null = null
  private externalOwner: LockOwner | null = null
  private lockToken: string | undefined
  private backoffTimer: NodeJS.Timeout | undefined
  private started = false
  private stopping = false

  constructor(private readonly options: SupervisorOptions) {}

  private environment(): NodeJS.ProcessEnv {
    return buildChildEnv(this.options.envFileEnv, this.options.baseEnv ?? process.env)
  }

  start(): void {
    if (this.started) return
    this.started = true
    this.stopping = false

    const lock = acquireLock(this.options.lockFile, this.options.configPath)
    if (!lock.acquired) {
      this.state = "external"
      this.externalOwner = lock.owner ?? null
      let detail = "another owner"
      if (lock.owner) {
        if (!isProcessAlive(lock.owner.pid) && lock.owner.childPid !== undefined) {
          detail = `orphaned Litestream pid ${lock.owner.childPid} from previous plugin pid ${lock.owner.pid}`
        } else {
          detail = `pid ${lock.owner.pid}`
        }
      }
      this.options.logger.warn(
        `Litestream is already managed (${detail}); supervised mode is monitoring only and will not spawn a duplicate`,
      )
      return
    }

    this.lockToken = lock.owner?.token
    this.state = "starting"
    this.spawnChild()
  }

  private spawnChild(): void {
    if (this.stopping) return
    this.state = "starting"
    this.lastError = null

    let child: ChildProcess
    try {
      child = spawn(this.options.binary, ["replicate", "-config", this.options.configPath], {
        env: this.environment(),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      })
    } catch (error) {
      this.recordFailure(null, null, error instanceof Error ? error.message : String(error))
      return
    }

    this.child = child
    this.childPid = child.pid
    if (child.pid !== undefined && this.lockToken) {
      try {
        updateLockChildPid(this.options.lockFile, this.lockToken, child.pid)
      } catch (error) {
        this.options.logger.warn(
          `Unable to record supervised Litestream pid in ${this.options.lockFile}: ${redactSecrets(error instanceof Error ? error.message : String(error), this.environment())}`,
        )
      }
    }
    let settled = false

    const settle = (exit: SupervisorExit) => {
      if (settled) return
      settled = true
      if (this.child !== child) return
      this.child = undefined
      this.childPid = undefined
      this.lastExit = exit
      if (this.stopping) {
        this.state = "stopped"
        return
      }
      if (exit.error) this.lastError = exit.error
      this.options.logger.error(
        `Litestream exited unexpectedly (code=${exit.code ?? "null"}, signal=${exit.signal ?? "null"})`,
      )
      this.scheduleRestart()
    }

    child.once("spawn", () => {
      if (this.child !== child || this.stopping) return
      this.state = "running"
      this.options.logger.info(`Litestream started (pid ${child.pid ?? "unknown"})`)
    })
    child.once("error", (error) => {
      const message = redactSecrets(error.message, this.environment())
      settle({ code: null, signal: null, error: message, at: new Date().toISOString() })
    })
    child.once("exit", (code, signal) => {
      settle({ code, signal, at: new Date().toISOString() })
    })

    this.forwardLines(child.stdout, "info")
    this.forwardLines(child.stderr, "warn")
  }

  private forwardLines(stream: NodeJS.ReadableStream | null, fallback: "info" | "warn"): void {
    if (!stream) return
    let buffered = ""
    stream.setEncoding("utf8")
    stream.on("data", (chunk: string) => {
      buffered += chunk
      let newline = buffered.indexOf("\n")
      while (newline >= 0) {
        const line = buffered.slice(0, newline).trimEnd()
        buffered = buffered.slice(newline + 1)
        if (line) this.logLine(line, fallback)
        newline = buffered.indexOf("\n")
      }
      if (buffered.length > 16_384) {
        this.logLine(buffered, fallback)
        buffered = ""
      }
    })
    stream.on("end", () => {
      const line = buffered.trim()
      if (line) this.logLine(line, fallback)
      buffered = ""
    })
  }

  private logLine(line: string, fallback: "info" | "warn"): void {
    const text = redactSecrets(line, this.environment())
    if (text.includes("level=ERROR")) this.options.logger.error(`litestream: ${text}`)
    else if (text.includes("level=WARN")) this.options.logger.warn(`litestream: ${text}`)
    else this.options.logger[fallback](`litestream: ${text}`)
  }

  private recordFailure(code: number | null, signal: string | null, error: string): void {
    this.lastExit = { code, signal, error, at: new Date().toISOString() }
    this.lastError = error
    if (this.stopping) {
      this.state = "stopped"
      return
    }
    this.options.logger.error(`Unable to start Litestream: ${error}`)
    this.scheduleRestart()
  }

  private scheduleRestart(): void {
    const delays = this.options.backoffMs?.length ? this.options.backoffMs : DEFAULT_BACKOFF_MS
    const delay = delays[Math.min(this.restarts, delays.length - 1)] ?? DEFAULT_BACKOFF_MS[0]
    this.restarts += 1
    this.lastRestartDelayMs = delay
    this.state = "backoff"
    this.options.logger.warn(`Restarting Litestream in ${delay}ms (attempt ${this.restarts})`)
    this.backoffTimer = setTimeout(() => {
      this.backoffTimer = undefined
      if (!this.stopping) this.spawnChild()
    }, delay)
  }

  async stop(): Promise<void> {
    if (!this.started) return
    this.stopping = true
    if (this.backoffTimer) {
      clearTimeout(this.backoffTimer)
      this.backoffTimer = undefined
    }

    const child = this.child
    if (child && child.exitCode === null && child.signalCode === null) {
      this.state = "stopping"
      await new Promise<void>((resolve) => {
        let done = false
        let killTimer: NodeJS.Timeout | undefined
        let forceTimer: NodeJS.Timeout | undefined
        const finish = () => {
          if (done) return
          done = true
          if (killTimer) clearTimeout(killTimer)
          if (forceTimer) clearTimeout(forceTimer)
          resolve()
        }
        child.once("exit", finish)
        child.once("error", finish)
        const graceMs = this.options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL")
          } catch {
            // The process may have exited between the check and the signal.
          }
          forceTimer = setTimeout(finish, 1_000)
        }, graceMs)
        try {
          child.kill("SIGTERM")
        } catch {
          finish()
        }
      })
    }

    if (this.lockToken) {
      releaseLock(this.options.lockFile, this.lockToken)
      this.lockToken = undefined
    }
    this.state = "stopped"
    this.started = false
    this.stopping = false
  }

  snapshot(): SupervisorSnapshot {
    return {
      state: this.state,
      pid: this.childPid ?? null,
      restarts: this.restarts,
      lastExit: this.lastExit,
      lastRestartDelayMs: this.lastRestartDelayMs,
      lastError: this.lastError,
      lockFile: this.options.lockFile,
      externalOwner: this.externalOwner,
    }
  }
}

interface SharedSupervisor {
  readonly supervisor: LitestreamSupervisor
  refs: number
}

const supervisors = new Map<string, SharedSupervisor>()

export interface SupervisorLease {
  readonly supervisor: LitestreamSupervisor
  release(): Promise<void>
}

export function acquireSupervisor(options: SupervisorOptions): SupervisorLease {
  const key = [options.lockFile, options.configPath, options.binary].join("\0")
  let entry = supervisors.get(key)
  if (!entry) {
    const supervisor = new LitestreamSupervisor(options)
    entry = { supervisor, refs: 0 }
    supervisors.set(key, entry)
    supervisor.start()
  }
  entry.refs += 1

  let released = false
  return {
    supervisor: entry.supervisor,
    async release() {
      if (released) return
      released = true
      const current = supervisors.get(key)
      if (!current) return
      current.refs -= 1
      if (current.refs > 0) return
      supervisors.delete(key)
      await current.supervisor.stop()
    },
  }
}
