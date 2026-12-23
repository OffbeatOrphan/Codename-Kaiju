#!/bin/sh

# Codename: Kaiju runs as a non-root user by default (USER node in Dockerfile, or the folder's user in Compose), so what
# it and the Yamata Reactor write (passwords, indexer keys, cached pieces) is readable by that user alone. Run explicitly
# as root (a test copy), it keeps the default umask.
[ "$(id -u)" = 0 ] || umask 077

config_dir="${KAIJU_CONFIG_DIR:-/app/config}"

# Ensure config.json exists in the mounted volume: whole or not at all, as an empty one counts as damaged
if [ ! -f "$config_dir/config.json" ]; then
  if echo '{"indexers":[]}' > "$config_dir/config.json.new" && mv "$config_dir/config.json.new" "$config_dir/config.json"; then
    echo "✅ Created default config.json"
  else
    rm -f "$config_dir/config.json.new"
  fi
fi

exec "$@"
