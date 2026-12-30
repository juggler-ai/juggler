//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package app

import (
	"bytes"
	"errors"
	"fmt"
	"io/fs"
	"regexp"
	"strings"

	"juggler/web"
)

// kitExample finds the starter soundscape in the kit's header: the one fenced
// javascript block, every line behind the comment's " * ".
var kitExample = regexp.MustCompile("(?s)```javascript\n(.*?)\n \\* ```")

// kitExampleManifest is the starter's id and name, which a scaffold renames.
const kitExampleManifest = "id: 'tick', name: 'Tick'"

// soundscapeID turns an extension's folder name into a soundscape id:
// lowercase letters, digits and hyphens.
func soundscapeID(base string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(base) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
		} else if b.Len() > 0 && !strings.HasSuffix(b.String(), "-") {
			b.WriteByte('-')
		}
	}
	id := strings.TrimSuffix(b.String(), "-")
	if id == "" {
		return "soundscape"
	}
	return id
}

// jsString quotes s as a single-quoted JavaScript string.
func jsString(s string) string {
	return "'" + strings.NewReplacer(`\`, `\\`, `'`, `\'`, "\n", `\n`).Replace(s) + "'"
}

// starterSoundscape is the kit's Tick starter (web/sdk/soundscape-kit.js),
// read from the embedded SDK so it is the example the kit's own test runs,
// renamed to id and name. It leaves out the starter's recording: a scaffold
// ships no audio, and without it the starter plays its synthesised bell.
func starterSoundscape(sdk fs.FS, id, name string) (string, error) {
	src, err := fs.ReadFile(sdk, "sdk/soundscape-kit.js")
	if err != nil {
		return "", err
	}
	// A checkout that gave the kit CRLF endings embeds them; the example and
	// the starter written from it are LF either way.
	m := kitExample.FindSubmatch(bytes.ReplaceAll(src, []byte("\r\n"), []byte("\n")))
	if m == nil {
		return "", errors.New("the soundscape kit's header has no example")
	}
	var lines []string
	for _, line := range strings.Split(string(m[1]), "\n") {
		line = strings.TrimPrefix(strings.TrimPrefix(line, " *"), " ")
		if strings.Contains(line, "static SAMPLES") {
			continue
		}
		lines = append(lines, line)
	}
	code := strings.Join(lines, "\n") + "\n"
	if !strings.Contains(code, kitExampleManifest) {
		return "", errors.New("the soundscape kit's example is no longer named Tick")
	}
	return strings.Replace(code, kitExampleManifest, "id: "+jsString(id)+", name: "+jsString(name), 1), nil
}

// soundscapeEngineAPI is the SDK floor a soundscape extension asks for: the
// version that brought `provides.soundscapes`. A lower one loads on a host that
// has nothing to play it with.
const soundscapeEngineAPI = "^1.9.0"

// scaffoldSoundscapeExtension returns the relative-path → content map for a
// new extension named base that provides one soundscape, and nothing else.
func scaffoldSoundscapeExtension(base string) (map[string]string, error) {
	id := soundscapeID(base)
	code, err := starterSoundscape(web.Files, id, base)
	if err != nil {
		return nil, err
	}
	manifest := fmt.Sprintf(`{
  "id": %q,
  "name": %q,
  "version": "0.1.0",
  "author": "you",
  "engineApi": %q,
  "permissions": [],
  "provides": {
    "soundscapes": ["sounds/*-soundscape.js"]
  }
}
`, "@local/"+base, base, soundscapeEngineAPI)

	readme := fmt.Sprintf("# %[1]s\n\nA Juggler soundscape: what agents sound like while they work.\n\n"+
		"## Hear it\n\n"+
		"Open the **Soundscape Lab**: from the Pinboard's add menu, or ask the agent to\n"+
		"\"open the Soundscape Lab on %[1]s\". Explore plays each sound with what it\n"+
		"means; Build is where you tune it: desks, every sound on a button, Levels,\n"+
		"Check, and Save as WAV. Saving `sounds/%[2]s-soundscape.js` reloads it in the\n"+
		"lab at once. To hear it while agents work, choose it from the bell menu.\n\n"+
		"## Load it\n\n"+
		"With the `juggler` command:\n\n"+
		"```bash\njuggler ext link ./%[1]s\n```\n\n"+
		"Without it (the macOS app does not put `juggler` on your PATH), move or copy\n"+
		"this folder into your extensions folder: `~/.juggler/extensions/` on macOS,\n"+
		"`%%USERPROFILE%%\\.juggler\\extensions\\` on Windows, `~/.config/juggler/extensions/`\n"+
		"on Linux. A running Juggler picks it up at once, and reloads it whenever one\n"+
		"of its code files changes.\n\n"+
		"## Make it yours\n\n"+
		"`sounds/%[2]s-soundscape.js` is the kit's starter: a soft tick while an agent\n"+
		"works, a bell when one needs you. Its `MANIFEST` names it; `createEnsemble`\n"+
		"maps what each agent is doing to sound. Build it from `juggler/soundscape-kit`,\n"+
		"whose levels, key and manners keep it as loud as, and in tune with, every\n"+
		"other soundscape. To use a recording, put the file beside the module and\n"+
		"name it in `static SAMPLES`; `sampleOr` plays it, or the synthesised\n"+
		"stand-in until it loads, or if it never does; the lab's status line says\n"+
		"which slots play a recording and which their stand-in. Replacing an audio\n"+
		"file reloads nothing by itself: press **Reload extensions** in the extension\n"+
		"catalog (or save the module) and the lab plays the new take.\n\n"+
		"**Check** in the lab's Build tab runs the rules every soundscape keeps (never\n"+
		"silent while an agent works, quiet while it waits, a call that stops, every bus\n"+
		"within its limit) and lists what breaks them in plain words, as the host's own\n"+
		"tests do. `checkSoundscape` in `juggler/soundscape-kit` is the same check, for\n"+
		"a test of your own.\n\n"+
		"## Reference\n\n"+
		"- `docs/writing-a-soundscape.md` — writing one, with the lab as the way to work.\n"+
		"- `web/sdk/soundscape.js` — the base class and every sound a soundscape makes.\n"+
		"- `web/sdk/soundscape-kit.js` — the kit: primitives, levels, manners, Check.\n",
		base, id)

	return map[string]string{
		extManifestFile:                   manifest,
		"sounds/" + id + "-soundscape.js": code,
		"README.md":                       readme,
	}, nil
}
