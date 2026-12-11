//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package main

/*
#cgo CFLAGS: -x objective-c -fobjc-arc
#cgo LDFLAGS: -framework Cocoa

#import <Cocoa/Cocoa.h>
#include <stdbool.h>
#include <stdlib.h>
#include <string.h>

// There is no API for a window's Space, but AppKit's own window restoration
// keeps it, under this key of the state a window encodes. Only that key is read
// and only that key is given back, so nothing else about a window is restored.
static NSString* const spaceKey = @"NSWindowWorkspaceID";

@interface JugglerSpaceReader : NSKeyedArchiver
@property(copy) NSString* space;
@end

@implementation JugglerSpaceReader
- (void)encodeObject:(id)object forKey:(NSString*)key {
	if ([key isEqualToString:spaceKey] && [object isKindOfClass:[NSString class]]) {
		self.space = object;
	}
}
- (void)encodeConditionalObject:(id)object forKey:(NSString*)key {
}
@end

// AppKit returns a window to its Space only while the system relaunches the
// app, unless the coder vends restoration options: a private method, and what
// Chromium does for its own restarts. It works from macOS 15; wherever it
// doesn't, the window opens on the current Space.
@interface JugglerSpaceRestorer : NSKeyedUnarchiver
@end

@implementation JugglerSpaceRestorer
- (id)_windowRestorationOptions {
	return [[NSClassFromString(@"NSWindowRestorationOptions") alloc] init];
}
@end

// windowSpace returns the name of the window's Space, to be freed, or NULL. A
// fullscreen window's Space goes when the window does, so it has none.
static char* windowSpace(void* nsWindow) {
	NSWindow* window = (__bridge NSWindow*)nsWindow;
	if (window.styleMask & NSWindowStyleMaskFullScreen) {
		return NULL;
	}
	@try {
		JugglerSpaceReader* reader = [[JugglerSpaceReader alloc] initRequiringSecureCoding:YES];
		[window encodeRestorableStateWithCoder:reader];
		NSString* space = reader.space;
		[reader finishEncoding];
		return space == nil ? NULL : strdup(space.UTF8String);
	} @catch (NSException* e) {
		return NULL;
	}
}

// showOnSpace orders the window in on the named Space, without making it key:
// that would switch the user to it.
static bool showOnSpace(void* nsWindow, const char* space) {
	NSWindow* window = (__bridge NSWindow*)nsWindow;
	@try {
		NSKeyedArchiver* state = [[NSKeyedArchiver alloc] initRequiringSecureCoding:YES];
		[state encodeObject:@(space) forKey:spaceKey];
		[state finishEncoding];
		JugglerSpaceRestorer* restorer =
			[[JugglerSpaceRestorer alloc] initForReadingFromData:state.encodedData error:nil];
		[window restoreStateWithCoder:restorer];
	} @catch (NSException* e) {
		return false;
	}
	[window orderFront:nil];
	return true;
}

static bool windowInView(void* nsWindow) {
	NSWindow* window = (__bridge NSWindow*)nsWindow;
	return window.onActiveSpace && (window.occlusionState & NSWindowOcclusionStateVisible);
}
*/
import "C"

import (
	"unsafe"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

// windowSpace names the Space win is on, reporting false when it is on none a
// next launch could return it to. Not on the main thread, which it waits for.
func windowSpace(win *application.WebviewWindow) (string, bool) {
	var name string
	ok := application.InvokeSyncWithResult(func() bool {
		handle := win.NativeWindow()
		if handle == nil {
			return false
		}
		space := C.windowSpace(handle)
		if space == nil {
			return false
		}
		defer C.free(unsafe.Pointer(space))
		name = C.GoString(space)
		return true
	})
	return name, ok
}

// showWindowOnSpace shows win on the Space of that name (windowSpace), leaving
// the user on theirs. Main thread only. It reports false, having shown nothing,
// when the window can't be sent there.
func showWindowOnSpace(win *application.WebviewWindow, space string) bool {
	handle := win.NativeWindow()
	if handle == nil {
		return false
	}
	// Wails takes the window for hidden until its own Show — which makes the
	// window key. So that waits until the user can see the window: at once if it
	// is on their Space. Its close button works meanwhile: Wails asks the native
	// window whether it is on screen (patch 18 in docs/wails-fork.md).
	shown := false
	var stop func()
	stop = win.OnWindowEvent(events.Mac.WindowShow, func(*application.WindowEvent) {
		application.InvokeAsync(func() {
			handle := win.NativeWindow()
			if shown || handle == nil || !bool(C.windowInView(handle)) {
				return
			}
			shown = true
			stop()
			win.Show()
		})
	})
	name := C.CString(space)
	defer C.free(unsafe.Pointer(name))
	if !bool(C.showOnSpace(handle, name)) {
		shown = true
		stop()
		return false
	}
	return true
}
