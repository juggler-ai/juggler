//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build !darwin

package app

import "github.com/wailsapp/wails/v3/pkg/application"

// keepEnginePageForeground is a no-op outside macOS, whose WebKit is the one
// that moves a hidden page's web process to the efficiency cores. WebView2
// keeps the engine's controller visible instead (KeepRunningWhenHidden);
// WebKitGTK's scheduling is the kernel's.
func keepEnginePageForeground(_ *application.WebviewWindow) {}
