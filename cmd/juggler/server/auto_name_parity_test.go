//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"os"
	"regexp"
	"strconv"
	"testing"

	"juggler/cmd/juggler/core"
)

// TestAutoNameMaxLenMatchesJS pins the auto-namer's title cap to the browser's
// MAX_CONVERSATION_NAME_LENGTH. Both count code points (runes): a title the
// server writes at the cap must still be a name the rename editor accepts, or
// editing an emoji-bearing title fails validation. Both must also sit within
// core.SanitizedNameMaxRunes, so an accepted name is never cut when its folder
// is written.
func TestAutoNameMaxLenMatchesJS(t *testing.T) {
	const jsPath = "../../../web/js/utils/constants.js"
	raw, err := os.ReadFile(jsPath)
	if err != nil {
		t.Fatalf("read %s: %v", jsPath, err)
	}
	m := regexp.MustCompile(`export const MAX_CONVERSATION_NAME_LENGTH = (\d+);`).FindSubmatch(raw)
	if m == nil {
		t.Fatalf("MAX_CONVERSATION_NAME_LENGTH not found in %s", jsPath)
	}
	js, _ := strconv.Atoi(string(m[1]))
	if js != autoNameMaxLen {
		t.Fatalf("MAX_CONVERSATION_NAME_LENGTH = %d in %s, autoNameMaxLen = %d: change both together", js, jsPath, autoNameMaxLen)
	}
	if autoNameMaxLen > core.SanitizedNameMaxRunes {
		t.Fatalf("autoNameMaxLen = %d exceeds core.SanitizedNameMaxRunes = %d", autoNameMaxLen, core.SanitizedNameMaxRunes)
	}
}
