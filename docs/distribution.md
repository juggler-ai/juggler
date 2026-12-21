# Distribution: two binaries, one unit

Juggler is two programs, not one:

- **`juggler`** (`juggler.exe` on Windows) — the headless command-line server.
  It does all the work: HTTP/WebSocket server, session store, tool execution.
- **Juggler app** (`juggler-app.exe`) — the native desktop app. It owns the
  windows and is otherwise a thin client pointed at a server.

These two are versioned and shipped **together, as one indivisible unit**. The
desktop app locates its server as a sibling file on disk (`serverBinPath()`) and
spawns it, so the app always runs a server of its *exact* build. Mixing an app
from one release with a server from another is never a supported configuration,
and every distribution channel is built to make that impossible.

## Why they must stay in lock-step

The app and server speak a private protocol over HTTP/WebSocket that is not
promised to be stable across versions. The document format, the engine command
mailbox, and the session-store shape all evolve together. Pinning the app to the
server that ships beside it removes a whole class of "works on my machine"
version-skew bugs: there is only ever one pairing that has been tested.

## Channels

Every channel installs both binaries into a single location so the app's
sibling lookup resolves the matching server.

### macOS — `.dmg`

The `.dmg` contains `Juggler.app`, a normal drag-to-Applications bundle. Both
binaries live *inside* the bundle — the app in `Juggler.app/Contents/MacOS/`,
the server in a background bundle of its own,
`Juggler.app/Contents/Helpers/JugglerServer.app` — so the app and its server
can never be separated: moving or copying the app moves both.
Launching the app spawns the bundled server automatically. To run the server
from a terminal, link `Juggler.app/Contents/Helpers/juggler` onto your `PATH`;
that path stays put across updates.

> **Opening on macOS.** Downloaded builds are quarantined by Gatekeeper. The
> first time you open Juggler, right-click (or Control-click) the app → **Open**
> → **Open**, or go to **System Settings → Privacy & Security → Open Anyway**.
> After the first launch it opens normally.

### Windows — installer

`Juggler-<version>-setup.exe` (built with Inno Setup, see
`packaging/windows/juggler.iss`) writes `juggler-app.exe` and `juggler.exe` into
one install directory as siblings and can add `juggler` to your `PATH`. Because
they land in the same directory in a single install step, the two never drift
apart. Uninstalling removes both.

### Linux — tarball

The tarball for each architecture contains `juggler`, the terminal server, and
`juggler-app`, the GTK desktop client. Keep them in the same directory so the
app can find and launch its matching server.

Beside them, `install.sh` adds Juggler to your application menu: it writes
`studio.juggler.Juggler.desktop` under `~/.local/share/applications`, pointing
at the `juggler-app` next to it, and copies the icons from `icons/` into
`~/.local/share/icons/hicolor`. The desktop takes a window's icon from that
entry, so without it Juggler's windows show a generic icon. Run it again after
moving the directory; `./install.sh --uninstall` removes both. A distribution
package should install the same entry and icons system-wide instead.

The official build updates itself in place, replacing both binaries in that
directory, as long as you can write to it. Unpacked somewhere you can't (as
root into `/opt`, say), it only tells you when a new version is out.

### macOS — Homebrew cask

```sh
brew install --cask juggler-ai/tap/juggler
```

The cask installs the release's `.app` bundle, both binaries inside it, and
links the bundled `juggler` server onto your `PATH`; it never installs the two
halves independently. Juggler updates the bundle in place itself, so the cask
declares `auto_updates` and `brew upgrade` leaves it alone unless asked with
`--greedy`. Apple Silicon and macOS 14 or later only, as for the DMG.

### Planned: winget

A winget package (Windows) is planned. It will run the same installer as above,
so it inherits the same lock-step guarantee.

## Packaging Juggler for a package manager

A package manager (Nix, a distro package, Homebrew) owns the files it installs,
so Juggler must not replace itself. Set `JUGGLER_UPDATES_MANAGED_BY` to the
package manager's name in the environment Juggler runs in, or pass
`--updates-managed-by <name>` to the server or to `juggler serve`:

```sh
JUGGLER_UPDATES_MANAGED_BY=Nix juggler
```

Juggler then never downloads or installs an update. It still tells the user when
a new version is out, and says to update through the named package manager. The
user can turn those notices off in Settings → Updates.

## The invariant, restated

However Juggler reaches your machine, the desktop app and its server arrive and
install as one unit, in one place, and the app spawns the server sitting beside
it. Never install, package, or update the two halves separately.
