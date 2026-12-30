# External mode (recommended)

In `external` mode, a process supervisor owns `litestream replicate`. The plugin never starts or stops Litestream; it only reads status and asks the running daemon to sync.

```text
launchd / systemd ──> litestream-wrapper.sh ──> litestream replicate
                                                   │
                                                   ├── SQLite WAL ──> bucket
                                                   └── control socket <── plugin tools
```

This keeps backup running while OpenCode reloads plugins, restarts, or crashes. It also avoids two replicators racing to own the same replica.

## Files

| File | Destination |
|---|---|
| [`examples/litestream.yml`](../examples/litestream.yml) | `~/.config/opencode/litestream/litestream.yml` |
| [`examples/env.example`](../examples/env.example) | `~/.config/opencode/litestream/env` |
| [`examples/launchd/litestream-wrapper.sh`](../examples/launchd/litestream-wrapper.sh) | `~/.config/opencode/litestream/litestream-wrapper.sh` |
| [`examples/launchd/local.opencode-litestream.plist`](../examples/launchd/local.opencode-litestream.plist) | `~/Library/LaunchAgents/local.opencode-litestream.plist` |

The wrapper:

1. Requires the Litestream binary, config file, and credential file.
2. Refuses an env file whose mode is not `600`.
3. Creates the state directory with mode `700`.
4. Loads the env file in its own process, then `exec`s `litestream replicate`.
5. Exits non-zero with a readable message if anything is missing; launchd records the error in `litestream.log` and retries after its throttle interval.

## Set up on macOS

### 1. Install Litestream v0.5.21

Download the archive for your Mac from the [v0.5.21 release](https://github.com/benbjohnson/litestream/releases/tag/v0.5.21), verify it against `checksums.txt`, and install the binary:

```sh
mkdir -p ~/.local/bin
install -m 755 ./litestream ~/.local/bin/litestream
~/.local/bin/litestream version
```

Do not copy an unverified binary. The examples assume `~/.local/bin/litestream`; edit the wrapper or plist if you install it elsewhere.

### 2. Install the config, env file, and wrapper

From the repository root:

```sh
mkdir -p \
  ~/.config/opencode/litestream \
  ~/.local/state/opencode-litestream \
  ~/Library/LaunchAgents

cp examples/litestream.yml ~/.config/opencode/litestream/litestream.yml
cp examples/env.example ~/.config/opencode/litestream/env
cp examples/launchd/litestream-wrapper.sh ~/.config/opencode/litestream/litestream-wrapper.sh

chmod 700 ~/.local/state/opencode-litestream
chmod 700 ~/.config/opencode/litestream/litestream-wrapper.sh
chmod 600 ~/.config/opencode/litestream/env
```

Edit `~/.config/opencode/litestream/env` with your real R2/S3 values and `~/.config/opencode/litestream/litestream.yml` with your bucket and database path. The env file is sourced by `/bin/sh` in the LaunchAgent wrapper, so use shell-compatible `KEY=VALUE` syntax. The plugin's `envFile` option uses a stricter parser; both accept plain `KEY=VALUE` lines and `#` comments.

Validate the configuration **without touching credentials in the shell** by letting the wrapper's env file be sourced:

```sh
(
  set -a
  . "$HOME/.config/opencode/litestream/env"
  set +a
  exec "$HOME/.local/bin/litestream" databases -config "$HOME/.config/opencode/litestream/litestream.yml"
)
```

This should print the configured `opencode.db` path and replica type. Do not paste command output containing credentials into an issue.

### 3. Install and load the LaunchAgent

Replace `YOUR_USERNAME` in the plist template with your macOS user name, lint it, and load it:

```sh
sed "s/YOUR_USERNAME/$(id -un)/g" \
  examples/launchd/local.opencode-litestream.plist \
  > ~/Library/LaunchAgents/local.opencode-litestream.plist

plutil -lint ~/Library/LaunchAgents/local.opencode-litestream.plist
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/local.opencode-litestream.plist
launchctl kickstart -k "gui/$(id -u)/local.opencode-litestream"
```

If `bootstrap` reports that the service is already loaded, unload it first with `bootout` (below), then run `bootstrap` again.

The plist uses `RunAtLoad` and `KeepAlive`, so launchd starts Litestream at login and restarts it if it exits. Logs go to:

```text
~/.local/state/opencode-litestream/litestream.log
```

### 4. Verify the daemon

```sh
SOCKET="$HOME/.local/state/opencode-litestream/litestream.sock"
~/.local/bin/litestream info -socket "$SOCKET"
~/.local/bin/litestream list -socket "$SOCKET"
~/.local/bin/litestream status -config "$HOME/.config/opencode/litestream/litestream.yml"
tail -n 50 ~/.local/state/opencode-litestream/litestream.log
```

Expected:

- `info` prints the Litestream version, PID, uptime, and database count.
- `list` shows the OpenCode database as `replicating`.
- `status` shows local txid and WAL information.
- The log shows `control socket listening`, `initialized db`, and `replicating to` without repeated errors.

### 5. Configure the plugin

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "github:ralphilius/opencode-litestream#v0.1.0",
      "options": {
        "mode": "external",
        "config": "~/.config/opencode/litestream/litestream.yml",
        "binary": "~/.local/bin/litestream",
        "socket": "~/.local/state/opencode-litestream/litestream.sock",
        "envFile": "~/.config/opencode/litestream/env"
      }
    }
  ]
}
```

`binary` and `envFile` are used for the plugin's own read-only Litestream CLI calls (`databases` and `status`). `socket` must match `socket.path` in `litestream.yml`.

Ask OpenCode to call `litestream_status`. A healthy result has `"ok": true`, `"mode": "external"`, `supervisor: null`, and successful `daemon.info`, `daemon.list`, and `local` results. Call `litestream_sync` to force and confirm an immediate upload:

```sh
~/.local/bin/litestream sync \
  -socket "$HOME/.local/state/opencode-litestream/litestream.sock" \
  -wait -json \
  "$HOME/.local/share/opencode/opencode.db"
```

## Lifecycle commands

```sh
# Show launchd state and last exit status
launchctl print "gui/$(id -u)/local.opencode-litestream"

# Restart Litestream (for example after editing litestream.yml or env)
launchctl kickstart -k "gui/$(id -u)/local.opencode-litestream"

# Stop and unload the LaunchAgent until the next bootstrap/login
launchctl bootout "gui/$(id -u)" ~/Library/LaunchAgents/local.opencode-litestream.plist

# Load it again
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/local.opencode-litestream.plist
```

`bootout` is also part of the restore procedure: stop OpenCode and Litestream before replacing the database. See [restore.md](restore.md).

## Other operating systems

The plugin does not depend on macOS. On Linux, run the same wrapper from a systemd service, for example with `ExecStart=/bin/sh /home/you/.config/opencode/litestream/litestream-wrapper.sh` and `Environment=HOME=/home/you`. Any supervisor that restarts a long-running `litestream replicate -config ...` process works, as long as:

- the environment includes the credential variables from `env`;
- the process has write access to the database directory and Litestream state directory;
- the control socket path matches the plugin's `socket` option and is writable by both processes;
- the service restarts on failure.

## Troubleshooting

| Symptom | Check |
|---|---|
| `litestream_status` has `ok: false` and `daemon.info` mentions a socket connection error | Is Litestream running? Does `socket.enabled: true` exist at the top level of `litestream.yml`? Do the plugin's `socket` option and `socket.path` resolve to the same absolute path? |
| Litestream log says `failed to start control server` or `invalid argument` | The socket path is too long for a Unix socket. Use a shorter path (for example `/tmp/opencode-litestream-501.sock`) in **both** `litestream.yml` and the plugin's `socket` option. |
| LaunchAgent keeps restarting and log says `Credential env file must have mode 600` | Run `chmod 600 ~/.config/opencode/litestream/env`. |
| LaunchAgent log says binary/config missing | The plist `HOME` or wrapper defaults do not match your layout. Use absolute paths in the plist and wrapper, or install files at the documented locations. |
| `launchctl bootstrap` fails | Run `plutil -lint` on the installed plist and check `launchctl print "gui/$(id -u)/local.opencode-litestream"`. Unload an existing copy with `bootout` before reloading. |
| Sync fails but status is healthy | Confirm `database` resolves to the configured `opencode.db` path. If your config lists several databases, set the plugin's `database` option explicitly. |
| Bucket uploads fail with access or bucket errors | Verify the R2/S3 token has object read/write permission on the exact bucket, the bucket exists, the endpoint/account ID and region (`auto` for R2) are correct, and the daemon was restarted after editing `env` or `litestream.yml`. |

Remember that Litestream backups are not client-side encrypted; see [SECURITY.md](../SECURITY.md) for bucket and credential requirements before storing production data.
