//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build darwin

package app

/*
#cgo CFLAGS: -x objective-c -fobjc-arc
#cgo LDFLAGS: -framework Cocoa -framework WebKit

#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

// With occlusion detection off, WebKit counts a page as visible whenever its
// window is ordered in, whatever WindowServer says covers it or where the
// window sits. WebKit SPI: declared here, sent only behind -respondsToSelector:.
@interface WKWebView (JugglerPageForeground)
- (void)_setWindowOcclusionDetectionEnabled:(BOOL)enabled;
- (BOOL)_windowOcclusionDetectionEnabled;
@end

// A visible page is still suppressed — its web process App-Napped into the
// background band — once it is visually idle and doing nothing WebKit counts
// as active (loading, audible, its window key). Visual idleness is
// WindowServer's machine-wide "window modifications have stopped", which
// arrives when nobody has touched the Mac for a while. With this preference
// off, WebKit never suppresses the page (WebPage::updateThrottleState). SPI,
// like the occlusion switch.
@interface WKPreferences (JugglerPageForeground)
- (void)_setPageVisibilityBasedProcessSuppressionEnabled:(BOOL)enabled;
- (BOOL)_pageVisibilityBasedProcessSuppressionEnabled;
@end

static WKWebView* findForegroundWebView(NSView* view) {
	if ([view isKindOfClass:[WKWebView class]]) {
		return (WKWebView*)view;
	}
	for (NSView* sub in view.subviews) {
		WKWebView* found = findForegroundWebView(sub);
		if (found != nil) {
			return found;
		}
	}
	return nil;
}

// presentToWebKitOnly orders a window in where nobody can see or reach it —
// far off every screen, fully transparent, ignoring the mouse, out of Mission
// Control, window cycling and screen capture, without activating the app — and
// tells its web view to ignore occlusion, so WebKit treats the page as visible,
// and never to suppress it, so it stays in the foreground band while the Mac
// sits idle. Returns a pageForeground* status.
static int presentToWebKitOnly(void* nsWindow) {
	if (nsWindow == NULL) {
		return 0;
	}
	NSWindow* window = (__bridge NSWindow*)nsWindow;
	WKWebView* webView = findForegroundWebView(window.contentView);
	if (webView == nil) {
		return 0;
	}
	if (![webView respondsToSelector:@selector(_setWindowOcclusionDetectionEnabled:)]) {
		return -1;
	}
	[webView _setWindowOcclusionDetectionEnabled:NO];
	if ([webView respondsToSelector:@selector(_windowOcclusionDetectionEnabled)] && [webView _windowOcclusionDetectionEnabled]) {
		return -2;
	}
	window.alphaValue = 0;
	window.ignoresMouseEvents = YES;
	window.sharingType = NSWindowSharingNone;
	window.collectionBehavior = NSWindowCollectionBehaviorTransient | NSWindowCollectionBehaviorIgnoresCycle | NSWindowCollectionBehaviorStationary;
	[window setFrameOrigin:NSMakePoint(-30000, -30000)];
	[window orderFrontRegardless];
	if (!window.isVisible) {
		return -3;
	}
	WKPreferences* prefs = webView.configuration.preferences;
	if (![prefs respondsToSelector:@selector(_setPageVisibilityBasedProcessSuppressionEnabled:)]) {
		return -4;
	}
	[prefs _setPageVisibilityBasedProcessSuppressionEnabled:NO];
	if ([prefs respondsToSelector:@selector(_pageVisibilityBasedProcessSuppressionEnabled)] && [prefs _pageVisibilityBasedProcessSuppressionEnabled]) {
		return -5;
	}
	return 1;
}
*/
import "C"

import (
	"juggler/internal/jlog"

	"github.com/wailsapp/wails/v3/pkg/application"
)

// keepEnginePageForeground keeps the engine's web process in the foreground
// band (presentPageToWebKitOnly) and logs whether it did: a failure leaves an
// engine that works but crawls whenever the Mac is busy, and says so nowhere
// else. Must run on the main thread, after win.Run.
func keepEnginePageForeground(win *application.WebviewWindow) {
	if status := presentPageToWebKitOnly(win); status == pageForegroundOK {
		jlog.Info("[engine] engine page held in the foreground band")
	} else {
		jlog.Error("[engine] engine page left in the background band, where a busy Mac starves it: %v", status)
	}
}

// pageForeground is what presentPageToWebKitOnly managed.
type pageForeground int

const (
	pageForegroundNoWebView           pageForeground = 0
	pageForegroundNoSetter            pageForeground = -1
	pageForegroundDidNotStick         pageForeground = -2
	pageForegroundNotOrderedIn        pageForeground = -3
	pageForegroundNoSuppressionSetter pageForeground = -4
	pageForegroundSuppressionStuck    pageForeground = -5
	pageForegroundOK                  pageForeground = 1
)

// presentPageToWebKitOnly keeps the web process behind a never-shown window in
// the foreground scheduling band, where it runs on the performance cores.
//
// WebKit gives the process behind a page in a window that is not visible
// background QoS (priority 4 in `ps`), and on Apple silicon that band runs on
// the efficiency cores alone and, on a busy Mac, barely runs at all: with 12
// busy loops on 10 cores, a turn of 80 `read` calls on the engine managed 12
// steps in 19 minutes, its heartbeats 12-48s apart. Only a page WebKit counts
// as visible, audible or capturing media gets a foreground assertion;
// WKPreferences' inactive-scheduling policy and an NSProcessInfo activity in
// this process leave the band alone. Public API cannot make a page count as
// visible from where nobody sees it: WindowServer never reports a window off
// screen visible, nor one on screen while the display is on at the lock
// screen, nor, under load, one on a sleeping display — so both switches are
// WebKit SPI.
//
// The window is ordered in where it cannot be seen, rather than shown, so
// nothing appears on screen and the app takes no focus.
//
// Must run on the main thread, after the window's web view exists.
func presentPageToWebKitOnly(win *application.WebviewWindow) pageForeground {
	if win == nil {
		return pageForegroundNoWebView
	}
	handle := win.NativeWindow()
	if handle == nil {
		return pageForegroundNoWebView
	}
	return pageForeground(C.presentToWebKitOnly(handle))
}

// String says what went wrong, for a log line.
func (p pageForeground) String() string {
	switch p {
	case pageForegroundOK:
		return "held in the foreground band"
	case pageForegroundNoWebView:
		return "the window has no web view yet"
	case pageForegroundNoSetter:
		return "this WebKit does not answer -_setWindowOcclusionDetectionEnabled:"
	case pageForegroundDidNotStick:
		return "-_setWindowOcclusionDetectionEnabled:NO was sent, and occlusion detection still reads back on"
	case pageForegroundNotOrderedIn:
		return "the window was ordered in and still reads back not visible"
	case pageForegroundNoSuppressionSetter:
		return "this WebKit does not answer -_setPageVisibilityBasedProcessSuppressionEnabled:, so the page drops to the efficiency cores whenever the Mac goes idle"
	case pageForegroundSuppressionStuck:
		return "-_setPageVisibilityBasedProcessSuppressionEnabled:NO was sent, and suppression still reads back on, so the page drops to the efficiency cores whenever the Mac goes idle"
	}
	return "unknown status"
}
