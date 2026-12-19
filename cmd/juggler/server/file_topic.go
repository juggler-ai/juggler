//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"errors"
	"path/filepath"

	"juggler/cmd/juggler/core"
)

// The file topic: changes to one file, keyed by its absolute path, wherever it
// is. The project's file-change broadcast covers the project tree minus its
// gitignored folders and dot-directories, and nothing outside it; a viewer
// showing a file anywhere else — a log under build/, a file in /tmp — names it
// here to hear it change.
//
// Its upstream is the server's PathWatcher, one watch per file however many
// viewers subscribe. Each event says only that the file changed, never what is
// in it: a viewer reads the file itself, through the ops that decide what it may
// read. So the topic widens nothing a viewer can see, and only viewers may
// subscribe: the engine shows no files.

// fileTopicName is the file topic's name on the wire.
const fileTopicName = "file"

// fileEventChange is the file topic's one event.
const fileEventChange = "file-change"

// fileChangeEvent is one change to a watched file, coalesced: a burst of
// writes arrives as a few of these, the last saying what happened last.
type fileChangeEvent struct {
	Type  string `json:"type"`  // "file-change"
	Path  string `json:"path"`  // The key the viewer named
	Event string `json:"event"` // write, create, remove, rename
}

// fileTopic is the file topic as the hub registers it.
func (s *Server) fileTopic() topic {
	return topic{name: fileTopicName, roles: []ClientRole{ClientRoleViewer}, watch: s.watchFile}
}

// watchFile is the file topic's upstream: the server's watch of one file. A
// key is a path as a pin stores it, which on Windows may be spelled with
// forward slashes.
func (s *Server) watchFile(key string, publish func(event any)) (func(), error) {
	path := filepath.FromSlash(key)
	if !filepath.IsAbs(path) {
		return nil, errors.New("not an absolute path")
	}
	pw, err := s.pathWatcher()
	if err != nil {
		return nil, err
	}
	return pw.Watch(path, func(event string) {
		publish(fileChangeEvent{Type: fileEventChange, Path: key, Event: event})
	})
}

// pathWatcher is the server's PathWatcher, started on first use: a server no
// viewer asks to watch a file holds no watcher for it.
func (s *Server) pathWatcher() (*core.PathWatcher, error) {
	s.pathWatchOnce.Do(func() {
		s.pathWatch, s.pathWatchErr = core.NewPathWatcher()
	})
	return s.pathWatch, s.pathWatchErr
}

// stopPathWatcher stops the PathWatcher, if one was started. The topic hub is
// stopped first, which stops every watch in it.
func (s *Server) stopPathWatcher() {
	s.pathWatchOnce.Do(func() {})
	if s.pathWatch != nil {
		s.pathWatch.Close()
	}
}
