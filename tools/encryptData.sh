#!/usr/bin/env bash
# Puts the bot's data folder (data/: the database, its daily backups and
# privacy exports) on an encrypted volume, so everything Rabble stores is
# encrypted at rest.
#
#   pm2 stop rabble-bot rabble-dashboard        (and rabble-custom, if used)
#   sudo bash tools/encryptData.sh              move data/ onto the volume
#   pm2 start rabble-bot rabble-dashboard
#   sudo bash tools/encryptData.sh --status     what is set up right now
#   sudo bash tools/encryptData.sh --finish     destroy the old plain copy
#   sudo bash tools/encryptData.sh --undo       go back to the plain copy
#
# How it works: a LUKS2 container file (/var/lib/rabble/data.luks, AES-XTS) is
# unlocked with a key file only root can read (/etc/rabble/data.key) and
# mounted over data/. A small systemd service (rabble-data.service) opens and
# mounts it at every boot; the script switches over by starting that same
# service, so the boot path is tested on the spot. The folder underneath the
# mount is locked, so if the volume is ever missing the bot refuses to start
# instead of quietly making an empty database.
#
# Nothing is deleted by the first run: the old folder is kept next to data/ as
# data.plain-<time> until --finish. The script stops at the first error and
# every step before the switch leaves the bot's data untouched.
#
# Options (environment): SIZE_GB (size of the volume; default 4x what data/
# holds now, at least 4), IMAGE, KEY_FILE, NAME.
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA="$APP_DIR/data"
IMAGE="${IMAGE:-/var/lib/rabble/data.luks}"
KEY_FILE="${KEY_FILE:-/etc/rabble/data.key}"
NAME="${NAME:-rabble-data}"
MAPPER="/dev/mapper/$NAME"
STAGING="/mnt/$NAME-staging"
UNIT="$NAME.service"
UNIT_FILE="/etc/systemd/system/$UNIT"
MIN_GB=4
SPARE_GB=2

say() { printf '\n==> %s\n' "$*"; }
fail() { printf '\nStopped: %s\n' "$*" >&2; exit 1; }
trap 'printf "\nStopped by an error at line %s. Check: sudo bash tools/encryptData.sh --status\n" "$LINENO" >&2' ERR

[ "$(id -u)" -eq 0 ] || fail "run this with sudo."
[ -d "$APP_DIR/src" ] || fail "$APP_DIR doesn't look like the bot's folder."
case "$APP_DIR$IMAGE$KEY_FILE$NAME" in *[[:space:]]*) fail "paths with spaces aren't supported." ;; esac
command -v systemctl >/dev/null || fail "this needs systemd."
OWNER="$(stat -c '%U' "$APP_DIR")"
GROUP="$(stat -c '%G' "$APP_DIR")"

is_mounted() { mountpoint -q "$DATA"; }
mounted_from() { findmnt -n -o SOURCE --target "$DATA" 2>/dev/null || true; }
is_encrypted() { is_mounted && [ "$(mounted_from)" = "$MAPPER" ]; }
plain_copies() { find "$APP_DIR" -maxdepth 1 -type d -name 'data.plain-*' | sort; }

# Any process that still has a file in data/ open (the bot, the dashboard).
open_by() {
  local link
  for link in /proc/[0-9]*/fd/*; do
    case "$(readlink "$link" 2>/dev/null || true)" in
      "$DATA"/*) echo "${link#/proc/}" | cut -d/ -f1 ;;
    esac
  done | sort -u
}

need_stopped() {
  local pids
  pids="$(open_by | tr '\n' ' ')"
  [ -z "${pids// /}" ] || fail "something still has files in data/ open (process ${pids}). Stop the bot first: pm2 stop rabble-bot rabble-dashboard rabble-custom"
}

checksums() { (cd "$1" && find . -path ./lost+found -prune -o -type f -print0 | sort -z | xargs -0 -r sha256sum); }

status() {
  if is_encrypted; then
    echo "data/ is on the encrypted volume ($MAPPER, $(cryptsetup status "$NAME" | awk '/cipher:/ {print $2}'))."
    df -h "$DATA" | tail -1 | awk '{print "Space: " $3 " used of " $2 " (" $5 ")"}'
  else
    echo "data/ is NOT encrypted (a plain folder)."
  fi
  if systemctl is-enabled --quiet "$UNIT" 2>/dev/null; then echo "Unlocks at boot: yes ($UNIT)"; else echo "Unlocks at boot: no"; fi
  local copies
  copies="$(plain_copies)"
  if [ -n "$copies" ]; then
    echo "Old plain copies still on disk (remove with --finish):"
    echo "$copies" | sed 's/^/  /'
  else
    echo "No plain copy left on disk."
  fi
}

finish() {
  is_encrypted || fail "data/ isn't on the encrypted volume, so the plain copy is the only copy. Nothing was removed."
  [ -f "$DATA/bot.db" ] || fail "there is no bot.db on the encrypted volume. Nothing was removed."
  local copies copy
  copies="$(plain_copies)"
  [ -n "$copies" ] || { echo "No plain copy left on disk. Nothing to do."; return; }
  while IFS= read -r copy; do
    say "Destroying $copy"
    find "$copy" -type f -exec shred -u -n 1 {} +
    rm -rf "$copy"
  done <<<"$copies"
  fstrim -v "$(findmnt -n -o TARGET --target "$APP_DIR")" 2>/dev/null || true
  echo "Done. Only the encrypted copy is left."
}

# Opens and mounts the volume at boot, before pm2 starts the bot.
write_unit() {
  cat >"$UNIT_FILE" <<EOF
[Unit]
Description=Rabble encrypted data volume
After=local-fs.target
Before=pm2-$OWNER.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh -c 'test -e $MAPPER || cryptsetup open --key-file $KEY_FILE $IMAGE $NAME; mountpoint -q $DATA || mount $MAPPER $DATA'
ExecStop=/bin/sh -c 'umount $DATA; cryptsetup close $NAME'

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
}

remove_unit() {
  systemctl disable --now "$UNIT" 2>/dev/null || true
  rm -f "$UNIT_FILE"
  systemctl daemon-reload
}

unlock_folder() {
  chattr -i "$DATA" 2>/dev/null || true
  chmod 755 "$DATA"
}

undo() {
  local copy
  copy="$(plain_copies | tail -1)"
  [ -n "$copy" ] || fail "there is no plain copy to go back to (was --finish already run?)."
  need_stopped
  say "Going back to $copy"
  remove_unit
  if is_mounted; then umount "$DATA"; fi
  if [ -e "$MAPPER" ]; then cryptsetup close "$NAME"; fi
  unlock_folder
  rmdir "$DATA"
  mv "$copy" "$DATA"
  echo "Done. data/ is the plain folder again. Changes made since the switch are still inside $IMAGE."
  echo "The container and its key were left in place: $IMAGE, $KEY_FILE."
}

encrypt() {
  if is_encrypted; then
    echo "data/ is already on the encrypted volume. Nothing to do."
    status
    return
  fi
  is_mounted && fail "data/ is already a mount point ($(mounted_from)), but not this script's volume."
  [ -f "$DATA/bot.db" ] || fail "no database at $DATA/bot.db."
  [ -e "$IMAGE" ] && fail "$IMAGE already exists. If an earlier run stopped half-way, check --status, then remove it and the key file and run again."
  [ -e "$MAPPER" ] && fail "$MAPPER is already open."
  need_stopped

  if ! command -v cryptsetup >/dev/null; then
    say "Installing cryptsetup"
    DEBIAN_FRONTEND=noninteractive apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq cryptsetup
  fi

  local used_mb size_gb free_gb
  used_mb="$(du -sm "$DATA" | cut -f1)"
  size_gb="${SIZE_GB:-$(( (used_mb * 4 + 1023) / 1024 ))}"
  [ "$size_gb" -ge "$MIN_GB" ] || size_gb="$MIN_GB"
  mkdir -p "$(dirname "$IMAGE")" "$(dirname "$KEY_FILE")"
  chmod 700 "$(dirname "$KEY_FILE")"
  free_gb="$(df -BG --output=avail "$(dirname "$IMAGE")" | tail -1 | tr -dc '0-9')"
  [ "$free_gb" -ge $((size_gb + SPARE_GB)) ] || fail "the volume needs ${size_gb} GB and ${SPARE_GB} GB to spare, but only ${free_gb} GB is free. Free some space or set SIZE_GB lower (data/ holds ${used_mb} MB)."

  say "Making a ${size_gb} GB encrypted volume (data/ holds ${used_mb} MB)"
  (umask 077 && head -c 4096 /dev/urandom >"$KEY_FILE")
  chmod 400 "$KEY_FILE"
  fallocate -l "${size_gb}G" "$IMAGE"
  chmod 600 "$IMAGE"
  cryptsetup luksFormat --type luks2 --batch-mode --key-file "$KEY_FILE" "$IMAGE"
  cryptsetup open --key-file "$KEY_FILE" "$IMAGE" "$NAME"
  mkfs.ext4 -q -m 0 -L "$NAME" "$MAPPER"

  say "Copying data/ onto it and checking every file"
  mkdir -p "$STAGING"
  mount "$MAPPER" "$STAGING"
  cp -a "$DATA/." "$STAGING/"
  sync
  if ! diff <(checksums "$DATA") <(checksums "$STAGING") >/dev/null; then
    umount "$STAGING"
    cryptsetup close "$NAME"
    fail "the copy doesn't match the original. data/ was not touched; remove $IMAGE and $KEY_FILE and try again."
  fi
  chown "$OWNER:$GROUP" "$STAGING"
  umount "$STAGING"
  rmdir "$STAGING"

  cryptsetup close "$NAME"

  say "Switching data/ to the encrypted volume"
  local plain
  plain="$APP_DIR/data.plain-$(date +%Y%m%d-%H%M%S)"
  mv "$DATA" "$plain"
  mkdir "$DATA"
  chown root:root "$DATA"
  chmod 000 "$DATA"
  chattr +i "$DATA" 2>/dev/null || true
  write_unit
  # Started the way a reboot starts it. If that fails, put everything back.
  if ! systemctl enable --now "$UNIT" || ! is_encrypted || [ ! -f "$DATA/bot.db" ]; then
    systemctl status "$UNIT" --no-pager 2>/dev/null | tail -15 || true
    remove_unit
    if is_mounted; then umount "$DATA"; fi
    if [ -e "$MAPPER" ]; then cryptsetup close "$NAME"; fi
    unlock_folder
    rmdir "$DATA"
    mv "$plain" "$DATA"
    fail "the volume wouldn't mount through $UNIT. data/ is back as it was (plain). $IMAGE and $KEY_FILE were left for a look; remove them before trying again."
  fi

  say "Done"
  status
  cat <<EOF

Next:
  1. Start the bot:   pm2 start rabble-bot rabble-dashboard   (and rabble-custom, if used)
  2. Save the key somewhere safe that is NOT this server (a password manager):
       sudo base64 -w0 $KEY_FILE
     Without it the volume can't be opened if the key file is ever lost.
  3. When the bot has run fine for a while:   sudo bash tools/encryptData.sh --finish
     (destroys the old plain copy at $plain)
EOF
}

case "${1:-}" in
  "") encrypt ;;
  --status) status ;;
  --finish) finish ;;
  --undo) undo ;;
  *) fail "unknown option $1. Use --status, --finish or --undo." ;;
esac
