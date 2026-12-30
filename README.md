# opencode-litestream

An [OpenCode](https://opencode.ai) server plugin for continuously replicating OpenCode's SQLite database (`opencode.db`) with [Litestream](https://litestream.io), exposing replication status, and requesting an immediate sync.

The plugin has two wiring modes:

| Mode | Who owns `litestream replicate` | Recommended for | Plugin behavior |
|---|---|---|---|
| `external` (default) | `launchd`, `systemd`, or another process supervisor | Production use | Status and manual sync only; never starts or stops Litestream |
| `supervised` | The plugin | Machines without a service manager, trials | Starts, watches, restarts, and stops Litestream with OpenCode |

Both modes use the same test suite and the same tools. `external` mode is the safer default because backup stays running when OpenCode reloads, restarts, or crashes.

> [!WARNING]
> Litestream has no client-side encryption. Replicated objects contain the SQLite database and WAL data in plaintext. Use a private, access-controlled, server-side-encrypted bucket with a narrowly scoped token, and treat bucket credentials as database credentials. The plugin does not back up non-database OpenCode files; see [Companion backup for non-database files](#companion-backup-for-non-database-files).

## Requirements

- OpenCode with V2 plugin support. The plugin is built and tested against `@opencode/plugin` 2.7.0 and requires Node.js 22 or newer.
- [Litestream](https://github.com/benbjohnson/litestream/releases) **v0.5.21** (tested) or a newer v0.5.x release. Litestream v0.5.7 or newer is required for the daemon control socket used by `litestream_status` and `litestream_sync`.
- A private S3-compatible bucket (Cloudflare R2, Amazon S3, MinIO, etc.) or another Litestream replica destination. Examples use Cloudflare R2.
- A process supervisor for `external` mode. A macOS LaunchAgent template is included; systemd or any equivalent works on Linux.

## Installation

### 1. Install Litestream

Download a v0.5.21 release archive from the [Litestream releases page](https://github.com/benbjohnson/litestream/releases/tag/v0.5.21), verify it against the published `checksums.txt`, and install it on your `PATH` or at a known absolute path. The examples assume `~/.local/bin/litestream`:

```sh
mkdir -p ~/.local/bin
# Download and verify the archive for your OS/architecture first, then:
install -m 755 ./litestream ~/.local/bin/litestream
~/.local/bin/litestream version
```

### 2. Create the Litestream configuration and credential file

```sh
mkdir -p ~/.config/opencode/litestream ~/.local/state/opencode-litestream
cp examples/litestream.yml ~/.config/opencode/litestream/litestream.yml
cp examples/env.example ~/.config/opencode/litestream/env
chmod 700 ~/.local/state/opencode-litestream
chmod 600 ~/.config/opencode/litestream/env
$EDITOR ~/.config/opencode/litestream/litestream.yml
$EDITOR ~/.config/opencode/litestream/env
```

The configuration **must enable the control socket** at the same path the plugin uses:

```yaml
socket:
  enabled: true
  path: ${HOME}/.local/state/opencode-litestream/litestream.sock
  permissions: 0600
```

See [`examples/litestream.yml`](examples/litestream.yml) for a complete R2 example. Keep real credentials in `env` (mode `600`), never in `opencode.jsonc`, `litestream.yml`, or git.

### 3. Add the plugin

Add the plugin to your global `~/.config/opencode/opencode.jsonc` using the object form so options are passed to the plugin:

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

You can also run `opencode plugin add github:ralphilius/opencode-litestream#v0.1.0` to install the package, then edit the generated entry into the object form above to add options. OpenCode installs missing package plugins on startup; exact tags such as `#v0.1.0` stay pinned until you update them.

### 4. Start Litestream and verify

For **external mode**, install and load the LaunchAgent from [`examples/launchd/`](examples/launchd) as described in [docs/external-mode.md](docs/external-mode.md), or run `litestream replicate -config ...` under your own supervisor.

For **supervised mode**, omit the LaunchAgent and set `"mode": "supervised"`; the plugin starts Litestream when OpenCode starts. See [docs/supervised-mode.md](docs/supervised-mode.md).

Then ask OpenCode to call `litestream_status`, or check the daemon directly:

```sh
~/.local/bin/litestream info -socket ~/.local/state/opencode-litestream/litestream.sock
```

## Configuration options

| Option | Default | Description |
|---|---|---|
| `mode` | `"external"` | `"external"`: launchd/systemd owns Litestream and the plugin only queries/syncs it. `"supervised"`: the plugin spawns and manages Litestream. |
| `config` | `~/.config/opencode/litestream/litestream.yml` | Litestream YAML configuration path. `~` is expanded. |
| `binary` | `"litestream"` | Litestream executable name on `PATH` or a path (`~` is expanded). |
| `socket` | `~/.local/state/opencode-litestream/litestream.sock` | Daemon control socket path. Must match `socket.path` in `litestream.yml`. Unix socket paths are limited to roughly 100 bytes; use a shorter path such as `/tmp/opencode-litestream-501.sock` if your home directory is long. |
| `database` | Derived from config | SQLite database to report/sync. If the config has one database it is used automatically; if it has several, the standard OpenCode database (`~/.local/share/opencode/opencode.db`) is preferred, otherwise set this explicitly. |
| `envFile` | none | Optional KEY=VALUE file (mode `600`) supplying environment variables to Litestream subprocesses. Values override the inherited environment. The plugin refuses group/world-readable files. |
| `lockFile` | `~/.local/state/opencode-litestream/supervisor.lock` | Supervised-mode single-instance lock and process metadata. |

The plugin validates `config` with `litestream databases -config <path> -json` and resolves the target database at setup. If validation fails (missing binary, bad config, unreadable/permissive env file, overlong socket path), the plugin stays loaded and its tools return a JSON error instead of taking OpenCode down.

## Tools

### `litestream_status`

Read-only. Runs:

- `litestream info -socket <socket> -json`
- `litestream list -socket <socket> -json`
- `litestream status -config <config> -json`

and returns JSON containing `ok`, `mode`, paths, `supervisor` (supervised mode only), `daemon.info`, `daemon.list`, and `local`. `ok` is true only when all three commands succeed, so a stopped daemon or missing control socket makes status unhealthy. In supervised mode `supervisor.state` can be `starting`, `running`, `backoff`, `external`, `stopping`, or `stopped`.

### `litestream_sync`

Runs `litestream sync -socket <socket> -wait -timeout 30 -json <database>` and returns the command result. `-wait` waits for the daemon to upload and confirm the latest transaction on the replica. Use it before risky operations or when you want confirmation that the latest commits reached the bucket. Normal replication is continuous and does not depend on this tool being called.

## How it works

Litestream reads the SQLite WAL continuously, so no per-message hooks or periodic plugin timers are used. The plugin only adds observability and an optional manual sync barrier. Keeping the replicator independent of plugin hooks avoids losing backup when OpenCode is idle, reloading plugins, or processing a failing tool call.

The plugin passes environment variables to Litestream subprocesses only. Output returned by tools and written to logs redacts values of environment variables whose names look secret (`KEY`, `SECRET`, `TOKEN`, `PASSWORD`, `PASSWD`, `CREDENTIAL`). Redaction is best-effort; do not print secrets in Litestream config URLs or logs.

## Companion backup for non-database files

Litestream backs up **only the configured SQLite database(s)**. It does not back up `~/.config/opencode` (configuration, local plugins, credentials), other files under `~/.local/share/opencode`, or anything else in your home directory.

Keep a separate, client-side-encrypted backup for those files. For example, with [restic](https://restic.net):

```sh
# Initialize an encrypted restic repository on an S3-compatible bucket once.
# Use a password file (mode 600) or another restic password source; never put
# the password on the command line.
export RESTIC_REPOSITORY="s3:s3.us-east-1.amazonaws.com/your-private-restic-bucket"
export RESTIC_PASSWORD_FILE="$HOME/.config/restic/opencode-password"

restic init
restic backup \
  "$HOME/.config/opencode" \
  "$HOME/.local/share/opencode" \
  --exclude "$HOME/.local/share/opencode/opencode.db" \
  --exclude "$HOME/.local/share/opencode/opencode.db-wal" \
  --exclude "$HOME/.local/share/opencode/opencode.db-shm" \
  --exclude "$HOME/.local/share/opencode/.opencode.db-litestream"
```

Do not include `opencode.db`, its `-wal`/`-shm` sidecars, or Litestream's local state directory (`.opencode.db-litestream`) in the companion archive: those change continuously and are restored from Litestream. If you prefer an archive instead of restic, encrypt it client-side (for example with `age` or `gpg`) before uploading. Check that a restore of both backups works before relying on them.

## Restore

Restores are deliberately manual and are **not** exposed as agent tools, because restoring over a live database can corrupt it. Stop OpenCode and Litestream first, restore to a temporary path with an integrity check, inspect it, then swap it into place. Full steps, including point-in-time restores, are in [docs/restore.md](docs/restore.md).

## Security

Read [SECURITY.md](SECURITY.md) before configuring production backups. Key points:

- Litestream objects are not encrypted by the plugin; use a private bucket with server-side encryption and least-privilege credentials.
- Credential files must be mode `600`; the plugin and launchd wrapper refuse broader permissions.
- The plugin never writes credentials to `opencode.jsonc`, logs, or tool output.
- Do not run `external` and `supervised` mode (or a LaunchAgent and supervised mode) against the same database and replica at the same time.

## Development

```sh
npm ci
npm run check

# Real Litestream v0.5.21 integration tests against temporary databases
# and a local file replica (no live OpenCode data or cloud credentials used):
LITESTREAM_BIN=/path/to/litestream npm test
```

The integration tests are skipped unless `LITESTREAM_BIN` is set. CI runs unit tests on every push and the real-Litestream tests on macOS and Linux with v0.5.21.

## More documentation

- [External mode (recommended)](docs/external-mode.md)
- [Supervised mode](docs/supervised-mode.md)
- [Restore and recovery](docs/restore.md)
- [Security](SECURITY.md)

## License

MIT © 2026 ralphilius
