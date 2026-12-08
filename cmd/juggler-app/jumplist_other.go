//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build !windows && !darwin

package main

// installAppIconMenu adds New Window to the app icon's menu: the Windows
// taskbar button's and the macOS Dock icon's. There is none elsewhere.
func installAppIconMenu(*appState) {}

// setAppIconTasks titles the app icon's New Window task; there is none
// elsewhere.
func setAppIconTasks(string) {}
