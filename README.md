# opencode-litestream

[OpenCode](https://opencode.ai) plugin that continuously replicates `opencode.db` with [Litestream](https://litestream.io), reports replication status, and requests an immediate sync.

> [!WARNING]
> Litestream does not encrypt backups client-side: replicated objects contain plaintext SQLite/WAL data. Use a private, server-side-encrypted bucket with a least-privilege token. Only the SQLite database is backed up here; non-database files need a separate encrypted backup. See [Security](#security).

## Modes

| Mode | Runs Litestream | Use when |
|---|---|---|
| `external` (default) | launchd, systemd, or another supervisor | Production. Backup survives OpenCode restarts and crashes; the plugin only reports status and triggers sync. |
| `supervised` | The plugin | No service manager, or a self-contained setup. Litestream stops with OpenCode. |

## Requirements

- OpenCode with V2 plugins (`@opencode/plugin` 2.7.0 tested) and Node.js 22+.
- Litestream **v0.5.21** (tested). The control socket requires v0.5.7+.
- A private S3-compatible bucket (examples use Cloudflare R2).
- A process supervisor for external mode (a macOS LaunchAgent template is included).

## Installation

### 1. Install Litestream

Download v0.5.21 from [releases](https://github.com/benbjohnson/litestream/releases/tag/v0.5.21), verify it against `checksums.txt`, then install:

```sh
mkdir -p ~/.local/bin
install -m 755 ./litestream ~/.local/bin/litestream
~/.local/bin/litestream version
```

### 2. Create config and env files

```sh
mkdir -p ~/.config/opencode/litestream ~/.local/state/opencode-litestream
cp examples/litestream.yml ~/.config/opencode/litestream/litestream.yml
cp examples/env.example ~/.config/opencode/litestream/env
chmod 700 ~/.local/state/opencode-litestream
chmod 600 ~/.config/opencode/litestream/env
$EDITOR ~/.config/opencode/litestream/litestream.yml ~/.config/opencode/litestream/env
```

Keep credentials in `env` (mode `600`), never in `opencode.jsonc`, `litestream.yml`, or git. The config must enable the control socket at the plugin's `socket` path:

```yaml
socket:
  enabled: true
  path: ${HOME}/.local/state/opencode-litestream/litestream.sock
  permissions: 0600
```

See [`examples/litestream.yml`](examples/litestream.yml) for R2/S3 settings.

### 3. Add the plugin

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

`options` are optional; defaults are listed under [Options](#options). `opencode plugin add github:ralphilius/opencode-litestream#v0.1.0` also installs the package, but use the object form above to pass options.

### 4. Start and verify

- **External:** install the [LaunchAgent](examples/launchd) per [External mode](docs/external-mode.md), or run `litestream replicate -config ...` under systemd or another supervisor.
- **Supervised:** set `"mode": "supervised"` and do not install the LaunchAgent.

Ask OpenCode to call `litestream_status`, or check directly:

```sh
~/.local/bin/litestream info -socket ~/.local/state/opencode-litestream/litestream.sock
```

## Options

| Option | Default | Description |
|---|---|---|
| `mode` | `"external"` | `"external"`: a supervisor owns Litestream; the plugin only queries and syncs. `"supervised"`: the plugin starts, watches, and stops Litestream. |
| `config` | `~/.config/opencode/litestream/litestream.yml` | Litestream YAML config. `~` is expanded. |
| `binary` | `"litestream"` | Litestream executable on `PATH` or a path (`~` expanded). |
| `socket` | `~/.local/state/opencode-litestream/litestream.sock` | Control socket; must match `socket.path` in `litestream.yml`. Unix socket paths are limited to about 100 bytes; use a shorter path such as `/tmp/opencode-litestream-501.sock` if needed. |
| `database` | From config | Database to report/sync. One database is used automatically; with several, `~/.local/share/opencode/opencode.db` is preferred, otherwise set this. |
| `envFile` | none | Optional `KEY=VALUE` file (mode `600`) supplying environment variables to Litestream subprocesses. Values override the inherited environment; broader permissions are refused. |
| `lockFile` | `~/.local/state/opencode-litestream/supervisor.lock` | Supervised-mode lock and process metadata. |

Setup errors (missing binary/config, bad env file permissions, overlong socket, invalid config) are logged. The plugin stays loaded and its tools return `{ "ok": false, "error": "..." }`.

## Tools

**`litestream_status`** — read-only. Runs `litestream info`, `list` (control socket), and `status` (local), returning JSON with `ok`, `mode`, paths, `daemon`, `local`, and, in supervised mode, `supervisor`. `ok` is true only when all three commands succeed.

**`litestream_sync`** — runs `litestream sync -socket <socket> -wait -timeout 30 -json <database>` and returns the result. `-wait` confirms the latest transaction reached the replica. Replication is continuous; calling this is optional.

## Companion backup for non-database files

Litestream backs up only configured SQLite databases. Back up `~/.config/opencode` and other files under `~/.local/share/opencode` separately with client-side encryption, excluding database files and Litestream state:

```sh
export RESTIC_REPOSITORY="s3:s3.us-east-1.amazonaws.com/your-private-restic-bucket"
export RESTIC_PASSWORD_FILE="$HOME/.config/restic/opencode-password"

restic backup \
  "$HOME/.config/opencode" \
  "$HOME/.local/share/opencode" \
  --exclude "$HOME/.local/share/opencode/opencode.db" \
  --exclude "$HOME/.local/share/opencode/opencode.db-wal" \
  --exclude "$HOME/.local/share/opencode/opencode.db-shm" \
  --exclude "$HOME/.local/share/opencode/.opencode.db-litestream"
```

Run `restic init` once before the first backup. If you use an archive instead, encrypt it client-side (`age`, `gpg`) before uploading.

## Restore

Restore is manual and not exposed as a tool. Stop OpenCode and Litestream, restore to a temporary path with `-integrity-check full`, verify, then swap it in. Full procedure, point-in-time restore, and troubleshooting: [docs/restore.md](docs/restore.md).

## Security

- Litestream objects are plaintext; rely on a private bucket, server-side encryption, and least-privilege credentials.
- Env files must be mode `600`; the plugin and LaunchAgent wrapper refuse broader permissions.
- Secret-like environment values are redacted from tool output and logs.
- Never run external and supervised mode (or a LaunchAgent and supervised mode) against the same database and replica.
- Report vulnerabilities via [GitHub advisories](https://github.com/ralphilius/opencode-litestream/security/advisories/new). Details: [SECURITY.md](SECURITY.md).

## Development

```sh
npm ci
npm run check

# Real Litestream integration tests (temporary DBs and local replica):
LITESTREAM_BIN=/path/to/litestream npm test
```

Integration tests are skipped unless `LITESTREAM_BIN` is set. CI runs unit and Litestream v0.5.21 integration tests on Linux and macOS with Node 22 and 24.

## Documentation

- [External mode](docs/external-mode.md) — LaunchAgent, lifecycle commands, troubleshooting
- [Supervised mode](docs/supervised-mode.md) — plugin-managed lifecycle and lock behavior
- [Restore and recovery](docs/restore.md) — restore, point-in-time restore, swap, troubleshooting
- [Security](SECURITY.md) — threat model, permissions, companion backup

## License

MIT © 2026 ralphilius
