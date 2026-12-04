//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package main

/*
#cgo CFLAGS: -x objective-c -fobjc-arc
#cgo LDFLAGS: -framework Cocoa

#import <Cocoa/Cocoa.h>
#include <stdbool.h>

static bool windowPresented(void* nsWindow) {
	NSWindow* window = (__bridge NSWindow*)nsWindow;
	return window.isVisible || window.isMiniaturized;
}
*/
import "C"

import (
	"github.com/wailsapp/wails/v3/pkg/application"
)

// windowPresented reports whether win has been put on screen, whether or not
// anyone can see it there. Wails' IsVisible answers the other question on macOS
// (occlusionState), and says no for a healthy window on another Space, behind
// other windows or under the lock screen.
func windowPresented(win *application.WebviewWindow) bool {
	// No native window yet: answer without waiting on the main thread.
	if win.NativeWindow() == nil {
		return false
	}
	return application.InvokeSyncWithResult(func() bool {
		handle := win.NativeWindow()
		return handle != nil && bool(C.windowPresented(handle))
	})
}
