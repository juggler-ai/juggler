//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package core

import (
	"runtime"
	"strings"
	"time"

	"juggler/internal/jlog"
)

// Every read and write of the session goes through the SessionManager's one
// actor goroutine, and a write that saves session.json holds it across an
// fsync — on macOS an F_FULLFSYNC, whose cost is set by everything else
// writing to the disk at the time. A slow one stalls every task queued behind
// it, so a user action waiting on the actor (creating a conversation, an
// availability check) pauses with no cause of its own in sight. Each task that
// waited or ran long is logged under the SessionManager method that submitted
// it, so a pause can be put down to the task that held the actor.

// slowActorTask is the time, waiting in the queue or running on the actor, at
// which a task earns a log line: far above an in-memory read's microseconds and
// a healthy save's few milliseconds, and well under a pause a user notices.
const slowActorTask = 250 * time.Millisecond

// slowSessionSave is the time at which one write of session.json earns a log
// line of its own, naming the bytes written.
const slowSessionSave = 250 * time.Millisecond

// reportSlowActorTask logs a task that waited for the actor, or ran on it, for
// at least slowActorTask. kind is "read" or "write". It runs on the submitting
// goroutine after the task answered, so the caller it names is the
// SessionManager method that submitted the task.
func reportSlowActorTask(kind string, submitted, started, finished time.Time) {
	waited, ran := started.Sub(submitted), finished.Sub(started)
	if waited < slowActorTask && ran < slowActorTask {
		return
	}
	jlog.Info("[session-actor] %s %s waited %dms for the actor, then ran %dms on it",
		kind, actorTaskCaller(), waited.Milliseconds(), ran.Milliseconds())
}

// actorTaskCaller names the function that submitted an actor task: the first
// frame on the stack outside the runOn/runRead/runWrite/runLookup plumbing and
// this file.
func actorTaskCaller() string {
	pcs := make([]uintptr, 16)
	frames := runtime.CallersFrames(pcs[:runtime.Callers(2, pcs)])
	for {
		f, more := frames.Next()
		name := f.Function
		if !isActorPlumbing(name) {
			if i := strings.LastIndex(name, "/"); i >= 0 {
				name = name[i+1:]
			}
			return name
		}
		if !more {
			return "unknown"
		}
	}
}

// isActorPlumbing reports whether a stack frame's function is part of
// submitting an actor task rather than the code that asked for it.
func isActorPlumbing(function string) bool {
	for _, helper := range []string{".runOn[", ".runRead[", ".runWrite[", ".runLookup[", ".reportSlowActorTask", ".actorTaskCaller"} {
		if strings.Contains(function, helper) {
			return true
		}
	}
	return false
}

// reportSlowSessionSave logs one write of session.json that took at least
// slowSessionSave.
func reportSlowSessionSave(bytes int, took time.Duration) {
	if took < slowSessionSave {
		return
	}
	jlog.Info("[session-save] writing %d bytes of session.json took %dms", bytes, took.Milliseconds())
}
