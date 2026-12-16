#!/bin/sh
# Starts the single-container image (docs/installation.md, "Quick start").
# On an empty /data volume it creates the signing and backup keys and the
# SQLite database. Afterwards it refuses to start with a missing key or a
# volume that is not this installation's, rather than creating new ones.
# Arguments are server commands, such as backup-now or restore-backup.
set -eu

data=/data
database=$data/sync.db
secrets=$data/secrets

fail() {
    echo "xenon-sync: $*" >&2
    exit 1
}

[ "$DATABASE_URL" = "sqlite://$database" ] ||
    fail "this image keeps its SQLite database at $database. Leave DATABASE_URL unset; a PostgreSQL installation uses Docker Compose."
awk '$5 == "/data" { found = 1 } END { exit !found }' /proc/self/mountinfo ||
    fail "mount a persistent volume at /data. Without one, everything is lost with the container."
[ -w "$data" ] && [ -x "$data" ] ||
    fail "/data is not writable by uid $(id -u). Give the volume to that user: chown $(id -u):$(id -g)."
case $(stat -c %a "$data") in
    *00) ;;
    *) fail "/data is open to other users (mode $(stat -c %a "$data")). Restrict it: chmod 700." ;;
esac

if [ -e "$database" ]; then
    new=false
elif [ -z "$(find "$data" -mindepth 1 -maxdepth 1 ! -name lost+found)" ]; then
    new=true
else
    fail "/data holds files but no database. It is neither empty nor a Xenon Sync installation; if a first start failed, empty it and start again."
fi

# Keeps a key in /data/secrets. A new installation takes the variable's
# value, or a random one; afterwards the variable may only repeat the file.
secret() {
    file=$secrets/$1
    eval "value=\${$2:-}"
    if [ -f "$file" ]; then
        stored=$(cat "$file")
        [ -z "$value" ] || [ "$value" = "$stored" ] ||
            fail "$2 differs from the key this installation keeps in $file. Unset $2."
        value=$stored
    elif [ "$new" = true ]; then
        [ -n "$value" ] || value=$(head -c 48 /dev/urandom | base64 | tr -d '\n')
        (umask 077 && printf '%s' "$value" > "$file.tmp") && mv "$file.tmp" "$file"
    else
        fail "$file is missing. This installation needs the key it was created with: restore the file from your copy. A new key would end every device session or make the backups unreadable."
    fi
    export "$2=$value"
}

if [ "$new" = true ]; then
    mkdir -m 0700 "$secrets"
fi
secret jwt-signing-key JWT_SIGNING_KEY
secret backup-encryption-key BACKUP_ENCRYPTION_KEY
[ -d "$BACKUP_DIR" ] || mkdir -m 0700 "$BACKUP_DIR"
# Here before the server's first start, so a restore can copy files into it.
if [ "${FILE_STORAGE:-}" = filesystem ] && [ ! -d "$FILE_STORAGE_PATH" ]; then
    mkdir -m 0700 "$FILE_STORAGE_PATH"
fi

if [ "$new" = true ]; then
    /app/xenon-sync-server init-sqlite
fi

exec /app/xenon-sync-server "$@"
