#!/usr/bin/env bash
#
# Packs the headless Linux bundle: a Juggler server built without cgo, the
# official Node.js build its engine runs in, and a launcher that ties the two
# together. Unpacked anywhere, by any user, it runs on a stock glibc Linux
# (2.28 or newer, the floor of both Go's and Node's builds) with nothing
# installed: no GTK, no WebKitGTK, no system Node, no display. `make
# headless-bundle` builds the server and calls this.
#
#   packaging/linux/headless-bundle.sh <server-binary> <goarch> <version> <commit> <out-dir>
#
# Output: <out-dir>/juggler-headless-<version>-linux-<goarch>.tgz (+ .sha256),
# with no top-level directory:
#   juggler       the launcher: run this
#   bin/juggler   the server
#   node/         node/bin/node and Node's LICENSE
#   LICENSE, README.txt, BUNDLE_INFO
#
# gzip rather than xz, so unpacking needs only tar and gzip, which every image
# that has tar carries; .tgz rather than .tar.gz, so no pattern written for the
# desktop tarballs' names can match it. Runs under any Linux shell or Git Bash
# (curl, tar, xz, gzip, sha256sum).

set -euo pipefail

if [ $# -ne 5 ]; then
	echo "usage: $0 <server-binary> <goarch> <version> <commit> <out-dir>" >&2
	exit 2
fi
server=$1
goarch=$2
version=$3
commit=$4
out=$5

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"

# The Node the engine runs in. Bump the version and both checksums together,
# from https://nodejs.org/dist/v<version>/SHASUMS256.txt.
node_version=24.19.0
case "$goarch" in
	amd64)
		node_arch=x64
		node_sha256=14b342e71204f811bde6153be8e04b62aef63c236fef92b55f9c83154b409647
		;;
	arm64)
		node_arch=arm64
		node_sha256=01443c1e1a29e531ccad5a46fefa6df490d2189c49f7955904aecdbb0fe86fdc
		;;
	*)
		echo "no headless bundle for GOARCH=$goarch (amd64 or arm64)" >&2
		exit 2
		;;
esac
node_dir="node-v${node_version}-linux-${node_arch}"
node_tarball="${node_dir}.tar.xz"

[ -f "$server" ] || { echo "no server binary at $server" >&2; exit 1; }

cache="$out/cache"
mkdir -p "$cache"
if [ ! -f "$cache/$node_tarball" ]; then
	echo "  → downloading $node_tarball"
	curl -fsSL --retry 3 -o "$cache/$node_tarball.part" \
		"https://nodejs.org/dist/v${node_version}/${node_tarball}"
	mv "$cache/$node_tarball.part" "$cache/$node_tarball"
fi
(cd "$cache" && echo "${node_sha256}  ${node_tarball}" | sha256sum -c - >/dev/null) || {
	echo "$cache/$node_tarball does not match its pinned sha256 — delete it and retry" >&2
	exit 1
}

stage="$(mktemp -d)"
trap 'rm -rf "$stage" "$stage.tar"' EXIT
mkdir -p "$stage/bin" "$stage/node/bin"
cp "$server" "$stage/bin/juggler"
cp "$here/headless-launcher.sh" "$stage/juggler"
cp "$root/LICENSE" "$stage/LICENSE"
# --force-local: under Git Bash a path can come through as C:/…, which GNU tar
# would otherwise read as host:path.
tar --force-local -xJf "$cache/$node_tarball" -C "$stage/node" --strip-components=1 \
	"$node_dir/bin/node" "$node_dir/LICENSE"

if [ -n "$(git -C "$root" status --porcelain --untracked-files=no 2>/dev/null)" ]; then
	commit="${commit}-dirty"
fi
cat > "$stage/BUNDLE_INFO" <<EOF
juggler=${version}
juggler_commit=${commit}
node=${node_version}
EOF

cat > "$stage/README.txt" <<EOF
Juggler ${version}, headless, for Linux (${goarch})

The Juggler server with its own Node.js, for machines with no display:
containers, CI runners, servers reached over SSH. It needs glibc 2.28 or newer
and nothing else installed. Unpack it anywhere and run ./juggler, which takes
the same commands as the server, for example:

  ./juggler run "explain this repository"   one prompt, then exit
  ./juggler serve --lan                     a server to open in a browser

Contents:
  juggler       the launcher: starts bin/juggler with node/ as its engine host
  bin/juggler   the Juggler server
  node/         Node.js ${node_version} (its licence is node/LICENSE)
  LICENSE       Juggler's licence (AGPL-3.0)
  BUNDLE_INFO   the versions this bundle was built from

The agent's own commands do not see the bundled Node: the launcher names it in
JUGGLER_NODE and leaves PATH alone. This build runs the engine only in Node; the
desktop app and the WebKitGTK engine host are in the desktop tarball.

Running Juggler headless: https://github.com/juggler-ai/juggler/blob/main/docs/headless-linux.md
EOF

# The stage may sit on a Windows filesystem, which keeps no execute bits, so
# modes are set in the archive: 0644 for the documents, 0755 for what runs.
name="juggler-headless-${version}-linux-${goarch}.tgz"
tarflags=(--force-local -C "$stage" --owner=0 --group=0 --numeric-owner)
tar "${tarflags[@]}" --mode=0644 -cf "$stage.tar" LICENSE README.txt BUNDLE_INFO node/LICENSE
tar "${tarflags[@]}" --mode=0755 -rf "$stage.tar" juggler bin node/bin
gzip -9n < "$stage.tar" > "$out/$name.part"
mv "$out/$name.part" "$out/$name"
(cd "$out" && sha256sum "$name" > "$name.sha256")

echo "→ $out/$name ($(du -h "$out/$name" | cut -f1)), $(tr '\n' ' ' < "$stage/BUNDLE_INFO")"
