#!/bin/sh

# In an installed folder Codename: Kaiju runs as the folder's user, and what it writes (the provider's password, the
# indexers' keys) is readable by that user only. Run as root (the development copy), it keeps the default.
[ "$(id -u)" = 0 ] || umask 077

# Ensure config.json exists in the mounted volume
if [ ! -f /app/config/config.json ]; then
  echo '{"indexers":[]}' > /app/config/config.json
  echo "✅ Created default config.json"
fi

exec "$@"
