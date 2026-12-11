//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package core

import (
	"os"
	"path/filepath"
	"testing"
)

// TestLinkedSkillFolders pins discovery of skill folders that are links, as
// tools that manage skills elsewhere install them: os.ReadDir reports such an
// entry as not a directory, and skipping it drops the skill without a word.
// A user root follows the link wherever it leads, listing the files at its
// target; a project root follows one only while it stays inside the project,
// since a cloned repository can carry a link to anywhere, and reports the
// skill as broken rather than dropping it.
func TestLinkedSkillFolders(t *testing.T) {
	base := t.TempDir()
	t.Setenv("JUGGLER_SKILLS_USER_DIR", filepath.Join(base, "user"))
	userRoot := filepath.Join(base, "user", "agents", "skills")
	project := filepath.Join(base, "project")
	projectRoot := filepath.Join(project, ".agents", "skills")

	makeSkill := func(dir, name string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Join(dir, "references"), 0o755); err != nil {
			t.Fatal(err)
		}
		skill := "---\nname: " + name + "\ndescription: A linked skill.\n---\nBody\n"
		if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte(skill), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "references", "notes.md"), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	link := func(target, at string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(at), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, at); err != nil {
			t.Skipf("cannot create symlinks here: %v", err)
		}
	}
	makeSkill(filepath.Join(base, "managed", "user-linked"), "user-linked")
	makeSkill(filepath.Join(base, "managed", "escapes"), "escapes")
	makeSkill(filepath.Join(project, "vendor", "stays-inside"), "stays-inside")
	link(filepath.Join(base, "managed", "user-linked"), filepath.Join(userRoot, "user-linked"))
	link(filepath.Join(base, "managed", "escapes"), filepath.Join(projectRoot, "escapes"))
	link(filepath.Join(project, "vendor", "stays-inside"), filepath.Join(projectRoot, "stays-inside"))

	found := map[string]Skill{}
	for _, s := range ListSkills(project) {
		found[s.Name] = s
	}

	userLinked, ok := found["user-linked"]
	switch {
	case !ok:
		t.Error("a user skill folder that is a link was not discovered")
	case userLinked.Error != "" || !userLinked.HasReferences:
		t.Errorf("user-linked = %+v; want a working skill with references", userLinked)
	default:
		_, files, err := ReadSkill(userLinked.Path)
		if err != nil {
			t.Fatalf("ReadSkill(%s): %v", userLinked.Path, err)
		}
		got := map[string]bool{}
		for _, f := range files {
			got[f.Path] = true
		}
		if !got["SKILL.md"] || !got["references/notes.md"] {
			t.Errorf("listing of a linked skill = %+v; want SKILL.md and references/notes.md", files)
		}
	}

	if s, ok := found["stays-inside"]; !ok || s.Error != "" {
		t.Errorf("stays-inside = %+v (found %v); a project link inside the project should work", s, ok)
	}
	if s, ok := found["escapes"]; !ok || s.Error == "" {
		t.Errorf("escapes = %+v (found %v); a project link leading out of the project should be reported broken", s, ok)
	}
	root, ok := SkillRootFor(project, "project", "agents")
	if !ok {
		t.Fatal("SkillRootFor found no project-agents root")
	}
	if root.Admits(filepath.Join(projectRoot, "escapes")) {
		t.Error("the project root admits a skill folder that links out of the project")
	}

	if name, clash := CollidingSkillDir(userRoot, "USER-LINKED"); !clash || name != "user-linked" {
		t.Errorf("CollidingSkillDir = %q, %v; a linked skill folder should count as taken", name, clash)
	}
}
