# Restore and recovery

Restores are manual. The plugin does not expose a restore tool because restoring over a live database or while Litestream is running can corrupt data. This procedure was tested with Litestream v0.5.21 against a live-WAL database.

The commands below use these variables:

```sh
CONFIG="$HOME/.config/opencode/litestream/litestream.yml"
DB_DIR="$HOME/.local/share/opencode"
DB="$DB_DIR/opencode.db"
BIN="$HOME/.local/bin/litestream"
SOCKET="$HOME/.local/state/opencode-litestream/litestream.sock"
ENV_FILE="$HOME/.config/opencode/litestream/env"
```

If your paths differ, adjust the variables and the `dbs[].path` in `litestream.yml`. For Litestream CLI commands that need credentials, load the env file in the current shell first:

```sh
set -a
. "$ENV_FILE"
set +a
```

Be careful not to print secrets or paste command output containing them into issues.

## 1. Stop OpenCode and Litestream

Do not restore while OpenCode is writing.

1. **Quit OpenCode completely.**
2. **Stop Litestream.**
   - External mode (macOS LaunchAgent):

     ```sh
     launchctl bootout "gui/$(id -u)" "$HOME/Library/LaunchAgents/local.opencode-litestream.plist"
     ```

     On systemd: `systemctl --user stop <your-litestream-service>`.
   - Supervised mode: a clean OpenCode shutdown stops its child. If OpenCode crashed or was killed, `litestream_status` may show an orphan under `supervisor.externalOwner.childPid`; stop it with `kill -TERM <child-pid>` and wait for it to exit.
3. **Confirm nothing is replicating:**

   ```sh
   "$BIN" info -socket "$SOCKET" || true
   pgrep -fl "litestream.*replicate" || true
   ```

   `info` should fail to connect and `pgrep` should show no Litestream process. Do not continue if a replicator is still running.

## 2. Restore to a temporary path first

Always restore to a new path, then validate it before replacing the original. The original `opencode.db` may be missing; Litestream can still locate the configured replica from `litestream.yml`.

```sh
RESTORE_DIR="$(mktemp -d)"
"$BIN" restore \
  -config "$CONFIG" \
  -o "$RESTORE_DIR/opencode.db" \
  -integrity-check full \
  "$DB"
```

A successful restore prints a transaction ID summary and a `post-restore integrity check passed` log line. Optionally inspect the restored database:

```sh
sqlite3 "$RESTORE_DIR/opencode.db" "PRAGMA integrity_check; SELECT count(*) FROM sqlite_master;"
```

The integrity check should return `ok`. Check that expected tables or recent rows are present before swapping.

Do **not** pass the same path as both `-o` and the source database path; keep the restored copy separate until it is verified. If a target already exists and you intentionally want to overwrite it, Litestream requires `-force`; avoid `-force` on live paths.

## 3. Point-in-time restore (optional)

By default, restore uses the latest available transaction. To inspect or restore to an earlier point, use `-timestamp` (RFC 3339) or `-txid` (hex, inclusive):

```sh
# Preview the plan without writing anything
"$BIN" restore \
  -config "$CONFIG" \
  -timestamp "2026-12-30T10:43:00Z" \
  -dry-run \
  -o "$RESTORE_DIR/opencode.db" \
  "$DB"

# Restore to that timestamp
"$BIN" restore \
  -config "$CONFIG" \
  -timestamp "2026-12-30T10:43:00Z" \
  -o "$RESTORE_DIR/opencode.db" \
  -integrity-check full \
  "$DB"
```

Or restore through a transaction ID:

```sh
"$BIN" restore \
  -config "$CONFIG" \
  -txid 0000000000000004 \
  -o "$RESTORE_DIR/opencode.db" \
  -integrity-check full \
  "$DB"
```

Point-in-time restores depend on Litestream's L0 retention (default 5 minutes) and snapshot settings. For a longer recovery window, configure `l0-retention`, compaction levels, and snapshot retention in `litestream.yml` before you need them.

A point-in-time restore rewinds the database. If you resume replicating the rewound database, consider using a separate replica prefix/path for the post-restore timeline so you do not mix pre- and post-restore history in one replica. Verify with a test restore before relying on the new timeline.

## 4. Swap the restored database into place

The database directory also contains WAL/SHM sidecars and Litestream's hidden local state directory (`.opencode.db-litestream`). Move them aside together so stale sidecars or local state are not reused.

```sh
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
QUARANTINE="$DB_DIR/restore-$STAMP"
mkdir -p "$QUARANTINE"

for path in \
  "$DB" \
  "$DB-wal" \
  "$DB-shm" \
  "$DB_DIR/.opencode.db-litestream"
do
  if [ -e "$path" ]; then
    mv "$path" "$QUARANTINE/"
  fi
done

install -m 600 "$RESTORE_DIR/opencode.db" "$DB"
```

Keep the quarantine directory until you have confirmed OpenCode starts and the data is correct; then delete it. It may contain sensitive data.

## 5. Restart and verify

1. Start Litestream first (external mode):

   ```sh
   launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/local.opencode-litestream.plist"
   "$BIN" info -socket "$SOCKET"
   ```

   Litestream recreates `.opencode.db-litestream` and resumes replicating. Check its log for errors:

   ```sh
   tail -n 50 "$HOME/.local/state/opencode-litestream/litestream.log"
   ```

   For supervised mode, start OpenCode and it will start Litestream.

2. Start OpenCode and confirm it opens the restored database.
3. Call `litestream_status` and, if needed, `litestream_sync`, then perform another test restore to a temporary path to confirm new writes are replicating.
4. Remove the quarantine directory only after verification.

## 6. Restore non-database files

Litestream does not contain configuration, local plugins, or other files. Restore those separately from your encrypted companion backup (for example, `restic restore latest --target <dir>`), then copy the required files back into `~/.config/opencode` or elsewhere. Do not overwrite the restored `opencode.db` with an old database from the companion backup.

## Troubleshooting

| Symptom | Likely cause / action |
|---|---|
| `restore` exits immediately with no backup found | Wrong database path or replica configuration; run `-dry-run -json` to inspect the plan, and confirm the bucket credentials and prefix. |
| `restore` fails with a target-exists error | `-o` points at an existing file. Restore to a fresh temporary directory or remove the stale target (never a live DB). |
| Restored DB fails the integrity check | Replica is incomplete or the wrong target/timestamp was selected. Try a later transaction or inspect `litestream ltx` output for that database. |
| OpenCode shows old data after restart | You may have restored an earlier timestamp, or restarted against the wrong database path. Compare `litestream_status` local txid and file path. |
| Litestream log reports socket bind failure | The socket path is too long or stale. Stop Litestream, remove the stale socket only after confirming no Litestream process is running, and use a shorter path configured consistently in both `litestream.yml` and the plugin. |

Recovery of recently committed WAL rows depends on Litestream having uploaded them. Litestream syncs continuously, but for critical operations call `litestream_sync` (or run `litestream sync -wait`) and wait for `replica_txid >= txid` before proceeding.
