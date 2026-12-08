//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package main

// A file with an //export may declare but not define C in its preamble, so the
// Dock menu's Objective-C lives in dock_menu_darwin.go and its callback here.

import "C"

// dockMenuNewWindow is the Dock menu's New Window, called on the main thread.
// openNewWindow does its work off it.
//
//export dockMenuNewWindow
func dockMenuNewWindow() { openWindowFromDockMenu() }
