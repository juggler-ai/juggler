//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"bufio"
	"cmp"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path/filepath"
	"strings"
	"text/tabwriter"
	"time"

	"juggler/internal/qrsvg"
	"juggler/internal/userpaths"
)

// The command line's view of the machine server: `juggler server
// status|sessions|stop|relaunch|lan|tunnel|pair|password|requests|approve|devices` and `juggler open <project>`. Each finds the running
// server the way any client on this machine does (Connect) and drives the
// control API. None starts a server.

// CLIEnv is where a CLI command reads and writes, and how it opens a URL in a
// browser. A nil Stdin reads nothing.
type CLIEnv struct {
	Stdin          io.Reader
	Stdout, Stderr io.Writer
	OpenBrowser    func(url string) error
}

// ErrNoServer is every command's answer when no machine server is running.
var ErrNoServer = errors.New("no Juggler server is running on this machine; start one with `juggler serve`")

// cliTimeout bounds one control-API call other than an open: the longest
// answers once its work is done (a stop waits out its child's exit). An open
// has no such bound (OpenSession). A call that outlasts it is ErrServerSlow.
const cliTimeout = defaultChildProgressWindow + 10*time.Second

const serverUsage = `Usage: juggler server <command>

Commands:
  status                 Show the running server: address, version, sessions.
  sessions [--json]      List its sessions.
  stop [<id|project>]    Stop one session, or with no argument the whole server.
  relaunch               Stop the server and every session, and start it again
                         from the build installed now, as it was run.
  lan [on|off]           Show LAN access, or switch it. While it is on, other
                         devices on this network reach the server, and each
                         pairs once (server pair, or server approve when it
                         asks) before it can use it. A server starts with it
                         off, unless serve --lan or Settings → Connectivity
                         says to start it. on shuts the open door.
  lan open [--yes]       Let any device on this network use Juggler as you
                         without pairing, until LAN access is switched off or
                         the server stops. Asks you to type open, unless
                         --yes. Do this only on a network where you trust
                         every device.
  tunnel [<mode>|off]    Show the tunnel and the modes this build has, or open
                         one in a mode, or close it. While one is open, anyone
                         with its link reaches the server, and each device
                         pairs once before it can use it. A server starts
                         with none open, unless serve --tunnel or Settings →
                         Connectivity names one.
  pair [--next <path>]   Print a code that pairs another device with this
                         server, good once for five minutes, with the
                         addresses to use it at and a QR code of the first.
                         Once paired, the device opens <path> (default /).
  password [status]      Show whether a pairing password is set. With one, a
                         device pairs by typing it on the pairing page.
  password set [--generate] [--remove-old]
                         Set the pairing password, typed without echo (or
                         read from a line of stdin), or with --generate four
                         random words, printed once. Use a password you use
                         nowhere else. --remove-old also unpairs the devices
                         paired with the password before.
  password clear [--remove-old]
                         Clear the pairing password.
  password resume        Turn password pairing back on after too many wrong
                         tries paused it.
  requests               List the devices asking to connect.
  approve <number>       Let in the device asking to connect whose screen
                         shows <number>.
  devices [list]         List the devices paired with this server.
  devices add <name>     Pair a device with no code, and print its credential
                         once, for a script to send as a Bearer token.
  devices rename <id> <name>
                         Rename a paired device.
  devices remove <id>|--all
                         Unpair one device, or every one.
`

// RunServerCommand runs `juggler server <verb>` and returns its exit code.
func RunServerCommand(args []string, env CLIEnv) int {
	if len(args) == 0 {
		fmt.Fprint(env.Stderr, serverUsage)
		return 2
	}
	verb, rest := args[0], args[1:]
	switch verb {
	case "status":
		return cliStatus(env)
	case "sessions":
		fs := flag.NewFlagSet("server sessions", flag.ContinueOnError)
		fs.SetOutput(env.Stderr)
		asJSON := fs.Bool("json", false, "Print the sessions as JSON")
		if err := fs.Parse(rest); err != nil {
			return 2
		}
		return cliSessions(env, *asJSON)
	case "stop":
		if len(rest) > 1 {
			fmt.Fprint(env.Stderr, serverUsage)
			return 2
		}
		if len(rest) == 0 {
			return cliShutdown(env)
		}
		return cliStopSession(env, rest[0])
	case "relaunch":
		if len(rest) > 0 {
			fmt.Fprint(env.Stderr, serverUsage)
			return 2
		}
		return cliRelaunch(env)
	case "lan":
		switch {
		case len(rest) == 0, len(rest) == 1 && (rest[0] == "on" || rest[0] == "off" || rest[0] == "open"):
		case len(rest) == 2 && rest[0] == "open" && rest[1] == "--yes":
		default:
			fmt.Fprint(env.Stderr, serverUsage)
			return 2
		}
		return cliLAN(env, rest)
	case "tunnel":
		if len(rest) > 1 {
			fmt.Fprint(env.Stderr, serverUsage)
			return 2
		}
		return cliTunnel(env, rest)
	case "pair":
		fs := flag.NewFlagSet("server pair", flag.ContinueOnError)
		fs.SetOutput(env.Stderr)
		next := fs.String("next", "/", "The path the paired device opens")
		if err := fs.Parse(rest); err != nil || fs.NArg() > 0 {
			return 2
		}
		return cliPair(env, *next)
	case "devices":
		return cliDevices(env, rest)
	case "password":
		return cliPassword(env, rest)
	case "requests":
		if len(rest) > 0 {
			fmt.Fprint(env.Stderr, serverUsage)
			return 2
		}
		return cliRequests(env)
	case "approve":
		if len(rest) != 1 {
			fmt.Fprint(env.Stderr, serverUsage)
			return 2
		}
		return cliApprove(env, rest[0])
	default:
		fmt.Fprintf(env.Stderr, "juggler server: unknown command %q\n\n%s", verb, serverUsage)
		return 2
	}
}

// RunOpenCommand runs `juggler open [--browser] <project>`: it opens (or finds)
// the session for the folder and prints its URL once the session is running,
// requiring a running machine server. The folder is
// taken as typed: relative to where the command runs, or under ~.
func RunOpenCommand(args []string, env CLIEnv) int {
	fs := flag.NewFlagSet("open", flag.ContinueOnError)
	fs.SetOutput(env.Stderr)
	browser := fs.Bool("browser", false, "Also open the session in the default browser")
	fs.Usage = func() {
		fmt.Fprint(env.Stderr, "Usage: juggler open [--browser] <project folder>\n\n"+
			"Opens a session for the folder on this machine's Juggler server and prints its URL.\n")
	}
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if fs.NArg() != 1 {
		fs.Usage()
		return 2
	}
	project, err := cliPath(fs.Arg(0))
	if err != nil {
		fmt.Fprintf(env.Stderr, "juggler open: %v\n", err)
		return 1
	}
	c, err := Connect(ConnectOptions{})
	if err != nil {
		if errors.Is(err, ErrNoServer) {
			fmt.Fprintln(env.Stderr, "juggler open: no Juggler server is running; start one with `juggler --project <folder>`, which also opens that folder's session.")
			return 1
		}
		return cliFail(env, "open", err)
	}
	sess, _, err := c.OpenSession(project)
	if RelaunchNeeded(err) {
		fmt.Fprintf(env.Stderr, "juggler open: another build of Juggler is installed in place of the server running here, which opens no sessions until it is relaunched. "+
			"Relaunch it with `juggler server relaunch`%s", relaunchStops(c))
		return 1
	}
	if err != nil {
		return cliFail(env, "open", err)
	}
	url := c.SessionURL(sess)
	fmt.Fprintln(env.Stdout, url)
	if *browser && env.OpenBrowser != nil {
		if err := env.OpenBrowser(url); err != nil {
			fmt.Fprintf(env.Stderr, "juggler open: could not open a browser: %v\n", err)
			return 1
		}
	}
	return 0
}

func cliStatus(env CLIEnv) int {
	c, err := Connect(ConnectOptions{})
	if err != nil {
		return cliFail(env, "server status", err)
	}
	var st statusResponse
	if err := c.do(http.MethodGet, "/status", nil, &st); err != nil {
		return cliFail(env, "server status", err)
	}
	noun := "sessions"
	if st.Sessions == 1 {
		noun = "session"
	}
	lan := "off"
	if st.LAN {
		lan = "on (juggler server lan for its addresses)"
	}
	fmt.Fprintf(env.Stdout, "Juggler server %s at http://%s/\npid %d, up %s, %d %s\nLAN access: %s\n",
		st.Version, st.Addr, st.PID, time.Since(st.StartedAt).Round(time.Second), st.Sessions, noun, lan)
	if st.InstalledBuild != "" {
		fmt.Fprintf(env.Stdout, "Another build is installed (%s); juggler server relaunch takes it up.\n", st.InstalledBuild)
	}
	return 0
}

// cliRelaunch relaunches the server, held to what it holds as it is asked
// (RelaunchIf), as a restart the user agreed to is, and waits for it to answer
// again.
func cliRelaunch(env CLIEnv) int {
	c, err := Connect(ConnectOptions{})
	if err != nil {
		return cliFail(env, "server relaunch", err)
	}
	occ, err := c.Occupancy()
	if err != nil {
		return cliFail(env, "server relaunch", err)
	}
	var busy *OccupiedError
	switch err := c.RelaunchIf(occ); {
	case errors.As(err, &busy):
		fmt.Fprintf(env.Stderr, "juggler server relaunch: the server took on more while it was asked (%s); nothing was stopped. Run it again to relaunch it as it is now.\n", describeStops(busy.Now))
		return 1
	case err != nil:
		return cliFail(env, "server relaunch", err)
	}
	fmt.Fprintf(env.Stdout, "Relaunching the Juggler server at http://%s/ and stopping its sessions.\n", c.addr)
	next, ok := c.AwaitRelaunched(ConnectOptions{})
	if !ok {
		fmt.Fprintf(env.Stderr, "juggler server relaunch: the server stopped and did not come back; see %s\n", serveLogPath())
		return 1
	}
	fmt.Fprintf(env.Stdout, "The Juggler server is back at http://%s/ (%s).\n", next.addr, next.Build)
	return 0
}

func cliSessions(env CLIEnv, asJSON bool) int {
	c, err := Connect(ConnectOptions{})
	if err != nil {
		return cliFail(env, "server sessions", err)
	}
	var list []Session
	if err := c.do(http.MethodGet, "/sessions", nil, &list); err != nil {
		return cliFail(env, "server sessions", err)
	}
	if asJSON {
		enc := json.NewEncoder(env.Stdout)
		enc.SetIndent("", "  ")
		if err := enc.Encode(list); err != nil {
			return cliFail(env, "server sessions", err)
		}
		return 0
	}
	if len(list) == 0 {
		fmt.Fprintln(env.Stdout, "No sessions are running.")
		return 0
	}
	tw := tabwriter.NewWriter(env.Stdout, 0, 0, 2, ' ', 0)
	fmt.Fprintln(tw, "ID\tSTATE\tLAST ACTIVE\tPROJECT")
	for _, s := range list {
		last := "-"
		if s.LastActive != nil {
			last = time.Since(*s.LastActive).Round(time.Second).String() + " ago"
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\n", s.ID, cliState(s), last, s.Project)
		if s.Error != "" {
			fmt.Fprintf(tw, "\t\t\t  %s\n", s.Error)
		}
		if s.RelaunchNeeded {
			fmt.Fprintf(tw, "\t\t\t  %s\n", "`juggler server relaunch` relaunches it, stopping every session.")
		}
	}
	if err := tw.Flush(); err != nil {
		return cliFail(env, "server sessions", err)
	}
	return 0
}

// relaunchStops ends a sentence offering `juggler server relaunch`: what
// relaunching c's server stops, a line each, or a full stop when it cannot
// say.
func relaunchStops(c *Client) string {
	occ, err := c.Occupancy()
	if stops := describeStops(occ); err == nil && stops != "" {
		return ", which stops:\n" + stops
	}
	return ".\n"
}

// cliState is what a session is doing: a running session is busy or idle, as
// the sessions page says it, or not answering when its child did not answer
// the latest poll (Session.Unanswered).
func cliState(s Session) string {
	if s.State != SessionRunning {
		return string(s.State)
	}
	if s.Unanswered {
		return "not answering"
	}
	if s.Busy {
		return "busy"
	}
	return "idle"
}

func cliShutdown(env CLIEnv) int {
	c, err := Connect(ConnectOptions{})
	if err != nil {
		return cliFail(env, "server stop", err)
	}
	if err := c.do(http.MethodPost, "/shutdown", nil, nil); err != nil {
		return cliFail(env, "server stop", err)
	}
	fmt.Fprintf(env.Stdout, "Stopping the Juggler server at http://%s/ and its sessions.\n", c.addr)
	return 0
}

// cliLAN shows LAN access, or with "on" or "off" switches it first, and says
// where other devices connect from while it is on.
func cliLAN(env CLIEnv, args []string) int {
	c, err := Connect(ConnectOptions{})
	if err != nil {
		return cliFail(env, "server lan", err)
	}
	var st lanResponse
	switch {
	case len(args) == 0:
		err = c.do(http.MethodGet, "/lan", nil, &st)
	case args[0] == "open":
		if len(args) == 1 {
			if err := c.do(http.MethodGet, "/lan", nil, &st); err != nil {
				return cliFail(env, "server lan", err)
			}
			if !confirmOpenDoor(env, st.Networks) {
				fmt.Fprintln(env.Stderr, "juggler server lan: nothing was changed.")
				return 1
			}
		}
		err = c.do(http.MethodPut, "/lan", map[string]bool{"open": true}, &st)
	case args[0] == "on":
		err = c.do(http.MethodPut, "/lan", map[string]bool{"enabled": true, "open": false}, &st)
	default:
		err = c.do(http.MethodPut, "/lan", map[string]bool{"enabled": false}, &st)
	}
	if err != nil {
		return cliFail(env, "server lan", err)
	}
	if !st.Enabled {
		fmt.Fprintln(env.Stdout, "LAN access is off: the server accepts connections from this machine only.")
		return 0
	}
	if st.Open {
		fmt.Fprintln(env.Stdout, "LAN access is OPEN TO ANYONE on this network: any device on it uses Juggler as you, without pairing, until LAN access is switched off (juggler server lan on shuts it to paired devices) or the server stops.")
		for _, oc := range st.OpenCallers {
			fmt.Fprintf(env.Stdout, "  let in: %s (last %s)\n", oc.Address, oc.LastSeen.Local().Format("15:04"))
		}
	} else {
		fmt.Fprintln(env.Stdout, "LAN access is on: devices on this network reach the server, and each pairs once: it asks to connect (juggler server approve), or uses a code (juggler server pair).")
	}
	if len(st.URLs) == 0 {
		fmt.Fprintln(env.Stdout, "This machine has no LAN address right now.")
	}
	for _, u := range st.URLs {
		fmt.Fprintf(env.Stdout, "  %s  (%s)\n", u.URL, u.Interface)
	}
	return 0
}

// confirmOpenDoor asks for open to be typed before the door to anyone on
// networks is opened, and reports whether it was.
func confirmOpenDoor(env CLIEnv, networks []string) bool {
	where := "this network"
	if len(networks) > 0 {
		where = strings.Join(networks, ", ")
	}
	fmt.Fprintf(env.Stderr, "Any device on %s will be able to open your sessions and run commands on this computer as you, without pairing: "+
		"reading and changing your files, and seeing the API keys and other secrets your account can read. LAN access is plain HTTP, so anyone on the network can also read what your sessions show.\n"+
		"Do this only on a network where you trust every device. It ends when LAN access is switched off or the server stops.\n"+
		"Type open to let them in: ", where)
	if env.Stdin == nil {
		fmt.Fprintln(env.Stderr)
		return false
	}
	line, _ := bufio.NewReader(env.Stdin).ReadString('\n')
	return strings.TrimSpace(line) == "open"
}

// cliTunnel shows the tunnel and the modes there are, or with a mode opens a
// tunnel in it, or with "off" closes it, and says where to connect from.
func cliTunnel(env CLIEnv, args []string) int {
	c, err := Connect(ConnectOptions{})
	if err != nil {
		return cliFail(env, "server tunnel", err)
	}
	var st tunnelResponse
	switch {
	case len(args) == 0:
		err = c.do(http.MethodGet, "/tunnel", nil, &st)
	case args[0] == "off":
		err = c.do(http.MethodPut, "/tunnel", map[string]string{"mode": ""}, &st)
	default:
		err = c.do(http.MethodPut, "/tunnel", map[string]string{"mode": args[0]}, &st)
	}
	if err != nil {
		return cliFail(env, "server tunnel", err)
	}
	if st.Running == nil {
		fmt.Fprintln(env.Stdout, "The tunnel is off.")
	} else {
		fmt.Fprintln(env.Stdout, "A tunnel is open: anyone with its link reaches the server, and each device pairs once: it asks to connect (juggler server approve), or uses a code (juggler server pair).")
		fmt.Fprintf(env.Stdout, "  %s\n", st.Running.URL)
	}
	if len(args) > 0 {
		return 0
	}
	if len(st.Modes) == 0 {
		fmt.Fprintln(env.Stdout, "This build has no tunnel modes.")
		return 0
	}
	fmt.Fprintln(env.Stdout, "Modes (juggler server tunnel <mode>):")
	tw := tabwriter.NewWriter(env.Stdout, 0, 0, 2, ' ', 0)
	for _, m := range st.Modes {
		line := fmt.Sprintf("  %v\t%v", m["mode"], m["title"])
		if m["available"] != true {
			line += fmt.Sprintf(" (not available: %v)", m["unavailableHint"])
		}
		fmt.Fprintln(tw, line)
	}
	if err := tw.Flush(); err != nil {
		return cliFail(env, "server tunnel", err)
	}
	return 0
}

// cliPair mints a pairing code that sends its device on to next, and prints
// it, each address to use it at, and a QR code of the first.
func cliPair(env CLIEnv, next string) int {
	c, err := Connect(ConnectOptions{})
	if err != nil {
		return cliFail(env, "server pair", err)
	}
	var code mintedCodeResponse
	if err := c.do(http.MethodPost, "/pairing", map[string]string{"next": next}, &code); err != nil {
		return cliFail(env, "server pair", err)
	}
	fmt.Fprintf(env.Stdout, "Pairing code: %s  (works once, until %s)\n", code.Display, code.ExpiresAt.Local().Format(time.Kitchen))
	if len(code.Links) == 0 {
		fmt.Fprintln(env.Stdout, "No other device can reach this server yet: LAN access is off and no tunnel is open.\n"+
			"Turn one on (juggler server lan on, or juggler server tunnel <mode>), then run this again.")
		return 0
	}
	fmt.Fprintln(env.Stdout, "On the other device, open:")
	for _, l := range code.Links {
		via := l.Via
		if l.Interface != "" {
			via += ", " + l.Interface
		}
		fmt.Fprintf(env.Stdout, "  %s  (%s)\n", l.URL, via)
	}
	if qr, err := qrsvg.Text(code.Links[0].URL); err == nil {
		fmt.Fprintf(env.Stdout, "\nOr scan the first with its camera:\n\n%s", qr)
	}
	var asking requestsResponse
	if err := c.do(http.MethodGet, "/pair-requests", nil, &asking); err == nil && len(asking.Requests) > 0 {
		fmt.Fprintln(env.Stdout, "\nAlready asking to connect:")
		printRequests(env.Stdout, asking.Requests)
	}
	return 0
}

// cliRequests lists the devices asking to connect, never their numbers: the
// number to approve one with is the one its own screen shows.
func cliRequests(env CLIEnv) int {
	c, err := Connect(ConnectOptions{})
	if err != nil {
		return cliFail(env, "server requests", err)
	}
	var asking requestsResponse
	if err := c.do(http.MethodGet, "/pair-requests", nil, &asking); err != nil {
		return cliFail(env, "server requests", err)
	}
	if len(asking.Requests) == 0 {
		fmt.Fprintln(env.Stdout, "No device is asking to connect.")
		return 0
	}
	printRequests(env.Stdout, asking.Requests)
	return 0
}

// printRequests writes the requests, a line each, and how to let one in.
func printRequests(out io.Writer, list []pairRequestView) {
	tw := tabwriter.NewWriter(out, 0, 0, 2, ' ', 0)
	fmt.Fprintln(tw, "DEVICE\tADDRESS\tVIA\tASKED")
	for _, q := range list {
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s ago\n", q.Name, q.Addr, viaName(q.Via), time.Since(q.CreatedAt).Round(time.Second))
	}
	_ = tw.Flush()
	fmt.Fprintln(out, "To let one in, run juggler server approve <number>, with the number its screen shows.")
}

// cliApprove lets in the device asking to connect whose screen shows number.
func cliApprove(env CLIEnv, number string) int {
	c, err := Connect(ConnectOptions{})
	if err != nil {
		return cliFail(env, "server approve", err)
	}
	var let pairedDevice
	if err := c.do(http.MethodPost, "/pair-requests/approve", map[string]string{"number": number}, &let); err != nil {
		return cliFail(env, "server approve", err)
	}
	fmt.Fprintf(env.Stdout, "Let in %s: it pairs now, and connects.\n", let.Name)
	return 0
}

// cliDevices lists, adds, renames or removes paired devices.
func cliDevices(env CLIEnv, args []string) int {
	verb := "list"
	if len(args) > 0 {
		verb, args = args[0], args[1:]
	}
	var method, path string
	var body any
	switch {
	case verb == "list" && len(args) == 0:
		method, path = http.MethodGet, "/devices"
	case verb == "add" && len(args) == 1:
		method, path, body = http.MethodPost, "/devices", map[string]string{"name": args[0]}
	case verb == "rename" && len(args) == 2:
		method, path, body = http.MethodPut, "/devices/"+url.PathEscape(args[0]), map[string]string{"name": args[1]}
	case verb == "remove" && len(args) == 1 && args[0] == "--all":
		method, path = http.MethodDelete, "/devices"
	case verb == "remove" && len(args) == 1:
		method, path = http.MethodDelete, "/devices/"+url.PathEscape(args[0])
	default:
		fmt.Fprint(env.Stderr, serverUsage)
		return 2
	}
	c, err := Connect(ConnectOptions{})
	if err != nil {
		return cliFail(env, "server devices", err)
	}
	switch verb {
	case "list":
		var list devicesResponse
		if err := c.do(method, path, nil, &list); err != nil {
			return cliFail(env, "server devices", err)
		}
		return printDevices(env, list.Devices)
	case "add":
		var added addedDeviceResponse
		if err := c.do(method, path, body, &added); err != nil {
			return cliFail(env, "server devices", err)
		}
		fmt.Fprintf(env.Stdout, "Paired %q (%s). Its credential, shown this once — send it as \"Authorization: Bearer <credential>\":\n%s\n",
			added.Device.Name, added.Device.ID, added.Credential)
	case "rename":
		if err := c.do(method, path, body, nil); err != nil {
			return cliFail(env, "server devices", err)
		}
		fmt.Fprintf(env.Stdout, "Renamed %s to %q.\n", args[0], args[1])
	default:
		var removed struct {
			Removed int `json:"removed"`
		}
		if err := c.do(method, path, nil, &removed); err != nil {
			return cliFail(env, "server devices", err)
		}
		if args[0] == "--all" {
			fmt.Fprintf(env.Stdout, "Removed %d paired devices.\n", removed.Removed)
		} else {
			fmt.Fprintf(env.Stdout, "Removed %s.\n", args[0])
		}
	}
	return 0
}

// printDevices prints the paired devices as a table.
func printDevices(env CLIEnv, list []deviceView) int {
	if len(list) == 0 {
		fmt.Fprintln(env.Stdout, "No devices are paired with this server (juggler server pair pairs one).")
		return 0
	}
	tw := tabwriter.NewWriter(env.Stdout, 0, 0, 2, ' ', 0)
	fmt.Fprintln(tw, "ID\tNAME\tLAST SEEN\tADDED FROM\tREMOVED IF UNUSED BY")
	for _, d := range list {
		seen := "never"
		if d.LastSeenAt != nil {
			seen = time.Since(*d.LastSeenAt).Round(time.Minute).String() + " ago"
			if d.LastSeenVia != "" {
				seen += " (" + d.LastSeenVia + ")"
			}
		}
		from := cmp.Or(d.AddedByName, "this computer")
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\n", d.ID, d.Name, seen, from, d.ExpiresAt.Local().Format(time.DateOnly))
	}
	if err := tw.Flush(); err != nil {
		return cliFail(env, "server devices", err)
	}
	return 0
}

// cliStopSession stops the session named by its ID, or by its project folder
// as typed.
func cliStopSession(env CLIEnv, which string) int {
	c, err := Connect(ConnectOptions{})
	if err != nil {
		return cliFail(env, "server stop", err)
	}
	var list []Session
	if err := c.do(http.MethodGet, "/sessions", nil, &list); err != nil {
		return cliFail(env, "server stop", err)
	}
	project, _ := cliPath(which)
	var target *Session
	for i := range list {
		if list[i].ID == which || (project != "" && list[i].Project == project) {
			target = &list[i]
			break
		}
	}
	if target == nil {
		fmt.Fprintf(env.Stderr, "juggler server stop: no session is running for %q (see `juggler server sessions`)\n", which)
		return 1
	}
	if err := c.StopSession(target.ID); err != nil {
		return cliFail(env, "server stop", err)
	}
	fmt.Fprintf(env.Stdout, "Stopped session %s (%s).\n", target.ID, target.Project)
	return 0
}

// cliPath makes a folder given on the command line absolute: under ~, or
// relative to where the command runs. The server takes only absolute paths
// (resolveProject), since its own working directory means nothing to a caller.
func cliPath(p string) (string, error) {
	if p == "" {
		return "", errors.New("no folder given")
	}
	return filepath.Abs(userpaths.ExpandHome(p))
}

func cliFail(env CLIEnv, cmd string, err error) int {
	fmt.Fprintf(env.Stderr, "juggler %s: %v\n", cmd, err)
	return 1
}
