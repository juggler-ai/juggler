//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package app

import (
	"fmt"
	"os"

	"juggler/cmd/juggler/server"
	"juggler/internal/binwatch"
	"juggler/internal/ingress"
)

// spawnerEnv is what a session child's spawner hands it in its environment
// (internal/ingress): the ingress secret, the API token it minted, and — for a
// machine server's child — that server's address, control token, the
// session's id there, and the build the child must be — and whether it
// follows the child's start and stop (ingress.LifecycleEnv).
type spawnerEnv struct {
	// ingressSecret is handed to the server as Config.IngressSecret.
	ingressSecret string
	// apiToken is handed to the server as Config.APIToken; empty, the server
	// mints its own.
	apiToken string
	// supervisor is handed to the server as Config.Supervisor; zero for a
	// child with no machine server.
	supervisor server.Supervisor
	// build is the Go build ID the machine server requires of its children
	// (ingress.SupervisorBuildEnv); "" requires none.
	build string
	// lifecycle is whether the spawner follows this child's start and stop by
	// its progress lines, and asks it to stop by closing its standard input
	// (ingress.LifecycleEnv; see childLifecycle).
	lifecycle bool
}

// takeSpawnerEnv takes every spawner variable out of this process's
// environment, so nothing the process goes on to spawn — a tool's shell, a
// login-shell probe — inherits them. Every launch calls it, before it spawns
// anything; keep decides what the launch holds on to.
func takeSpawnerEnv() spawnerEnv {
	e := spawnerEnv{ingressSecret: ingress.TakeSecret(), apiToken: ingress.TakeToken(), build: ingress.TakeSupervisorBuild(), lifecycle: ingress.TakeLifecycle()}
	if addr, token, session := ingress.TakeSupervisor(); addr != "" && token != "" {
		e.supervisor = server.Supervisor{Addr: addr, Token: token, Session: session}
	}
	return e
}

// keep returns what a launch holds on to: all of e for a session child, which
// is refused without a token since nothing could call its API, and nothing for
// any other launch.
func (e spawnerEnv) keep(sessionChild bool) (spawnerEnv, error) {
	if !sessionChild {
		return spawnerEnv{}, nil
	}
	if e.apiToken == "" {
		return spawnerEnv{}, fmt.Errorf("a session child serves the API token minted by whatever spawns it, and none was given (%s)", ingress.TokenEnv)
	}
	return e, nil
}

// environ returns e as NAME=value entries: the environment a re-exec of this
// same launch is handed, since the process's own no longer holds them.
func (e spawnerEnv) environ() []string {
	var env []string
	if e.ingressSecret != "" {
		env = append(env, ingress.SecretEnv+"="+e.ingressSecret)
	}
	if e.apiToken != "" {
		env = append(env, ingress.TokenEnv+"="+e.apiToken)
	}
	if e.build != "" {
		env = append(env, ingress.SupervisorBuildEnv+"="+e.build)
	}
	if e.lifecycle {
		env = append(env, ingress.LifecycleEnv+"=1")
	}
	if s := e.supervisor; s.Addr != "" {
		env = append(env,
			ingress.SupervisorAddrEnv+"="+s.Addr,
			ingress.SupervisorTokenEnv+"="+s.Token,
			ingress.SupervisorSessionEnv+"="+s.Session)
	}
	return env
}

// otherBuild reports why this process is not the build e requires of it, or
// "" when it is, when e requires none, or when its own build cannot be read:
// a check that cannot be made never keeps a session from opening.
func (e spawnerEnv) otherBuild() string {
	if e.build == "" {
		return ""
	}
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	own, err := binwatch.ReadID(exe)
	if err != nil || own == e.build {
		return ""
	}
	return fmt.Sprintf("this session child is build %s, installed at %s since its machine server started from build %s; relaunch the machine server", own, exe, e.build)
}
