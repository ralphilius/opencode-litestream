# Security

This document describes what `opencode-litestream` does and does not protect. The short version: **the plugin orchestrates Litestream; it does not add encryption or protect data from someone who can read your Litestream bucket or your user account.**

## Litestream backups are not client-side encrypted

Litestream v0.5.21 has no built-in client-side encryption. Every LTX file and snapshot written to the replica contains the SQLite database pages and WAL data in plaintext. In testing, committed row values were readable in the replicated objects.

Because of this:

- Use a **private** bucket. Block all public access and do not expose the bucket through a public custom domain.
- Enable **server-side encryption** offered by your storage provider (for example, R2/S3 default encryption or SSE-KMS). Server-side encryption protects stored objects at rest, but anyone with valid bucket credentials can still read them through the API. It is not a substitute for client-side encryption.
- Use a **dedicated, least-privilege API token** restricted to the backup bucket (object read/write/delete as needed for Litestream retention). Do not reuse an account-wide or admin token.
- Treat bucket credentials and Litestream config/state as equivalent to a copy of the OpenCode database.
- Consider bucket versioning or object lock if you need protection against malicious deletion by a compromised token; Litestream retention deletes expired objects itself.

If your threat model requires end-to-end client-side encryption of the database backup, Litestream is not sufficient on its own. Use a replica destination you control (an encrypted volume or a provider with the required guarantees) or choose a different backup tool that encrypts client-side. Do not assume the plugin encrypts anything.

## What the plugin stores and logs

- The plugin does **not** copy credentials into `opencode.jsonc`, Litestream YAML, tool output, or logs.
- `envFile` values are read from a file that must be mode `600` (owner read/write only). The plugin refuses files accessible by group or others on non-Windows platforms. The values are passed only to Litestream subprocesses started by the plugin.
- Tool output and supervisor logs redact values of environment variables whose names match `KEY`, `SECRET`, `TOKEN`, `PASSWORD`, `PASSWD`, or `CREDENTIAL` (values of at least four characters). This is best-effort: if a secret is transformed, appears in a config file, or its variable name does not match the pattern, it will not be redacted. Avoid putting secrets in URLs or command arguments, and review logs before sharing them.
- `litestream_status` returns Litestream CLI output, the config path, binary path, socket path, database path, and (in supervised mode) supervisor metadata including the lock file path. It does not return the contents of `envFile`.
- The plugin makes no network requests itself. Network access to the replica happens inside the `litestream` subprocess.
- The plugin has no telemetry and sends no data to the author.

## Process and file permissions

- **External mode:** the LaunchAgent wrapper (`examples/launchd/litestream-wrapper.sh`) requires the env file to be mode `600`, creates the state directory with mode `700`, loads the env file into its own process, and `exec`s Litestream. Launchd writes logs to `~/.local/state/opencode-litestream/litestream.log` with a restrictive umask (`077` in the template). Keep the wrapper, config, env file, and log under directories writable only by your user account.
- **Supervised mode:** the plugin starts `litestream replicate -config ...` with `spawn`, using the env file values plus the inherited OpenCode process environment. Inherited environment variables (for example, credentials already exported for another tool) are visible to the Litestream child. Start OpenCode with a clean environment if that matters to you. The supervisor stops the child with `SIGTERM` on cleanup and `SIGKILL` after a 10-second grace period.
- **Single-instance lock:** the supervised-mode lock file records the plugin PID, child PID, hostname, config path, timestamp, and a random token. It is created with mode `600` using an atomic hard link. It is not a security boundary against another process running as your user; it is a duplicate-replicator guard.
- **Control socket:** `litestream.yml` should keep `socket.permissions: 0600` and store the socket in a user-owned directory. Anyone who can connect to the socket can ask Litestream to sync or stop databases. The plugin's default socket lives under `~/.local/state/opencode-litestream/` (directory mode `700` where the plugin creates it). If you choose a `/tmp` path, Litestream's `0600` socket permission is what protects it.

## Restore safety

Restore is intentionally not exposed as a tool. An agent or accidental tool call must not be able to overwrite the live database. Follow [docs/restore.md](docs/restore.md): stop OpenCode and Litestream, restore to a temporary path with `-integrity-check full`, verify, then swap. Quarantine old sidecars and Litestream local state; delete quarantined copies when done because they contain database data.

## Non-database OpenCode data

Litestream backs up only the configured SQLite database(s). Configuration, local plugins, credentials, and other files under `~/.local/share/opencode` or `~/.config/opencode` are **not** backed up by this plugin. Back them up separately with client-side encryption (for example, `restic` or an `age`-encrypted archive). See the README's companion backup section. Exclude `opencode.db`, `opencode.db-wal`, `opencode.db-shm`, and `.opencode.db-litestream` from that companion backup.

## Supported versions

- Litestream v0.5.21 is the tested version. Other v0.5.x versions may work but are not verified. Older versions (including v0.3.x) have different command-line behavior and are not supported.
- OpenCode `@opencode/plugin` 2.7.0 is the tested plugin SDK. Plugin APIs may change between OpenCode releases.

## Reporting a vulnerability

Please report security issues privately through GitHub's **Security → Report a vulnerability** advisory form on [ralphilius/opencode-litestream](https://github.com/ralphilius/opencode-litestream/security/advisories/new). Do not open a public issue with exploit details or real credentials. Include the plugin version, OpenCode version, Litestream version, reproduction steps, and whether the issue affects the plugin, the launchd template, or documentation.

Never attach your real `env` file, bucket credentials, database, or unredacted logs to a report or issue.
