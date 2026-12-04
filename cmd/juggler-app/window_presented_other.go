//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build !darwin

package main

import (
	"github.com/wailsapp/wails/v3/pkg/application"
)

// windowPresented reports whether win has been put on screen, whether or not
// anyone can see it there. Off macOS that is what Wails' IsVisible answers.
func windowPresented(win *application.WebviewWindow) bool { return win.IsVisible() }
