//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package doctor

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDoctorSkillAndHookFindings(t *testing.T) {
	base := t.TempDir()
	t.Setenv("JUGGLER_SKILLS_USER_DIR", base)
	good := filepath.Join(base, "juggler", "skills", "good")
	bad := filepath.Join(base, "juggler", "skills", "bad")
	hooks := filepath.Join(base, "config", "hooks")
	for _, d := range []string{good, bad, hooks} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	writeFile(t, filepath.Join(good, "SKILL.md"), "---\nname: good\ndescription: Does a thing\n---\nBody\n")
	writeFile(t, filepath.Join(bad, "SKILL.md"), "---\nname: bad\n---\nBody\n")
	writeFile(t, filepath.Join(hooks, "broken.md"), "---\nevent: nowhen\n---\n")

	env := Env{ConfigDir: filepath.Join(base, "config")}
	var skills, hookIDs []string
	for _, c := range registered() {
		for _, f := range c.Run(context.Background(), env) {
			switch {
			case strings.HasPrefix(f.ID, "skills."):
				skills = append(skills, f.ID)
			case strings.HasPrefix(f.ID, "hooks."):
				hookIDs = append(hookIDs, f.ID)
			}
		}
	}
	if len(skills) != 1 || skills[0] != "skills.broken:"+bad {
		t.Errorf("want only the skill with no description, got %v", skills)
	}
	if len(hookIDs) != 1 || hookIDs[0] != "hooks.broken:"+filepath.Join(hooks, "broken.md") {
		t.Errorf("want the broken hook, got %v", hookIDs)
	}
}
