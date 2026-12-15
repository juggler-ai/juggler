//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build !darwin

package main

import (
	"juggler/internal/windowstate"

	"github.com/wailsapp/wails/v3/pkg/application"
)

// Spaces are macOS's: elsewhere no window is on one, so none is ever sent back.

func windowSpaceNow(_ *application.WebviewWindow) *windowstate.Space { return nil }

func spaceFactsFor(_ *application.WebviewWindow, _ string) spaceFacts { return spaceFacts{} }

func showWindowOnSpace(_ *application.WebviewWindow, _ string) bool { return false }
