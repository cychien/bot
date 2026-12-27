#!/bin/sh
# usage: jail.sh SERVICE PORT    a preview service's start; its launch spec is the owner's file for SERVICE
#        jail.sh --task SPEC     one jailed task of `skit preview`
# Runs as root. It parses nothing: the spec goes to the jailed node on fd 3, opened here because the jail cannot see it.
set -eu
NODE_BIN=/usr/local/share/mise/installs/node/26/bin
OWNER_HOME=/home/sprite
RUNTIME_MOUNT=/run/preview-runtime
here=$(dirname "$(realpath "$0")")

if [ "${1-}" = "--task" ]; then
  spec=$2
  port=0
else
  service=$1
  port=$2
  case "$service" in ''|-*|*[!a-z0-9-]*) exit 64 ;; esac
  case "$port" in ''|*[!0-9]*) exit 64 ;; esac
  spec="$OWNER_HOME/.agents/preview/launch/$service.json"
fi
[ "$(id -u)" = 0 ] || exit 77
# Made at every start, because a cold start empties /run.
[ -x "$NODE_BIN/node" ] && install -d -m 755 "$RUNTIME_MOUNT" || exit 70
exec 3<"$spec"

exec unshare --mount --pid --fork --mount-proc --propagation private sh -c '
  here=$1; port=$2; node_bin=$3; mount_at=$4
  mount -t tmpfs -o size=1m,mode=755 none /.sprite || exit 70
  # A copy, because a release keeps its files to their owner and the jail runs as another user.
  mount -t tmpfs -o size=4m,mode=755 none "$mount_at" && cp "$here"/*.ts "$mount_at" || exit 70
  chmod 444 "$mount_at"/* && mount -o remount,ro "$mount_at" || exit 70
  mount -t tmpfs -o size=1m none /home/sprite || exit 70
  mount -t tmpfs -o size=1m none /root || exit 70
  for shared in /tmp /var/tmp /dev/shm; do mount -t tmpfs -o size=512m,mode=1777 none "$shared" || exit 70; done
  cd /srv/preview || exit 70
  exec setpriv --reuid=preview --regid=preview --init-groups --no-new-privs --inh-caps=-all \
    env -i PATH="$node_bin:/usr/bin:/bin" HOME=/srv/preview PORT="$port" PREVIEW=1 \
    node "$mount_at/inside.ts"
' sh "$here" "$port" "$NODE_BIN" "$RUNTIME_MOUNT"
