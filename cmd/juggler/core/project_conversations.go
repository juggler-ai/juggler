//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package core

import (
	"sort"

	"juggler/internal/projectpaths"
)

// ProjectSharedDir is the project's own .juggler folder: the files in it
// that are meant to be committed (instructions, commands, the shared env
// file), and the one place under the project that is Juggler's wherever its
// local state is kept (that is projectpaths.StateDir, which may lie outside).
// It is "" for an empty project path, never a relative ".juggler".
func ProjectSharedDir(project string) string {
	if project == "" {
		return ""
	}
	return projectpaths.SharedDir(project)
}

// ConvFolder is one conversation folder of a project as it sits on disk.
type ConvFolder struct {
	ID     string
	Name   string // the human name, parsed from the folder name
	Dir    string // absolute folder path
	Binned bool   // in the project's bin rather than open
}

// ProjectConversationFolders lists every conversation folder of project, the
// open ones and then the binned ones, each group in folder-name order, read
// from the project's state folder on disk. It needs no session, so a tool that
// reads conversations offline finds them here instead of building
// `<project>/.juggler` paths itself, which would miss a project whose state
// lives outside it. Empty for a project with no state folder.
func ProjectConversationFolders(project string) []ConvFolder {
	stateDir := projectpaths.StateDir(project)
	var out []ConvFolder
	for _, place := range []struct {
		dir    string
		binned bool
	}{{stateDir, false}, {ConvBinDir(stateDir), true}} {
		idx, err := ScanConvDirs(place.dir)
		if err != nil {
			continue
		}
		start := len(out)
		for id, dir := range idx.ByID {
			out = append(out, ConvFolder{ID: id, Name: idx.Names[id], Dir: dir, Binned: place.binned})
		}
		group := out[start:]
		sort.Slice(group, func(i, j int) bool { return group[i].Dir < group[j].Dir })
	}
	return out
}
