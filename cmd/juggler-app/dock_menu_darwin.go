//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package main

/*
#cgo CFLAGS: -x objective-c -fobjc-arc
#cgo LDFLAGS: -framework Cocoa

#import <Cocoa/Cocoa.h>
#import <objc/runtime.h>
#include <stdlib.h>

extern void dockMenuNewWindow(void);

// The title of the Dock menu's New Window item, in the UI language; nil until
// the app has launched and its language is known, and until then the menu has
// no item of ours. Read and written on the main thread only.
static NSString* dockNewWindowTitle = nil;

@interface JugglerDockMenuTarget : NSObject
- (void)newWindow:(id)sender;
@end

@implementation JugglerDockMenuTarget
- (void)newWindow:(id)sender {
	dockMenuNewWindow();
}
@end

// A menu item holds its target weakly, so the one target lives here.
static JugglerDockMenuTarget* dockMenuTarget = nil;

// applicationDockMenu is the app delegate's applicationDockMenu:, which AppKit
// asks each time the Dock icon's menu opens. AppKit appends the open windows
// and its own items below what it returns.
static NSMenu* applicationDockMenu(id self, SEL _cmd, NSApplication* sender) {
	if (dockNewWindowTitle == nil) {
		return nil;
	}
	NSMenu* menu = [[NSMenu alloc] init];
	NSMenuItem* item = [[NSMenuItem alloc] initWithTitle:dockNewWindowTitle
		action:@selector(newWindow:) keyEquivalent:@""];
	item.target = dockMenuTarget;
	[menu addItem:item];
	return menu;
}

// installDockMenu gives the app delegate (Wails' AppDelegate, which has no
// applicationDockMenu: of its own) the method. NSApplication may read which
// optional methods its delegate answers when the delegate is set, so a delegate
// already in place is set again.
static void installDockMenu(void) {
	dispatch_async(dispatch_get_main_queue(), ^{
		id delegate = NSApp.delegate;
		if (delegate == nil) {
			return;
		}
		dockMenuTarget = [[JugglerDockMenuTarget alloc] init];
		if (!class_addMethod([delegate class], @selector(applicationDockMenu:),
				(IMP)applicationDockMenu, "@@:@")) {
			return;
		}
		NSApp.delegate = nil;
		NSApp.delegate = delegate;
	});
}

// setDockNewWindowTitle takes ownership of title, a malloc'd UTF-8 string.
static void setDockNewWindowTitle(char* title) {
	NSString* s = [NSString stringWithUTF8String:title];
	free(title);
	dispatch_async(dispatch_get_main_queue(), ^{
		dockNewWindowTitle = s;
	});
}
*/
import "C"

import "sync/atomic"

// The Dock icon's right-click menu carries New Window, as Session ▸ New Window
// and the Windows taskbar's New Window task do: it opens a window as a bare
// relaunch does (onSecondInstance), however many are already open. AppKit lists
// the open windows beneath it.

// dockMenuApp is the app the Dock menu opens windows for, once installed.
var dockMenuApp atomic.Pointer[appState]

// installAppIconMenu adds New Window to the Dock icon's menu. It is titled by
// setAppIconTasks, so it appears once the app has launched and taken up its
// language (relabelMenus).
func installAppIconMenu(a *appState) {
	dockMenuApp.Store(a)
	C.installDockMenu()
}

// setAppIconTasks titles the Dock menu's New Window item newWindow.
func setAppIconTasks(newWindow string) {
	C.setDockNewWindowTitle(C.CString(newWindow))
}

// openWindowFromDockMenu opens the window the Dock menu's New Window asked for.
func openWindowFromDockMenu() {
	a := dockMenuApp.Load()
	if a == nil {
		return
	}
	var quitting bool
	a.reg(func(st *regState) { quitting = st.quitting })
	if quitting {
		return
	}
	logf("dock menu: opening a new window")
	openNewWindow(a, windowSpec{}, windowOpts{})
}
