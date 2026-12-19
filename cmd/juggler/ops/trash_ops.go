//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package ops

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"juggler/internal/dirhold"
	"juggler/internal/jlog"
	"juggler/internal/ostrash"
)

// trashRegistration is the trash tool: ClientOnly, because nothing approves
// what it does. A file browser's Move to Trash is the user's own click, and the
// agent's tool calls can never reach it — a model that wants a file gone runs
// a command, which the user approves.
var trashRegistration = Registration{
	Factory:    func(scope PathScope) Operations { return NewTrashOperations(scope) },
	ClientOnly: true,
}

// TrashOperations moves files and folders to the OS trash for the user.
type TrashOperations struct {
	scope PathScope
}

// NewTrashOperations creates the trash tool's handler.
func NewTrashOperations(scope PathScope) *TrashOperations {
	return &TrashOperations{scope: scope}
}

// Execute executes a trash operation.
func (ops *TrashOperations) Execute(_ context.Context, operation string, params map[string]any) (any, error) {
	switch operation {
	case "trash":
		return ops.trash(params)
	default:
		return nil, fmt.Errorf("unknown operation: %s", operation)
	}
}

// trashParams are trash's params, resolved as expandDirectory's: inside the
// tree, or anywhere when UserInitiated names a folder the user pinned.
type trashParams struct {
	Path          string `param:"path"`
	UserInitiated bool   `param:"userInitiated,strict"`
}

// trash moves one path to the OS trash: a file, a folder with everything in
// it, or a symlink as the link (never what it points at). It refuses what no
// file browser should be able to throw away with one click — the tree it is
// working in or anything holding it, a volume's root, the home folder — and a
// path that climbs with "..", which a browser never sends. A trash that cannot
// take it is an error, never a permanent delete.
func (ops *TrashOperations) trash(params map[string]any) (any, error) {
	p, err := decodeParams[trashParams](params)
	if err != nil {
		return nil, err
	}
	if p.Path == "" {
		return nil, fmt.Errorf("missing or invalid 'path' parameter")
	}
	for _, part := range strings.FieldsFunc(p.Path, func(r rune) bool { return r == '/' || r == '\\' }) {
		if part == ".." {
			return nil, fmt.Errorf("refusing to trash a path that climbs with '..': %s", p.Path)
		}
	}
	// The folder holding it is what is resolved and contained, never the path
	// itself: resolving that follows a symlink, and the link's target is
	// what would be thrown away. So the name is joined, not resolved.
	named := filepath.Clean(p.Path)
	if !filepath.IsAbs(named) {
		named = filepath.Join(ops.scope.Root(), named)
	}
	if filepath.Dir(named) == named {
		return nil, fmt.Errorf("refusing to trash the root of a volume: %s", named)
	}
	dir, err := ops.scope.ResolveUserInitiated(filepath.Dir(named), p.UserInitiated)
	if err != nil {
		return nil, err
	}
	abs := filepath.Join(dir, filepath.Base(named))
	if err := refuseHeld(ops.scope, abs, "trash"); err != nil {
		return nil, err
	}
	info, err := os.Lstat(abs)
	if err != nil {
		return nil, fmt.Errorf("nothing to move to the trash: %w", err)
	}
	if info.IsDir() {
		// A folder whose subfolders are watched can't be moved on Windows.
		defer dirhold.Release(abs)()
	}
	if err := ostrash.MoveToTrash(abs); err != nil {
		return nil, fmt.Errorf("couldn't move %s to the trash: %w", filepath.Base(abs), err)
	}
	jlog.Info("ops: moved to the trash for the user: %s", abs)
	return map[string]any{"path": p.Path, "trashed": true}, nil
}

// refuseHeld says why abs may not be trashed or renamed (`verb`), or nil: it
// is a volume's root, the home folder, or holds the tree scope works in. The
// comparison is of the path as named and as resolved, since the tree may be
// reached through a link (macOS's /var is /private/var).
func refuseHeld(scope PathScope, abs, verb string) error {
	if filepath.Dir(abs) == abs {
		return fmt.Errorf("refusing to %s the root of a volume: %s", verb, abs)
	}
	named := []string{abs}
	if real, err := filepath.EvalSymlinks(filepath.Dir(abs)); err == nil {
		named = append(named, filepath.Join(real, filepath.Base(abs)))
	}
	var keep []string
	for _, root := range []string{scope.Root(), scope.ProjectRoot()} {
		if root == "" {
			continue
		}
		keep = append(keep, filepath.Clean(root))
		if real, err := filepath.EvalSymlinks(root); err == nil {
			keep = append(keep, real)
		}
	}
	for _, path := range named {
		for _, root := range keep {
			if pathWithinRootFold(root, path) {
				return fmt.Errorf("refusing to %s %s: it holds the folder Juggler is working in", verb, abs)
			}
		}
		if home, err := os.UserHomeDir(); err == nil && pathWithinRootFold(home, path) && pathWithinRootFold(path, home) {
			return fmt.Errorf("refusing to %s the home folder: %s", verb, abs)
		}
	}
	return nil
}
