//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

// Package passwordwords makes passwords of random words: what a pairing
// password is suggested as. The words are BIP 39's English list (english.txt,
// MIT, BIP39-LICENSE): 2048 lower-case ASCII words, no two sharing their first
// four letters, so a password made of them types the same on any keyboard and
// is not translated.
package passwordwords

import (
	"crypto/rand"
	_ "embed"
	"math/big"
	"strings"
)

//go:embed english.txt
var english string

// Words is the list, in its order.
var Words = strings.Fields(english)

// New is n words drawn at random, joined by hyphens: 11 bits each.
func New(n int) string {
	out := make([]string, n)
	limit := big.NewInt(int64(len(Words)))
	for i := range out {
		k, err := rand.Int(rand.Reader, limit)
		if err != nil {
			panic("passwordwords: crypto/rand failed: " + err.Error())
		}
		out[i] = Words[k.Int64()]
	}
	return strings.Join(out, "-")
}
