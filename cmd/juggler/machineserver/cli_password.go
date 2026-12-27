//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package machineserver

import (
	"bufio"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"os"
	"strings"
	"unicode/utf8"

	"golang.org/x/term"
)

// cliPassword runs `juggler server password [status|set|clear|resume]`.
func cliPassword(env CLIEnv, args []string) int {
	verb := "status"
	if len(args) > 0 {
		verb, args = args[0], args[1:]
	}
	fs := flag.NewFlagSet("server password "+verb, flag.ContinueOnError)
	fs.SetOutput(env.Stderr)
	removeOld := fs.Bool("remove-old", false, "Also unpair the devices paired with the password before")
	generate := fs.Bool("generate", false, "Set four random words, printed once")
	if err := fs.Parse(args); err != nil || fs.NArg() > 0 ||
		(verb != "set" && *generate) || ((verb == "status" || verb == "resume") && *removeOld) {
		fmt.Fprint(env.Stderr, serverUsage)
		return 2
	}
	var password string
	switch verb {
	case "status", "clear", "resume":
	case "set":
		if *generate {
			c, err := Connect(ConnectOptions{})
			if err != nil {
				return cliFail(env, "server password", err)
			}
			var got struct {
				Password string `json:"password"`
			}
			if err := c.do(http.MethodGet, "/pairing/password/suggestion", nil, &got); err != nil {
				return cliFail(env, "server password", err)
			}
			password = got.Password
		} else {
			typed, err := readNewPassword(env)
			if err != nil {
				fmt.Fprintf(env.Stderr, "juggler server password: %v\n", err)
				return 1
			}
			password = typed
		}
	default:
		fmt.Fprint(env.Stderr, serverUsage)
		return 2
	}
	c, err := Connect(ConnectOptions{})
	if err != nil {
		return cliFail(env, "server password", err)
	}
	var st struct {
		passwordStatus
		Removed int `json:"removed"`
	}
	switch verb {
	case "status":
		err = c.do(http.MethodGet, "/pairing/password", nil, &st)
	case "resume":
		err = c.do(http.MethodPost, "/pairing/password/resume", nil, &st)
	case "clear":
		path := "/pairing/password"
		if *removeOld {
			path += "?removeOld=1"
		}
		err = c.do(http.MethodDelete, path, nil, &st)
	default:
		err = c.do(http.MethodPut, "/pairing/password", map[string]any{"password": password, "removeOld": *removeOld}, &st)
	}
	if err != nil {
		return cliFail(env, "server password", err)
	}
	switch verb {
	case "set":
		if *generate {
			fmt.Fprintf(env.Stdout, "The pairing password is now:\n%s\n", password)
		} else {
			fmt.Fprintln(env.Stdout, "Pairing password set.")
		}
	case "clear":
		fmt.Fprintln(env.Stdout, "Pairing password cleared.")
	case "resume":
		fmt.Fprintln(env.Stdout, "Password pairing is on again.")
	}
	if *removeOld {
		fmt.Fprintf(env.Stdout, "Removed %d devices paired with the old password.\n", st.Removed)
	}
	if verb == "status" {
		printPasswordStatus(env, st.passwordStatus)
	}
	return 0
}

// printPasswordStatus prints the password's status.
func printPasswordStatus(env CLIEnv, st passwordStatus) {
	switch {
	case st.Broken:
		fmt.Fprintf(env.Stdout, "Pairing password: %s cannot be read, so password pairing is off until it is fixed or removed.\n", passwordFileName)
		return
	case !st.Set:
		fmt.Fprintln(env.Stdout, "Pairing password: not set. Devices pair with a code (server pair) or by asking to connect.")
		return
	}
	fmt.Fprintf(env.Stdout, "Pairing password: set %s. %d paired devices joined with it.\n", st.SetAt.Local().Format("2 Jan 2006 15:04"), st.PairedDevices)
	if st.Paused {
		fmt.Fprintf(env.Stdout, "Paused after %d wrong tries (most from %s): juggler server password resume turns it back on.\n", st.Tries, st.From)
	} else if st.TriesLastHour > 0 {
		fmt.Fprintf(env.Stdout, "%d wrong tries in the last hour.\n", st.TriesLastHour)
	}
}

// readNewPassword reads the password to set: typed twice without echo at a
// terminal, else one line of stdin.
func readNewPassword(env CLIEnv) (string, error) {
	if env.Stdin == nil {
		return "", errors.New("no password given: type it at a terminal, pipe it in, or use --generate")
	}
	var password string
	if f, ok := env.Stdin.(*os.File); ok && term.IsTerminal(int(f.Fd())) {
		fmt.Fprint(env.Stderr, "New pairing password (use one you use nowhere else): ")
		first, err := term.ReadPassword(int(f.Fd()))
		fmt.Fprintln(env.Stderr)
		if err != nil {
			return "", err
		}
		fmt.Fprint(env.Stderr, "Again: ")
		again, err := term.ReadPassword(int(f.Fd()))
		fmt.Fprintln(env.Stderr)
		if err != nil {
			return "", err
		}
		if string(first) != string(again) {
			return "", errors.New("the two passwords differ; nothing was changed")
		}
		password = string(first)
	} else {
		line, err := bufio.NewReader(env.Stdin).ReadString('\n')
		if err != nil && line == "" {
			return "", errors.New("no password on stdin")
		}
		password = strings.TrimRight(line, "\r\n")
	}
	if utf8.RuneCountInString(password) < passwordMinLength {
		return "", fmt.Errorf("a pairing password needs at least %d characters; nothing was changed", passwordMinLength)
	}
	return password, nil
}
