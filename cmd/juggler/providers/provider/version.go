//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package provider

// Version is a model version as its dotted numeric parts: "5.10" is {5, 10}.
// Versions order part by part, never as decimals, so 5.10 is later than 5.6.
type Version []int

// ParseVersion reads s as a dotted version ("6", "5.6", "5.10"). It returns
// nil for anything else: an empty string, a part that is not digits, or a
// first part of more than two digits, which is a size or a date rather than a
// version.
func ParseVersion(s string) Version {
	v, _ := readVersion([]string{s}, "")
	return v
}

// Compare orders v against w: -1, 0 or 1. A missing part reads as 0, so "5"
// and "5.0" are the same version.
func (v Version) Compare(w Version) int {
	return compareVersions(v, w)
}

// AtLeast reports whether v is w or later.
func (v Version) AtLeast(w Version) bool {
	return v.Compare(w) >= 0
}
