//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package ops

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"juggler/internal/dirhold"
	"juggler/internal/jlog"
)

// renameRegistration is the rename tool: ClientOnly, because nothing approves
// what it does. A file browser's Rename is the user's own action, and the
// agent's tool calls can never reach it — a model that wants a file renamed
// runs a command, which the user approves.
var renameRegistration = Registration{
	Factory:    func(scope PathScope) Operations { return NewRenameOperations(scope) },
	ClientOnly: true,
}

// RenameOperations gives files and folders new names for the user.
type RenameOperations struct {
	scope PathScope
}

// NewRenameOperations creates the rename tool's handler.
func NewRenameOperations(scope PathScope) *RenameOperations {
	return &RenameOperations{scope: scope}
}

// Execute executes a rename operation.
func (ops *RenameOperations) Execute(_ context.Context, operation string, params map[string]any) (any, error) {
	switch operation {
	case "rename":
		return ops.rename(params)
	default:
		return nil, fmt.Errorf("unknown operation: %s", operation)
	}
}

// renameParams are rename's params: the path resolved as trash's is, and the
// new name, which is a name and never a path.
type renameParams struct {
	Path          string `param:"path"`
	Name          string `param:"name"`
	UserInitiated bool   `param:"userInitiated,strict"`
}

// rename gives one path a new name in the folder it is in: a file, a folder
// with everything in it, or a symlink as the link (never what it points at).
// The name cannot carry a separator, so a rename never moves anything to
// another folder. It never replaces what already has the name, though a name
// differing only in case from the old one is allowed on a disk that ignores
// case, where the "taken" name is the file itself. It refuses what trash
// refuses: the tree it is working in or anything holding it, a volume's root,
// the home folder, and a path that climbs with "..".
func (ops *RenameOperations) rename(params map[string]any) (any, error) {
	p, err := decodeParams[renameParams](params)
	if err != nil {
		return nil, err
	}
	if p.Path == "" {
		return nil, fmt.Errorf("missing or invalid 'path' parameter")
	}
	if err := validName(p.Name); err != nil {
		return nil, err
	}
	for _, part := range strings.FieldsFunc(p.Path, func(r rune) bool { return r == '/' || r == '\\' }) {
		if part == ".." {
			return nil, fmt.Errorf("refusing to rename a path that climbs with '..': %s", p.Path)
		}
	}
	// As in trash, the folder holding it is resolved and contained, and the
	// name joined: resolving the path itself would follow a symlink.
	named := filepath.Clean(p.Path)
	if !filepath.IsAbs(named) {
		named = filepath.Join(ops.scope.Root(), named)
	}
	if filepath.Dir(named) == named {
		return nil, fmt.Errorf("refusing to rename the root of a volume: %s", named)
	}
	dir, err := ops.scope.ResolveUserInitiated(filepath.Dir(named), p.UserInitiated)
	if err != nil {
		return nil, err
	}
	abs := filepath.Join(dir, filepath.Base(named))
	if err := refuseHeld(ops.scope, abs, "rename"); err != nil {
		return nil, err
	}
	from, err := os.Lstat(abs)
	if err != nil {
		return nil, fmt.Errorf("nothing to rename: %w", err)
	}
	if p.Name == filepath.Base(abs) {
		return nil, fmt.Errorf("%s already has that name", p.Name)
	}
	target := filepath.Join(dir, p.Name)
	if to, err := os.Lstat(target); err == nil {
		if !os.SameFile(from, to) {
			return nil, fmt.Errorf("there is already something called %s here", p.Name)
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		return nil, fmt.Errorf("couldn't check for %s: %w", p.Name, err)
	}
	if from.IsDir() {
		// A folder whose subfolders are watched can't be renamed on Windows.
		defer dirhold.Release(abs)()
	}
	if err := os.Rename(abs, target); err != nil {
		return nil, fmt.Errorf("couldn't rename %s: %w", filepath.Base(abs), err)
	}
	jlog.Info("ops: renamed for the user: %s -> %s", abs, p.Name)
	// Answered in the spelling the path was given in, so the caller can find
	// the new name beside the old one.
	return map[string]any{"path": filepath.Join(filepath.Dir(named), p.Name), "renamed": true}, nil
}

// validName says why name cannot be a file's new name, or nil. Both
// separators are refused on every platform: a name taken from a Windows user
// means the same on a Mac.
func validName(name string) error {
	switch {
	case strings.TrimSpace(name) == "":
		return fmt.Errorf("a new name is needed")
	case name == "." || name == "..":
		return fmt.Errorf("%q can't be a name", name)
	case strings.ContainsAny(name, `/\`):
		return fmt.Errorf("a name can't contain / or \\: %s", name)
	case strings.ContainsRune(name, 0):
		return fmt.Errorf("a name can't contain a NUL character")
	}
	return nil
}
