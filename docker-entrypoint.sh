#!/bin/sh
set -eu
umask 077
# Root steps use only root-owned system folders; restore the worker path after dropping privileges.
worker_path="$PATH"
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH

# Fixed, explicitly scoped mount. Never chown recursively or follow symlinks.
if [ "${AYRA_DATA_DIR:-}" != /ayra-data ]; then
  echo 'Container AYRA_DATA_DIR must be /ayra-data.' >&2
  exit 1
fi
for target in /ayra-data /ayra-data/home /ayra-data/codex /ayra-data/bot /ayra-data/workspaces /ayra-data/venv /ayra-data/memory; do
  if [ -L "$target" ]; then
    echo 'Refusing symlink at a runtime data directory.' >&2
    exit 1
  fi
  mkdir -p "$target"
  if [ "$(id -u)" = 0 ]; then
    chown node:node "$target"
    chmod 700 "$target"
  fi
done
if [ "$(id -u)" = 0 ]; then
  if [ ! -x /ayra-data/venv/bin/python ]; then
    /usr/sbin/gosu node /usr/bin/python3 -m venv /ayra-data/venv
  fi
  # Run the signal-forwarding init with the same UID as the worker.
  exec /usr/sbin/gosu node /usr/bin/env PATH="$worker_path" /usr/bin/tini -g -- "$@"
fi
if [ ! -x /ayra-data/venv/bin/python ]; then
  /usr/bin/python3 -m venv /ayra-data/venv
fi
exec /usr/bin/env PATH="$worker_path" /usr/bin/tini -g -- "$@"
