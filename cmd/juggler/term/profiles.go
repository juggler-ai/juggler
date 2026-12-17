//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package term

import (
	"os"
	"os/exec"
	"time"
)

// Profile is a shell a terminal can run. Its id is what a pin stores, so it
// says which shell without saying where it is installed where it can.
type Profile struct {
	ID      string `json:"id"`
	Label   string `json:"label"`
	Default bool   `json:"default,omitempty"`

	path    string
	args    []string
	env     map[string]string
	dirArgs func(dir string) []string // arguments that say where to start, for a shell that ignores its working directory
	// noJobs is a shell whose commands are no process here — WSL's run inside
	// Linux — so what it is running cannot be told, and it never reads as busy.
	noJobs bool
}

// command is the command that starts this shell in dir.
func (p Profile) command(dir string) *exec.Cmd {
	args := append([]string{}, p.args...)
	if p.dirArgs != nil {
		args = append(args, p.dirArgs(dir)...)
	}
	return exec.Command(p.path, args...)
}

// profilesTTL is how long a list of shells is trusted: finding them can mean
// asking WSL, which is slow, and they are installed rarely.
const profilesTTL = time.Minute

var profileCache = struct {
	lock
	at   time.Time
	list []Profile
}{lock: newLock()}

// Profiles is every shell a terminal can run here, the default first.
func Profiles() []Profile {
	profileCache.Lock()
	defer profileCache.Unlock()
	if profileCache.list == nil || time.Since(profileCache.at) > profilesTTL {
		profileCache.list = detectProfiles()
		profileCache.at = time.Now()
	}
	return append([]Profile{}, profileCache.list...)
}

// findProfile is the profile of this id, if it is installed.
func findProfile(id string) (Profile, bool) {
	if id == "" {
		return Profile{}, false
	}
	for _, p := range Profiles() {
		if p.ID == id {
			return p, true
		}
	}
	return Profile{}, false
}

// defaultProfile is the shell a terminal runs unless told otherwise.
func defaultProfile() (Profile, bool) {
	list := Profiles()
	for _, p := range list {
		if p.Default {
			return p, true
		}
	}
	if len(list) > 0 {
		return list[0], true
	}
	return Profile{}, false
}

// terminalEnv is what a shell in a terminal is told about the terminal.
func terminalEnv(p Profile) map[string]string {
	env := map[string]string{
		"TERM":         "xterm-256color",
		"COLORTERM":    "truecolor",
		"TERM_PROGRAM": "Juggler",
	}
	// An app started from the Dock or a desktop launcher often has no locale,
	// and a shell without one cannot show or type anything outside ASCII.
	if os.Getenv("LANG") == "" && os.Getenv("LC_ALL") == "" && os.Getenv("LC_CTYPE") == "" {
		env["LANG"] = "en_US.UTF-8"
	}
	for k, v := range p.env {
		env[k] = v
	}
	return env
}

// lock is a binary semaphore — the codebase forbids sync.Mutex; channels are
// the house style: acquire by sending, release by receiving.
type lock chan struct{}

func newLock() lock { return make(lock, 1) }

func (l lock) Lock()   { l <- struct{}{} }
func (l lock) Unlock() { <-l }
