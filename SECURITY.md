# Security

Juggler is a local AI coding agent that runs as a web server on your machine.
This document describes its trust model and how to report vulnerabilities.

## Trust model

### Default (localhost-only)

Juggler runs one server per machine (`juggler serve`, which the desktop app
and `juggler` in a terminal start on demand). It binds to all interfaces, but
a LAN gate rejects any request from a non-loopback IP with 403 **by default,
every time the server starts** unless you have chosen otherwise (below). Out of
the box nothing off your machine can reach it. Each project's session runs in a
child process that listens on loopback alone; callers from elsewhere reach it
only through the server. The browser UI is served to you as the machine's only
user; there is no login. That is the trust assumption: the sessions page, at
the server's root, hands its control token to anything on this machine that
loads it, so any process on the machine — under your account or another one —
can connect and drive the agent as you. Don't run Juggler on a machine you
share with users you don't trust.

### LAN access (opt-in, paired devices)

LAN exposure is never a silent default. You turn it on explicitly — Start LAN
access on the sessions page or in a session's Settings → Connectivity,
`juggler server lan on`, or
`juggler serve --lan` —
after deciding the network is trusted. Only this machine can turn it on or off,
or stop the server. A server starts with it off unless you have ticked "Start
whenever Juggler starts" for it on the sessions page or in Settings →
Connectivity (saved as
`connectivity.lanOnLaunch` in `~/.juggler/settings.json`), which then applies
to every start of the server, from the desktop app or a terminal. Only a viewer
on this machine can change that choice. Once on, the LAN gate accepts connections from non-loopback
addresses on the same network, and the sessions page and Settings →
Connectivity show each address with a scannable QR code. The server also
answers on the network for a name of its own, `juggler-<computer>.local`
(`-2` and so on when another machine already answers for it, which the
server finds out by asking for the name itself), and leads with that name
once it has heard its own addresses answer for it; the IP addresses follow,
under "If the name doesn't open". A device that opened an IP address moves
itself onto the name when it can reach it there, keeping its pairing, so it
keeps working when this machine's IP address changes. Before it moves, it
checks that the name answers with this machine's id; that id is public, so
the check guards against a mistake, not against another device on the
network answering for the name. So a device pairs at the address it opened,
never at the name, and moves on a one-minute ticket that only its own
address can spend: a device answering for the name in this machine's place
gets nothing it can use here, though it could show a page of its own. Phones that cannot resolve `.local` names
(Android 11 and older) stay on the IP; a DHCP reservation on your router keeps
that address fixed.

In LAN mode:

- **Every device off this machine pairs once.** The address is no secret: it
  is this machine's IP and port (3939 by default), which any device on the
  network can find. A device that reaches it unpaired gets only the pairing
  page, which pairs it one of three ways:
  - **A one-time code** shown on this machine (Pair a device, or `juggler
    server pair`) or on a device already paired with it (Pair a device). A
    code is eight characters, works once, and expires after five minutes;
    redeeming is limited to a few tries a minute.
  - **Asking to connect.** The device shows a two-digit number, and its
    request appears at the top of Connectivity on this machine and on every
    device paired with it (and in `juggler server requests`). It is let in
    only when someone types that number there, or runs `juggler server
    approve <number>`; the number is shown nowhere but on the device
    itself, so approving means looking at it. A wrong number declines the
    request. A request lasts while the device keeps waiting on it, and ends
    45 seconds after it last asked for an answer; one waits per address,
    sixteen in all, and an address may ask five times a minute. Every IPv6
    address in one /64 counts as one address, for this and for code tries.
    Through a tunnel, each peer-to-peer link counts as an address, as does
    each client address a relay names; a relay that names none puts its
    callers all at one address. Decline all clears every waiting request at
    once. Someone on the network with many addresses can still keep the
    slots full while they keep waiting: that stops others asking, not
    pairing with a code. Approving is open to
    the same callers as minting a code, and mints one that only the device
    holding the request's secret receives.

  - **The pairing password**, when you have set one (Pairing password under
    New devices, on this machine only, or `juggler server password
    set`). The pairing page then asks for it first. It pairs a device and
    does nothing else: no request is let in on the password, and devices
    already paired keep their own credentials when it changes or is
    cleared, unless you tick "Also remove the devices paired with the old
    password". The password never crosses the network: the device and the
    server run SPAKE2+ (RFC 9383, P-256) over it, so someone reading the
    traffic learns nothing they can test guesses against offline. The
    server keeps only SPAKE2+'s verifier, in `~/.juggler/pairing.json`
    (mode 0600), from which the password can be found only by guessing
    offline against PBKDF2; if that file cannot be read, password pairing
    is refused. Each guess is counted before the server answers it: five
    from one caller in 15 minutes, twenty from all callers in an hour, on
    every way in together, and after 100 guesses that paired nothing since
    the last that did, password pairing pauses until you turn it back on
    on this machine (codes and asking to connect keep working). So anyone
    who can reach the pairing page can pause password pairing, and the
    Pairing password row says where the tries came from. **On plain-HTTP LAN, someone
    who can change the network's traffic (not only read it) can rewrite the
    pairing page and capture the password as it is typed**, as they can
    already drive any paired device's page. Use a password you use nowhere
    else; the one suggested is four random words.

  Every way, pairing gives the device its own credential, kept in an
  HttpOnly cookie a page's script cannot read, which it presents on every
  request from then on. Removing a device does not stop it pairing again if
  it knows the pairing password: change the password too.
- **A paired device can use the agent.** It can list, open, run and stop
  sessions, open new ones in any folder your user can read, and create
  folders. Pairing is machine-wide: a device is paired with every session on
  the machine, not one project. A paired device can also pair further devices.
- **Devices are listed and removed** under Who can connect in Settings →
  Connectivity, on the sessions page, or with `juggler server devices`. The
  list shows when each was last seen and which device added it. Removing a
  device ends its open connections at once, and its next request is refused.
  A device unused for 180 days is removed by itself. The list also shows
  how each was paired, and marks a browser **stranded** when every IP
  address it has used is one this machine no longer has (a name never
  strands it, nor does the desktop app, which keeps its own credential):
  Remove stranded devices clears those, and a stranded device unused for 30
  days is removed by itself, not straight away, as DHCP often hands the old
  address back. A remote viewer can
  Forget this device, which unpairs only itself. Credentials are kept in
  `~/.juggler/devices.json` (mode 0600) as hashes only.
- **LAN access is plain HTTP.** Pairing stops people walking in; it does not
  encrypt. Anyone who can read the network's traffic can read what a session
  shows and replay a device's cookie. Reaching the machine over Tailscale
  (below) is encrypted.
- A LAN caller is always a **remote** viewer: it cannot take the in-process
  engine slot, rearrange this machine's windows (a session's stored UI
  preferences), switch LAN access, tunnels or what opens at start, or stop the
  server. Everything else a session offers it can use as you can, settings
  included: it can change your global settings and provider configuration,
  and the allowed host names (below), which take effect at the server's next
  start.
- The WebSocket upgrader rejects connections whose `Origin` header does not
  match the request `Host`. This stops a different web page the user (or a
  LAN peer) is browsing from opening a socket and silently driving the
  agent. Browser clients that omit `Origin` (or non-browser clients) are
  still allowed; the LAN gate is the primary access control.
- Shell execution, file writes, and other side-effecting tools go through the
  **UI approval flow** (see "Shell execution" below for what runs without a
  prompt). A prompt waits for a click in a connected window or browser, and
  every connected client sees and can answer it — so every device you pair
  can approve tool calls.

#### Letting devices in without pairing (opt-in, never saved)

While LAN access is on, "Let devices on this network in without pairing"
(under LAN access, on this machine only) or `juggler server lan open` (which
asks you to type `open` unless given `--yes`) opens it to anyone on this
network, after a warning that says what that gives them. While it is open:

- **Who is let in.** Only a LAN caller whose address is in a private range
  (RFC 1918, a unique-local IPv6 address, or IPv4 link-local), inside the
  subnet of one of this machine's own interfaces (not a VPN's
  point-to-point link), and outside Tailscale's ranges. A caller through a
  tunnel or the tailnet still pairs, and so does one through a reverse
  proxy that says it forwards (or that names your proxy's host); a public
  address is never let in, so a machine sitting directly on the internet
  does not take the internet for its LAN. Two things it cannot tell apart
  from a device on this network: a router that forwards a port to this
  machine from the internet and replaces the caller's address with its own,
  and a container or virtual machine on one of this machine's own virtual
  networks (Docker's bridge, a VM's host-only network). Don't open it while
  either applies.
- **What they get.** They act as you, as a paired device does, under a
  credential named for their address. The pairing pages refuse them: they
  cannot pair another device or let in a device asking to connect there.
  But acting as you, they can run commands that could leave a way back in
  (`juggler server devices add`, a password, an SSH key), so after closing
  it, check Who can connect. Each new address is logged, and
  Who can connect lists them under "Let in without pairing", each with a
  Remove that ends its connections and keeps it out while it stays open.
  A warning band says it is open, on the sessions page and in Settings →
  Connectivity.
- **How long.** It is never saved. Switching LAN access off, or back to
  paired devices only, closes it and ends every connection it let in; the
  server stopping closes it too, so every start begins with paired devices
  only, even with "Start whenever Juggler starts".

LAN access is plain HTTP, so while it is open anyone on the network can also
read what your sessions show. Open it only on a network where you trust
every device.

### Behind a reverse proxy (opt-in, by name)

The server refuses requests whose `Host` is a public DNS name. That stops
DNS rebinding, where a page on a domain the attacker controls points that
domain at your machine. A reverse proxy on the same machine, such as caddy,
forwards its own public name as `Host`, so you name it explicitly (this
machine's own Tailscale name is the exception, below): `--allow-host <name>` (repeatable), or
`connectivity.allowedHosts` in `~/.juggler/settings.json`. Only exact names
are accepted, never wildcards. Name only a host whose DNS you control.

The proxy connects over loopback, but a request arriving that way under an
allowed name is treated as a **remote** viewer, with a LAN caller's limits
(above), and pairs like one: each device that reaches the server through the
proxy pairs once, with a code, the pairing password or by asking to connect,
and is never let in without pairing. The server cannot tell whether a proxy strips
identity headers a client forged, so it believes none, except `tailscale
serve`'s under the exact conditions below. The proxy's own access control is
an extra layer, not the only one. LAN access is still opt-in: the name only
lets requests through the proxy itself, not a LAN client that sends it.

A remote caller's sessions page never carries the machine's control token:
it carries a grant, minted for that page load and bound to the device that
loaded it, which stops working when the device is removed.

### Tailscale

While Tailscale is running on this machine, its own MagicDNS name
(`<machine>.<tailnet>.ts.net`) is allowed as a host without `--allow-host`;
no other tailnet name is. `tailscale serve --bg 3939`, which Settings →
Connectivity and the sessions page offer to run, then publishes the server on
your tailnet over HTTPS without opening it to the physical network.

- **Your own devices connect without pairing** through serve: a request whose
  `Tailscale-User-Login` header is the login this machine is signed in to
  Tailscale with (read from `tailscale status --json` every minute) is let in
  as you. The header is believed only when the request arrived on loopback,
  under this machine's own MagicDNS name, and is not a Funnel request. Serve
  removes any copy a client sent before setting its own, and only a process
  on this machine can make a loopback request, which can read the control
  token anyway.
- **Everyone else pairs:** people the machine is shared with (their own
  login), tagged devices, Funnel callers, every caller on a machine that is
  itself tagged, and anyone using the machine's tailnet address
  (`100.x.y.z:3939` or its MagicDNS name on the server's port) with LAN access
  on, who is an ordinary LAN caller.
- **"Let my own Tailscale devices in without pairing"** in Settings →
  Connectivity turns this off, so serve's callers pair too; it is changed
  from this machine only. Serve names the login, not the device, so a lost
  device is removed in Tailscale's admin console. Turning the switch off, or
  the machine's Tailscale login changing, ends the connections let in that
  way.

### WAN access (not in this build)

A build from this repository has no built-in WAN (internet) exposure mechanism
— its reach is localhost and, when you opt in, your LAN. The machine server does
expose a tunnel-mode registry seam through which a wrapping distribution can
register WAN transports (the official binaries do). A tunnel is opened only from
this machine, one at a time. None is open when the server starts unless
`--tunnel` names one, or a mode is saved to start with it
(`connectivity.wanOnLaunch`, chosen from this machine only). A tunnel's link
alone grants nothing: like a LAN caller, every device that arrives through one
pairs once before it can use the server (with a code, the pairing password,
whose guesses share one budget with every other way in, or by asking; never
without pairing, even while LAN access is open to its network), and a removed device is
refused there too. Anything
arriving through one is subject to the same invariants this codebase enforces
for every remote caller: it is tagged as remote ingress, admitted only while
that tunnel is open, reaches sessions only as a viewer, and is refused the
in-process engine WebSocket role, switching LAN access, tunnels or what opens
at start, reading the tunnel's link, and stopping the server — a remote client
can never claim the engine slot, even though such traffic reaches a session
over loopback. Closing the tunnel ends its connections. The trust properties of
any specific WAN mode are documented by the distribution that ships it.

### Connecting the desktop app to another server

Change server, in the header of the sessions page a desktop window shows,
points that window at another machine's server by URL. That server then
supplies everything the window shows and sees everything you do in it, and its
commands run on that machine, not yours. What its pages may ask of the desktop
app is limited to their own window: its title, colour and window controls,
moving between that server's sessions and its sessions page, opening a board
window on the same server, opening http and https links in your browser,
offering a download through the Save dialog, and quitting. They are refused the
app's language and zoom, file and folder pickers and dropped folders (which
would reveal local paths), the updater, finding or switching servers, and
restarting this machine's server. Connect only to servers you trust.

The window's sessions page stays this machine's own, with the other server's
sessions page framed below its header: only this machine's page offers Change
server. The framed page gets a credential of its own, with exactly the powers
above, and never the one this machine's page holds. A server lets its sessions
page be framed only by a page on the viewer's own loopback, and this machine's
page frames only the server the window is on. A server too old to be framed is
shown in the whole window instead, with the same limits.

A server that asks devices to pair is paired with once per server: this
machine's sessions page asks that server to let this computer in, showing
the number to type there, or takes a code or the server's pairing password
(run as SPAKE2+ by the app itself), and the app keeps the
credential it gets in `~/.juggler/paired-servers.json` (mode 0600), never
handing it to a page. The framed page and every window on that server are
let in on a one-time ticket the app asks the server for, good for 60
seconds. A window that lands on the server's own pairing page hands pairing
to the app, so the computer is paired once rather than per window.

The app keeps each credential under the other server's machine id, which
any host on the network can claim. So before it sends a credential, the app
has the server prove the id: the server signs a fresh nonce, bound to the
address the app dialled, with the identity key whose certificate's SHA-256 is
the id. A server that cannot prove it is sent nothing, and the window says
so.

The servers Change server lists as found on your network are the ones
announcing themselves there (a server does while its LAN access is on), and
anyone on the network can make such an announcement. So the app lists a server
only while it answers at the address it announced, shows that address beside
its name, and connects to it only when you choose it.

While a window shows that list and Tailscale runs on this machine, the app
also reads its tailnet's peers from `tailscale status --json`, at most every
30 seconds, and lists the Juggler servers it finds there under "On your
tailnet". It probes at most 64 online peers, skipping phones and tablets,
including nodes other people share into your tailnet (listed under their
owner's login): for each, `https://<peer name>/api/version` (the peer runs
`tailscale serve`) and `http://<peer 100.x address>:<port>/api/version` (its
LAN access is on). Nothing but those `GET /api/version` requests is sent
until you choose a server, and nothing is probed while no window shows the
list. A shared node's owner may see the probes in their Tailscale logs. A
server found more than one way is one row, matched by its machine id, and is
reached through serve first, then its tailnet address, then its LAN address.
On your own devices, Tailscale is the address that never changes: through
serve they connect without pairing, and a tailnet address never strands a
pairing.

### Sessions share one origin (by design)

Every session's UI is served from the server's own address, under its
project's link `/p/<key>/`, and the sessions page at `/` carries the server's
control token for a viewer on this machine, or a grant tied to the device for
one elsewhere (a paired device, or your own Tailscale login). To the
browser they are all one origin. So script
running in any session's page — for example an extension you installed in
`~/.juggler/extensions` — can read the sessions page and other sessions'
pages and act through them: list, open and stop sessions, and use the control
API. In a page opened on this machine that includes switching LAN access and
tunnels; in a page opened from elsewhere it does not.

This is no wider than what such script already has. A session's page holds
that session's API token, which runs tools as your user, and a session opened
on this machine can already switch LAN access and tunnels from Settings →
Connectivity. Trust an extension as you would any program you run. HTML file
previews (and any project file opened from its URL), and the frame that runs
untrusted JavaScript for the agent, load sandboxed without same-origin access,
so they do not share the origin. A preview can still read the session token in
its own URL and carry it off in a URL it loads an image or script from.

A web preview (a dev server a session shows through `/p/<key>/preview/`) is
framed sandboxed, so its requests carry no device cookie. The server admits
them on the preview secret in their address alone, which only someone who
could open the session ever sees, and which reaches the previewed dev server,
not the agent. So a removed device that kept a preview's address can still
reach that preview until the session restarts.

## What the agent can do

The agent can read and write files in the project directory and below (outside
it only with your approval or under a folder you granted the conversation);
spawn shell subprocesses with the privileges of the user running Juggler; and
call out to whichever LLM providers you have configured credentials for.

### Out-of-project file reads

When you @-mention an absolute path in the browser UI (e.g.
`@/etc/hosts`), the `userInitiated=true` flag is passed to the file-read
operation and the read is permitted even though the path is outside the
project directory. **This is by design** — it lets you point the agent at
config files and other context — but it does mean an LLM acting on your
behalf can be steered toward arbitrary readable files via a crafted
@-mention. Every such read is logged at INFO level for audit. The LLM
itself cannot set the flag: its own file tools read outside the project only
with your approval for that read or under a folder you granted, and a shell
command (below) is not confined to the project at all. Your skill folders
(`skills` in Juggler's config folder and in `~/.agents`) are the exception:
they are readable without asking, so a loaded skill's own files can be read.
Writing there still asks.

### Shell execution

Shell commands run with the full privileges of the user running Juggler. The
server contains a tiny "obvious foot-gun" filter (`bestEffortShellSanityCheck`
in `cmd/juggler/ops/shell_command_parse.go`) that rejects a hard-coded list of
patterns like `rm -rf /`. **This is not a security control** — it is trivial
to bypass and exists only to catch accidental destructive copy-pastes. The
real safety net is the UI approval modal: with the default strategy, a shell
tool call waits for you to click approve unless it is a command the built-in
analyser recognises as read-only and confined to the project (or a folder you
granted), or a rule or setting you saved allows it. The YOLO
strategy approves without asking, the Auto-approve strategy lets a reviewing
model decide, and `juggler run` uses YOLO unless told otherwise. A hook file in
`~/.juggler/hooks/` can deny or ask about a command but never allow one; an
extension's hook can allow one.

### Changing the server's exposure (by design)

The agent can do anything your user can do on this machine, and widening the
server's network exposure is one of those things. The server lets any caller
on this machine turn LAN access or a tunnel on, choose what opens when it
starts, open LAN access to anyone on the network without pairing
(`juggler server lan open --yes`), mint pairing codes, set or clear the
pairing password (`juggler server password set`), approve a device asking to connect (`juggler
server approve`, given the number the device shows), pair a device outright
(`juggler server devices add`, which prints its credential), and shut it
down, provided it presents
the control token. That token
is in `~/.juggler/server.json`, readable only by your user — which includes
every command the agent runs — and in the sessions page the server hands any
caller on this machine. So an agent turn, for example one steered by a
prompt injection in content it reads, can turn on LAN access or a tunnel,
exposing every session on the machine, read back the link, let every
device on the network in without pairing, set a pairing password it knows,
and pair a device of its own choosing. Every device it pairs appears under Who can connect.

What stands in the way:

- **Approval.** With the default strategy, a shell command that reads that
  file or calls the server waits for your approval unless a rule you saved
  allows it. The YOLO strategy approves such commands without asking, the
  Auto-approve strategy lets a reviewing model approve them, and a broad
  saved rule allows them outright. A hook in `~/.juggler/hooks/` can deny or ask about
  matching commands. The agent's web fetch and search tools refuse loopback
  and private addresses, so they cannot reach the server.
- **The header's network button** shows how many other clients are connected
  to the session you are viewing. It does not show whether LAN access or a
  tunnel is on, or who is connected to other sessions. Whether LAN access
  or a tunnel is on is shown in Settings → Connectivity and, on this
  machine, on the sessions page.
- **Isolation.** Run untrusted material — repositories, documents, web
  content you point the agent at — in a sandboxed environment (a container
  or VM). A separate user account on the same machine is not enough: as
  above, any account on the machine can drive the agent as you.
  [docs/sandboxing.md](docs/sandboxing.md) covers a lighter option, running
  Juggler or one MCP server under the nono sandbox, and what that does not
  isolate.

### Credentials

Provider API keys live in `~/.juggler/credentials.json` (written with mode
0600). Juggler never logs credential values. Be aware that any tool the
agent runs (a shell command, a file read) can see your environment and home
directory, including these credentials.

## Reporting a vulnerability

Please report security issues privately rather than opening a public issue.

- Email: info@juggler.studio

Include a description, reproduction steps, and an indication of impact. We'll
acknowledge within a few days and coordinate a fix and disclosure timeline
with you.

## Supported versions

Only `main` is supported. There is no LTS or backport policy.
