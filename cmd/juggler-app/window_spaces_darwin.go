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
// Its value is the Space's UUID, as the window server lists it below.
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

// The window server's list of every display's Spaces. Private, so weakly
// linked: on a macOS without them they are NULL and no Space is ever found,
// which leaves every window on the current one rather than the app unable to
// launch.
extern int CGSMainConnectionID(void) __attribute__((weak_import));
extern CFArrayRef CGSCopyManagedDisplaySpaces(int cid) __attribute__((weak_import));

// The ordinary desktop, as opposed to a fullscreen window's Space.
static const int desktopSpaceType = 0;

// windowSpace returns the name of the window's Space, to be freed, or NULL. A
// fullscreen window's Space goes when the window does, so it has none, and a
// window not yet ordered in is on none. One ordered in on another Space than
// the user's is visible, as AppKit counts it.
static char* windowSpace(void* nsWindow) {
	NSWindow* window = (__bridge NSWindow*)nsWindow;
	if (!window.isVisible || (window.styleMask & NSWindowStyleMaskFullScreen)) {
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

// screenUUID is the display's UUID, which outlives the display being unplugged
// and the machine restarting, as its CGDirectDisplayID need not.
static NSString* screenUUID(NSScreen* screen) {
	NSNumber* number = screen.deviceDescription[@"NSScreenNumber"];
	if (![number isKindOfClass:[NSNumber class]]) {
		return nil;
	}
	CFUUIDRef uuid = CGDisplayCreateUUIDFromDisplayID(number.unsignedIntValue);
	if (uuid == NULL) {
		return nil;
	}
	NSString* name = CFBridgingRelease(CFUUIDCreateString(NULL, uuid));
	CFRelease(uuid);
	return name;
}

// displaySet describes every attached display, by UUID and frame, in a settled
// order, to be freed; NULL when a display cannot be described.
static char* displaySet(void) {
	NSMutableArray<NSString*>* parts = [NSMutableArray array];
	for (NSScreen* screen in [NSScreen screens]) {
		NSString* uuid = screenUUID(screen);
		if (uuid == nil) {
			return NULL;
		}
		NSRect f = screen.frame;
		[parts addObject:[NSString stringWithFormat:@"%@@%.0f,%.0f,%.0fx%.0f",
			uuid, f.origin.x, f.origin.y, f.size.width, f.size.height]];
	}
	if (parts.count == 0) {
		return NULL;
	}
	[parts sortUsingSelector:@selector(compare:)];
	return strdup([parts componentsJoinedByString:@" "].UTF8String);
}

// spaceDisplay returns the identifier of the display the desktop Space named
// space is on, to be freed — a display UUID, or "Main" when displays do not
// have separate Spaces — or NULL when there is no such desktop.
static char* spaceDisplay(const char* space) {
	if (CGSMainConnectionID == NULL || CGSCopyManagedDisplaySpaces == NULL) {
		return NULL;
	}
	NSString* want = [NSString stringWithUTF8String:space];
	if (want == nil) {
		return NULL;
	}
	@try {
		NSArray* displays = CFBridgingRelease(CGSCopyManagedDisplaySpaces(CGSMainConnectionID()));
		if (![displays isKindOfClass:[NSArray class]]) {
			return NULL;
		}
		for (NSDictionary* display in displays) {
			if (![display isKindOfClass:[NSDictionary class]]) {
				continue;
			}
			NSArray* spaces = display[@"Spaces"];
			NSString* identifier = display[@"Display Identifier"];
			if (![spaces isKindOfClass:[NSArray class]] || ![identifier isKindOfClass:[NSString class]]) {
				continue;
			}
			for (NSDictionary* s in spaces) {
				if (![s isKindOfClass:[NSDictionary class]]) {
					continue;
				}
				NSString* uuid = s[@"uuid"];
				NSNumber* type = s[@"type"];
				if ([uuid isKindOfClass:[NSString class]] && [uuid isEqualToString:want] &&
					[type isKindOfClass:[NSNumber class]] && type.intValue == desktopSpaceType) {
					return strdup(identifier.UTF8String);
				}
			}
		}
	} @catch (NSException* e) {
	}
	return NULL;
}

// windowDisplay returns the UUID of the display the window mostly lies on, to
// be freed, or NULL.
static char* windowDisplay(void* nsWindow) {
	NSWindow* window = (__bridge NSWindow*)nsWindow;
	NSScreen* screen = window.screen;
	NSString* uuid = screen == nil ? nil : screenUUID(screen);
	return uuid == nil ? NULL : strdup(uuid.UTF8String);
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

	"juggler/internal/windowstate"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

// takeCString returns s as a Go string, freeing it, and false for NULL.
func takeCString(s *C.char) (string, bool) {
	if s == nil {
		return "", false
	}
	defer C.free(unsafe.Pointer(s))
	return C.GoString(s), true
}

// windowSpaceNow is the Space win is on, with the displays attached now, or nil
// when it is on none a later launch could return it to. Main thread only.
func windowSpaceNow(win *application.WebviewWindow) *windowstate.Space {
	handle := win.NativeWindow()
	if handle == nil {
		return nil
	}
	id, ok := takeCString(C.windowSpace(handle))
	if !ok {
		return nil
	}
	displays, ok := takeCString(C.displaySet())
	if !ok {
		return nil
	}
	return &windowstate.Space{ID: id, Displays: displays}
}

// spaceFactsFor reads what returning win to the Space named id depends on.
// Main thread only.
func spaceFactsFor(win *application.WebviewWindow, id string) spaceFacts {
	var f spaceFacts
	f.displays, _ = takeCString(C.displaySet())
	name := C.CString(id)
	defer C.free(unsafe.Pointer(name))
	f.spaceDisplay, f.spaceFound = takeCString(C.spaceDisplay(name))
	if handle := win.NativeWindow(); handle != nil {
		f.windowDisplay, _ = takeCString(C.windowDisplay(handle))
	}
	return f
}

// showWindowOnSpace shows win on the Space of that name (windowSpaceNow),
// leaving the user on theirs. Main thread only. It reports false, having shown
// nothing, when the window can't be sent there.
func showWindowOnSpace(win *application.WebviewWindow, space string) bool {
	handle := win.NativeWindow()
	if handle == nil {
		return false
	}
	// Wails takes the window for hidden until its own Show — which makes the
	// window key. So that waits until the user can see the window: at once if it
	// is on their Space. Its close button works meanwhile: Wails asks the native
	// window whether it is on screen (docs/wails-fork.md, "let a window shown
	// without Show() close").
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
