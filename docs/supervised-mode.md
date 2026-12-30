# Supervised mode

In `supervised` mode, the plugin spawns and manages `litestream replicate` from its `setup(ctx)` lifecycle. Use this when you do not have a service manager, or for a self-contained setup.

> [!NOTE]
> `supervised` mode is less reliable than [`external` mode](external-mode.md) for production. Backup follows OpenCode's lifecycle: while OpenCode is stopped, Litestream is stopped, so local WAL files can grow and recent commits are not uploaded until OpenCode starts again. A hard crash of OpenCode can also leave a Litestream child running. Prefer `external` mode with launchd/systemd when possible.

## How it works

On plugin setup:

1. Validate options and the env file (must be mode `600`).
2. Run `litestream databases -config <config> -json` to validate the config and resolve the target database.
3. Create the socket directory and acquire an exclusive lock file using an atomic hard-link operation.
4. Spawn `litestream replicate -config <config>` with the env file applied only to the child environment.
5. Record the child PID in the lock file.
6. Register `litestream_status` and `litestream_sync`.

If the child exits unexpectedly, the supervisor logs the exit (redacting secret values), waits according to a capped backoff schedule (`1s`, `2s`, `5s`, `10s`, then `30s` for subsequent retries), and spawns it again. On plugin cleanup (OpenCode shutdown/reload), it sends `SIGTERM`, waits up to 10 seconds, sends `SIGKILL` if needed, removes the lock if it still owns it, and disposes the tools.

## Setup

### 1. Install Litestream and configuration

Follow steps 1–2 of the [README](../README.md#installation) to install Litestream v0.5.21 and create:

- `~/.config/opencode/litestream/litestream.yml` with the control socket enabled:

  ```yaml
  socket:
    enabled: true
    path: ${HOME}/.local/state/opencode-litestream/litestream.sock
    permissions: 0600
  ```

- `~/.config/opencode/litestream/env` (mode `600`) with bucket credentials.

Do **not** install the LaunchAgent when using supervised mode. Only one Litestream daemon should manage a database/replica pair.

### 2. Configure the plugin

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "github:ralphilius/opencode-litestream#v0.1.0",
      "options": {
        "mode": "supervised",
        "config": "~/.config/opencode/litestream/litestream.yml",
        "binary": "~/.local/bin/litestream",
        "socket": "~/.local/state/opencode-litestream/litestream.sock",
        "envFile": "~/.config/opencode/litestream/env"
      }
    }
  ]
}
```

An equivalent snippet is in [`examples/supervised/opencode.jsonc`](../examples/supervised/opencode.jsonc). Restart or reload OpenCode after adding the plugin or changing its options. Server logs are prefixed with `[opencode-litestream]`.

### 3. Verify

Ask OpenCode to call `litestream_status`. In supervised mode the payload includes a `supervisor` object:

```json
{
  "ok": true,
  "mode": "supervised",
  "supervisor": {
    "state": "running",
    "pid": 12345,
    "restarts": 0,
    "lastExit": null,
    "lastRestartDelayMs": null,
    "lastError": null,
    "lockFile": "/Users/you/.local/state/opencode-litestream/supervisor.lock",
    "externalOwner": null
  }
}
```

`litestream_sync` and `litestream_status` use the control socket just like external mode. The daemon may take a moment to create the socket after OpenCode starts; a status call immediately after startup can transiently report a socket connection error until it is listening.

Setup failures (missing binary, invalid config, permissive env file, socket path too long) are logged and returned by the tools as JSON errors. They do not prevent OpenCode from starting, and no supervisor or lock is left behind.

## Single-instance and orphan handling

The lock prevents duplicate replicators in the common cases:

- **Two plugin instances in the same OpenCode process** share one supervisor and one child process (reference-counted). The last cleanup stops Litestream.
- **A second OpenCode process using the same lock file** sees a live owner and reports `supervisor.state: "external"`; it does not spawn another Litestream. Its tools still work against the existing daemon's control socket.
- **A stale lock from a crashed OpenCode process with no surviving child** is replaced.
- **A stale lock whose recorded Litestream child PID is still alive** is kept. The plugin reports `external` with `externalOwner` and does not spawn a duplicate. This covers an OpenCode `SIGKILL`/hard crash that orphaned Litestream. Stop the orphan explicitly before expecting supervised ownership again:

  ```sh
  # Use the childPid shown in supervisor.externalOwner from litestream_status.
  kill -TERM <child-pid>
  # Restart OpenCode or reload the plugin so it can acquire the lock.
  ```

  Litestream shuts down gracefully on `SIGTERM` and attempts a final sync.

Limitations:

- The lock is a local file. Do not share `lockFile` across machines or point it at network storage.
- Manual deletion of the lock while a daemon is running bypasses the guard. Do not remove it by hand.
- The plugin cannot supervise OpenCode's own exit if the process is killed with `SIGKILL`; the orphan detection above only prevents a duplicate on the next start.
- If `socket.enabled` is false, status/sync tools cannot reach the daemon. Keep the control socket enabled in supervised mode.
- Do not run a LaunchAgent/systemd Litestream service alongside supervised mode for the same database and replica.

## When to choose external mode instead

Choose [external mode](external-mode.md) if you need backup while OpenCode is closed, automatic restart independent of OpenCode, or stronger isolation between the database replicator and a frequently reloaded plugin process.
