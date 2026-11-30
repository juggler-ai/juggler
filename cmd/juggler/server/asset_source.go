//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"juggler/internal/srcroot"
	"juggler/web"
)

// assetSource is where this server reads its web/ tree from, settled once in
// New: the embedded tree, or under --assets-from-disk the on-disk web/ of a
// Juggler source checkout, so edits show on reload. Every page, asset, module,
// catalogue and built-in extension is read through it, so they all come from
// the same tree.
type assetSource struct {
	// fromDisk is whether --assets-from-disk was asked for. It decides caching
	// and template reloading even when no on-disk tree was found.
	fromDisk bool
	// dir is the on-disk web/ tree, or "" when assets come from the embed.
	dir string
	// dirErr is why no on-disk tree was found when fromDisk is set.
	dirErr error
}

// resolveAssetSource finds the on-disk web/ tree when fromDisk is set: the web/
// of the Juggler source root found from projectPath, then from the working
// directory, then from the executable (srcroot.Find).
func resolveAssetSource(fromDisk bool, projectPath string) assetSource {
	src := assetSource{fromDisk: fromDisk}
	if !fromDisk {
		return src
	}
	root, err := srcroot.Find(projectPath)
	if err != nil {
		src.dirErr = err
		return src
	}
	webPath := filepath.Join(root, "web")
	if _, err := os.Stat(webPath); err != nil {
		src.dirErr = fmt.Errorf("project root found at %s but web dir missing", root)
		return src
	}
	src.dir = webPath
	return src
}

// read reads a static asset by its forward-slash path relative to the web
// root. From disk it reads the on-disk tree (so live edits take effect) and
// falls back to fallbackFS on any miss; otherwise it reads fallbackFS. relPath
// is the fallbackFS key verbatim and, split on '/', the on-disk path segments.
func (a assetSource) read(relPath string, fallbackFS fs.FS) ([]byte, error) {
	if a.dir != "" {
		segs := append([]string{a.dir}, strings.Split(relPath, "/")...)
		if content, err := os.ReadFile(filepath.Join(segs...)); err == nil {
			return content, nil
		}
	}
	return fs.ReadFile(fallbackFS, relPath)
}

// pagesMissing is why the page templates cannot be read, or nil: from disk
// they come from the tree being edited or not at all, never from the embed.
func (a assetSource) pagesMissing() error {
	if a.fromDisk && a.dir == "" {
		return fmt.Errorf("failed to find static dir: %w", a.dirErr)
	}
	return nil
}

// readPage reads one of the page templates (see pagesMissing).
func (a assetSource) readPage(name string) ([]byte, error) {
	if !a.fromDisk {
		return web.Files.ReadFile(name)
	}
	return os.ReadFile(filepath.Join(a.dir, filepath.FromSlash(name)))
}

// trees is the asset trees to look in, the embedded one first.
func (a assetSource) trees() []fs.FS {
	trees := []fs.FS{web.Files}
	if a.dir != "" {
		trees = append(trees, os.DirFS(a.dir))
	}
	return trees
}
