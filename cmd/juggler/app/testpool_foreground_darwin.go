//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build darwin && !production

package app

/*
#cgo CFLAGS: -x objective-c -fobjc-arc
#cgo LDFLAGS: -framework Cocoa -framework WebKit

#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

// With occlusion detection off, WebKit counts a page as visible whenever its
// window is ordered in, whatever WindowServer says covers it or where the
// window sits. WebKit SPI: declared here, sent only behind -respondsToSelector:.
@interface WKWebView (JugglerTestPoolForeground)
- (void)_setWindowOcclusionDetectionEnabled:(BOOL)enabled;
- (BOOL)_windowOcclusionDetectionEnabled;
@end

// A visible page is still suppressed — its web process App-Napped into the
// background band — once it is visually idle and doing nothing WebKit counts
// as active (loading, audible, its window key). Visual idleness is
// WindowServer's machine-wide "window modifications have stopped", which
// arrives when nobody has touched the Mac for a while: every page of every
// pool server at once. With this preference off, WebKit never suppresses the
// page (WebPage::updateThrottleState). SPI, like the occlusion switch.
@interface WKPreferences (JugglerTestPoolForeground)
- (void)_setPageVisibilityBasedProcessSuppressionEnabled:(BOOL)enabled;
- (BOOL)_pageVisibilityBasedProcessSuppressionEnabled;
@end

enum {
	foregroundNoWebView = 0,
	foregroundNoSetter = -1,
	foregroundDidNotStick = -2,
	foregroundNotOrderedIn = -3,
	foregroundNoSuppressionSetter = -4,
	foregroundSuppressionDidNotStick = -5,
	foregroundOK = 1,
};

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

// presentToWebKitOnly orders a test window in where nobody can see or reach it
// — far off every screen, fully transparent, ignoring the mouse, out of
// Mission Control and window cycling, without activating the app — and tells
// its web view to ignore occlusion, so WebKit treats the page as visible, and
// never to suppress it, so it stays in the foreground band while the Mac sits
// idle.
static int presentToWebKitOnly(void* nsWindow) {
	if (nsWindow == NULL) {
		return foregroundNoWebView;
	}
	NSWindow* window = (__bridge NSWindow*)nsWindow;
	WKWebView* webView = findForegroundWebView(window.contentView);
	if (webView == nil) {
		return foregroundNoWebView;
	}
	if (![webView respondsToSelector:@selector(_setWindowOcclusionDetectionEnabled:)]) {
		return foregroundNoSetter;
	}
	[webView _setWindowOcclusionDetectionEnabled:NO];
	if ([webView respondsToSelector:@selector(_windowOcclusionDetectionEnabled)] && [webView _windowOcclusionDetectionEnabled]) {
		return foregroundDidNotStick;
	}
	window.alphaValue = 0;
	window.ignoresMouseEvents = YES;
	window.collectionBehavior = NSWindowCollectionBehaviorTransient | NSWindowCollectionBehaviorIgnoresCycle | NSWindowCollectionBehaviorStationary;
	[window setFrameOrigin:NSMakePoint(-30000, -30000)];
	[window orderFrontRegardless];
	if (!window.isVisible) {
		return foregroundNotOrderedIn;
	}
	WKPreferences* prefs = webView.configuration.preferences;
	if (![prefs respondsToSelector:@selector(_setPageVisibilityBasedProcessSuppressionEnabled:)]) {
		return foregroundNoSuppressionSetter;
	}
	[prefs _setPageVisibilityBasedProcessSuppressionEnabled:NO];
	if ([prefs respondsToSelector:@selector(_pageVisibilityBasedProcessSuppressionEnabled)] && [prefs _pageVisibilityBasedProcessSuppressionEnabled]) {
		return foregroundSuppressionDidNotStick;
	}
	return foregroundOK;
}

// Held for the life of the process; never ended.
static id latencyCriticalActivity;

static void beginLatencyCriticalActivity(void) {
	if (latencyCriticalActivity != nil) {
		return;
	}
	latencyCriticalActivity = [[NSProcessInfo processInfo]
		beginActivityWithOptions:(NSActivityUserInitiated | NSActivityLatencyCritical)
		                  reason:@"Juggler test pool: suites wait on this process's timers"];
}
*/
import "C"

import (
	"github.com/wailsapp/wails/v3/pkg/application"
)

// keepTestServerForeground keeps the test server process itself out of the
// utility band for its whole life.
//
// An accessory app with no window WindowServer counts as visible is clamped to
// utility QoS (priority 20 in `ps`) once the Mac goes idle — the same
// machine-wide trigger that suppresses its pages (see presentToWebKitOnly) —
// and the user-initiated activity osactivity.Begin holds does not prevent it.
// Measured on the browser suite: every pool server dropped from 46-54 to 20
// within 35-60s of starting, all at the same second; with this activity none
// did. This activity differs from osactivity's in two ways, latency-critical
// and not allowing idle system sleep; which of them lifts the clamp was not
// separated, and a test run has no use for either. Under `make test-all`'s load a server
// in the utility band went 30-60s without running, which read in its log as
// silence and in the suites as a worker that never answered.
//
// Call once, before the windows exist. A no-op if called again.
func keepTestServerForeground() { C.beginLatencyCriticalActivity() }

// keepTestPageForeground keeps a test window's web process in the foreground
// scheduling band, so the suites run on the performance cores. Reports whether
// it took effect.
//
// WebKit gives the process behind a page in a never-shown window background
// QoS about 30 seconds after load (priority 4 in `ps`), and on Apple silicon
// that band runs on the efficiency cores alone: measured, the twelve slowest
// unit suites took 86.7s that way against 15.8s with the window shown, and
// `make test-all` about 13 minutes against 4. WKPreferences' inactive-scheduling
// policy does not change the band; a page WebKit counts as visible keeps it.
// The window is ordered in where it cannot be seen, rather than shown, so a
// run puts nothing on screen and takes no focus.
//
// Visible is not enough on its own: a visible page is suppressed into the same
// band once the Mac goes idle, so the page's process suppression is switched
// off too. Measured with visibility alone, every pool web process dropped from
// 47 to 4 at the same second, 35-60s into the browser suite, and under
// `make test-all`'s load went 30-110s unscheduled; with suppression off, none
// left 47 in a whole `make test-all`.
//
// JUGGLER_TEST_BACKGROUND_POOL=1 leaves the window hidden, which is the
// efficiency-core pool kept as a stress mode (testPoolBackgroundRequested).
//
// Lives in a `!production` file for the reason the timer switch does
// (unthrottleHiddenPageTimers): the selector strings are compiled in wherever
// the category is declared, and only the test pool wants them.
//
// Must run on the main thread, after the window's web view exists.
func keepTestPageForeground(win *application.WebviewWindow) bool {
	handle := win.NativeWindow()
	if handle == nil {
		return false
	}
	switch C.presentToWebKitOnly(handle) {
	case C.foregroundNoWebView:
		return false
	case C.foregroundNoSetter:
		reportUnthrottle("this WebKit does not answer -_setWindowOcclusionDetectionEnabled:, so the test pages stay hidden and run on the efficiency cores", true)
		return false
	case C.foregroundDidNotStick:
		reportUnthrottle("-_setWindowOcclusionDetectionEnabled:NO was sent, and occlusion detection still reads back on: the test pages stay hidden and run on the efficiency cores", true)
		return false
	case C.foregroundNotOrderedIn:
		reportUnthrottle("the test window was ordered in and still reads back not visible: its pages stay hidden and run on the efficiency cores", true)
		return false
	case C.foregroundNoSuppressionSetter:
		reportUnthrottle("this WebKit does not answer -_setPageVisibilityBasedProcessSuppressionEnabled:, so the test pages drop to the efficiency cores whenever the Mac goes idle", true)
		return false
	case C.foregroundSuppressionDidNotStick:
		reportUnthrottle("-_setPageVisibilityBasedProcessSuppressionEnabled:NO was sent, and suppression still reads back on: the test pages drop to the efficiency cores whenever the Mac goes idle", true)
		return false
	}
	return true
}
