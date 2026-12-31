#!/bin/sh
#
# Starts the Juggler server in this headless bundle, with the bundle's own
# Node.js as its engine host. Installed as `juggler` at the top of the bundle;
# takes the same arguments as the server (bin/juggler), e.g.
#
#   ./juggler run "explain this repo"
#   ./juggler serve --lan
#
# The bundled node is named through JUGGLER_NODE rather than put on PATH, so
# the commands the agent runs see the PATH they were given, not this node.
# The bundle can live anywhere and be run by any user; a symlink to this script
# (from ~/.local/bin, say) finds the bundle it points into.

set -eu

self=$0
if resolved=$(readlink -f "$self" 2>/dev/null) && [ -n "$resolved" ]; then
	self=$resolved
fi
dir=$(cd "$(dirname "$self")" && pwd -P)

JUGGLER_NODE=${JUGGLER_NODE:-$dir/node/bin/node}
JUGGLER_ENGINE_HOST=${JUGGLER_ENGINE_HOST:-node}
export JUGGLER_NODE JUGGLER_ENGINE_HOST

exec "$dir/bin/juggler" "$@"
