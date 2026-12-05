//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build !darwin

package main

import (
	"github.com/wailsapp/wails/v3/pkg/application"
)

// Spaces are macOS's: elsewhere no window is on one, so none is ever sent back.

func windowSpace(_ *application.WebviewWindow) (string, bool) { return "", false }

func showWindowOnSpace(_ *application.WebviewWindow, _ string) bool { return false }
