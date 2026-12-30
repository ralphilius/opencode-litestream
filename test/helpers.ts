import { once } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import type { Logger } from "../src/supervisor.js"

export function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

export function writeExecutable(file: string, contents: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, contents, { mode: 0o755 })
  fs.chmodSync(file, 0o755)
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function waitFor(
  predicate: () => boolean,
  options: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 5_000
  const intervalMs = options.intervalMs ?? 25
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(intervalMs)
  }
  throw new Error(`Timed out waiting for ${options.label ?? "condition"}`)
}

export async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" })
  const pid = child.pid
  if (!pid) throw new Error("Failed to spawn helper process")
  await once(child, "exit")
  return pid
}

export function testLogger(): Logger & { lines: string[] } {
  const lines: string[] = []
  const add = (level: string, message: string) => lines.push(`${level}: ${message}`)
  return {
    lines,
    info: (message) => add("info", message),
    warn: (message) => add("warn", message),
    error: (message) => add("error", message),
    debug: (message) => add("debug", message),
  }
}

export interface RegisteredTool {
  name: string
  execute(input: unknown, context: { signal: AbortSignal }): Promise<{ content?: unknown; metadata?: Record<string, unknown> }>
}

export function createFakeContext(options: Record<string, unknown>) {
  const tools = new Map<string, RegisteredTool>()
  let disposed = false
  const context = {
    options,
    tool: {
      async transform(callback: (editor: unknown) => void) {
        callback({
          add(tool: RegisteredTool) {
            tools.set(tool.name, tool)
          },
          list() {
            return [...tools.values()]
          },
          get(id: string) {
            return tools.get(id)
          },
          update() {},
          remove(id: string) {
            tools.delete(id)
          },
          namespace() {},
        })
        return {
          async dispose() {
            disposed = true
          },
        }
      },
    },
  }
  return { context, tools, isDisposed: () => disposed }
}

export const fakeLitestreamScript = `#!/bin/sh
if [ -n "$FAKE_STATE" ]; then
  echo "$*" >> "$FAKE_STATE/arguments"
fi
case "$1" in
  replicate)
    if [ -n "$FAKE_REPLICATE_MARKER" ]; then
      echo "replicate" >> "$FAKE_REPLICATE_MARKER"
    fi
    if [ -n "$FAKE_STATE" ]; then
      echo "pid=$$" >> "$FAKE_STATE/launches"
      trap 'echo "term" >> "$FAKE_STATE/terms"; exit 0' TERM INT
      if [ -f "$FAKE_STATE/crash-once" ]; then
        rm -f "$FAKE_STATE/crash-once"
        echo "level=ERROR msg=fake-crash secret=$FAKE_SECRET" >&2
        sleep 0.1
        exit 7
      fi
      echo "level=INFO msg=fake-litestream-started pid=$$ secret=$FAKE_SECRET" >&2
      while true; do sleep 0.1; done
    fi
    exit 0
    ;;
  databases)
    if [ "$FAKE_FAIL_DATABASES" = "1" ]; then
      echo "config parse error" >&2
      exit 1
    fi
    if [ -n "$FAKE_DATABASES_JSON" ]; then
      printf '%s\\n' "$FAKE_DATABASES_JSON"
    else
      echo '[{"path":"/work/opencode.db","replica":"file"}]'
    fi
    exit 0
    ;;
  info)
    echo "{\\"version\\":\\"0.5.21\\",\\"pid\\":12345,\\"database_count\\":1,\\"note\\":\\"secret=$FAKE_SECRET\\"}"
    exit 0
    ;;
  list)
    echo "{\\"databases\\":[{\\"path\\":\\"/work/opencode.db\\",\\"status\\":\\"replicating\\"}]}"
    exit 0
    ;;
  status)
    echo "[{\\"database\\":\\"/work/opencode.db\\",\\"status\\":\\"ok\\",\\"local_txid\\":\\"1\\",\\"wal_size\\":\\"4 kB\\"}]"
    exit 0
    ;;
  sync)
    echo "{\\"db_path\\":\\"/work/opencode.db\\",\\"txid\\":2,\\"replica_txid\\":2,\\"duration_ms\\":3,\\"note\\":\\"secret=$FAKE_SECRET\\"}"
    exit 0
    ;;
  *)
    echo "unexpected fake litestream command: $1" >&2
    exit 2
    ;;
esac
`
