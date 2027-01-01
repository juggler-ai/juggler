//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package ops

import (
	"os"
	"path/filepath"
	"testing"
)

// TestResolveAdmitsGlobalInstructionFilesOnly pins the one widening of the read
// scope that no grant asked for: a conversation may read the user's global
// AGENTS.md (and its listed siblings) in the two global instruction folders,
// and nothing else there. <ConfigDir> also holds credentials.json, so a
// widening by folder rather than by exact name would hand the model the keys.
func TestResolveAdmitsGlobalInstructionFilesOnly(t *testing.T) {
	base := t.TempDir()
	t.Setenv("JUGGLER_SKILLS_USER_DIR", base)
	juggler := filepath.Join(base, "juggler")
	agents := filepath.Join(base, "agents")
	for _, dir := range []string{juggler, agents, filepath.Join(juggler, "sessions")} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	write := func(path string) string {
		t.Helper()
		if err := os.WriteFile(path, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		return path
	}

	admitted := []string{
		write(filepath.Join(juggler, "AGENTS.md")),
		write(filepath.Join(juggler, "AGENTS.local.md")),
		write(filepath.Join(agents, "AGENTS.md")),
		write(filepath.Join(agents, "CLAUDE.local.md")),
	}
	refused := []string{
		write(filepath.Join(juggler, "credentials.json")),
		write(filepath.Join(juggler, "sessions", "AGENTS.md")),
		write(filepath.Join(base, "AGENTS.md")),
		filepath.Join(juggler, "..", "AGENTS.md"),
	}

	scope := NewPathScope(t.TempDir(), nil)
	for _, path := range admitted {
		if _, err := scope.Resolve(path); err != nil {
			t.Errorf("Resolve(%s) refused a global instruction file: %v", path, err)
		}
	}
	for _, path := range refused {
		if _, err := scope.Resolve(path); err == nil {
			t.Errorf("Resolve(%s) admitted a path outside the project that is not a global instruction file", path)
		}
	}
}

// TestResolveAdmitsUserSkillFolders pins the other ungranted widening: the
// files of the user's own skills, which a loaded skill points the model at
// (its references, templates, scripts). Only the two skills folders — the
// rest of <ConfigDir> holds credentials — and only for reading: a write there
// still needs the user's approval. A symlink in a skill that leads out of
// the folder is judged by where it leads.
func TestResolveAdmitsUserSkillFolders(t *testing.T) {
	base := t.TempDir()
	t.Setenv("JUGGLER_SKILLS_USER_DIR", base)
	juggler := filepath.Join(base, "juggler")
	jugglerSkill := filepath.Join(juggler, "skills", "review")
	agentsSkill := filepath.Join(base, "agents", "skills", "report", "templates")
	for _, dir := range []string{jugglerSkill, agentsSkill} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	write := func(path string) string {
		t.Helper()
		if err := os.WriteFile(path, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		return path
	}
	creds := write(filepath.Join(juggler, "credentials.json"))
	link := filepath.Join(jugglerSkill, "creds.json")
	if err := os.Symlink(creds, link); err != nil {
		t.Fatal(err)
	}

	admitted := []string{
		write(filepath.Join(jugglerSkill, "SKILL.md")),
		write(filepath.Join(jugglerSkill, "HTML-REPORT.md")),
		write(filepath.Join(agentsSkill, "page.html")),
		filepath.Join(agentsSkill, "not-yet-written.md"),
	}
	refused := []string{
		creds,
		filepath.Join(juggler, "skills", "..", "credentials.json"),
		link,
		write(filepath.Join(base, "skills-elsewhere.md")),
	}

	scope := NewPathScope(t.TempDir(), nil)
	for _, path := range admitted {
		if _, err := scope.Resolve(path); err != nil {
			t.Errorf("Resolve(%s) refused a file in a user skills folder: %v", path, err)
		}
	}
	for _, path := range refused {
		if _, err := scope.Resolve(path); err == nil {
			t.Errorf("Resolve(%s) admitted a path outside the project and the skills folders", path)
		}
	}

	skillFile := filepath.Join(jugglerSkill, "SKILL.md")
	if err := scope.AuthorizeOutOfScopeWrite(skillFile, skillFile, "write", false); err == nil {
		t.Errorf("an unapproved write to %s was authorised; skills folders are admitted for reading only", skillFile)
	}
}

// TestResolveAdmitsLinkedUserSkills pins the read scope for a user skill
// folder that is a link to a folder elsewhere: a loaded skill names its files
// through the link, and the scope judges every path by where it leads, so
// without this the skill's references are refused. Only a real skill is
// followed (its target holds a SKILL.md), never one that takes in a global
// instruction folder — those hold credentials — and a link inside the linked
// skill is still judged by where it leads.
func TestResolveAdmitsLinkedUserSkills(t *testing.T) {
	base := t.TempDir()
	t.Setenv("JUGGLER_SKILLS_USER_DIR", filepath.Join(base, "user"))
	juggler := filepath.Join(base, "user", "juggler")
	skills := filepath.Join(base, "user", "agents", "skills")
	managed := filepath.Join(base, "managed", "report")
	plain := filepath.Join(base, "plain")
	for _, dir := range []string{filepath.Join(juggler, "skills"), skills, filepath.Join(managed, "references"), plain} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	write := func(path string) string {
		t.Helper()
		if err := os.WriteFile(path, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		return path
	}
	link := func(target, at string) {
		t.Helper()
		if err := os.Symlink(target, at); err != nil {
			t.Skipf("cannot create symlinks here: %v", err)
		}
	}
	write(filepath.Join(managed, "SKILL.md"))
	write(filepath.Join(managed, "references", "notes.md"))
	write(filepath.Join(plain, "notes.md"))
	write(filepath.Join(juggler, "SKILL.md")) // a planted SKILL.md does not open up the config folder
	creds := write(filepath.Join(juggler, "credentials.json"))
	link(creds, filepath.Join(managed, "creds.json"))
	link(managed, filepath.Join(skills, "report"))
	link(plain, filepath.Join(skills, "plain"))
	link(juggler, filepath.Join(skills, "config"))

	admitted := []string{
		filepath.Join(skills, "report", "SKILL.md"),
		filepath.Join(skills, "report", "references", "notes.md"),
		filepath.Join(skills, "report", "references", "not-yet-written.md"),
	}
	refused := []string{
		filepath.Join(skills, "report", "creds.json"),
		filepath.Join(skills, "plain", "notes.md"),
		filepath.Join(skills, "config", "credentials.json"),
		filepath.Join(managed, "SKILL.md"), // the target named directly is not a skills folder
	}

	scope := NewPathScope(t.TempDir(), nil)
	for _, path := range admitted {
		if _, err := scope.Resolve(path); err != nil {
			t.Errorf("Resolve(%s) refused a file of a linked user skill: %v", path, err)
		}
	}
	for _, path := range refused {
		if _, err := scope.Resolve(path); err == nil {
			t.Errorf("Resolve(%s) admitted a path outside the project and the skills folders", path)
		}
	}
}

// TestMkdirStaysInWritableScope: Resolve admits the user's skill folders and
// global instruction files for reading only, so mkdir — a write — must not
// create anything there, though it creates directories in the project.
func TestMkdirStaysInWritableScope(t *testing.T) {
	base := t.TempDir()
	t.Setenv("JUGGLER_SKILLS_USER_DIR", base)
	skills := filepath.Join(base, "juggler", "skills")
	if err := os.MkdirAll(skills, 0o755); err != nil {
		t.Fatal(err)
	}
	project := t.TempDir()
	ops := NewFileOperations(NewPathScope(project, nil))

	for _, path := range []string{
		filepath.Join(skills, "planted"),
		filepath.Join(base, "juggler", "AGENTS.md"),
	} {
		if _, err := ops.mkdir(map[string]any{"path": path, "recursive": true}); err == nil {
			t.Errorf("mkdir(%s) succeeded outside the writable scope", path)
		}
		if _, err := os.Stat(path); err == nil {
			t.Errorf("mkdir(%s) created a directory outside the writable scope", path)
		}
	}

	if _, err := ops.mkdir(map[string]any{"path": "sub/dir", "recursive": true}); err != nil {
		t.Fatalf("mkdir in the project: %v", err)
	}
	if info, err := os.Stat(filepath.Join(project, "sub", "dir")); err != nil || !info.IsDir() {
		t.Errorf("mkdir in the project made no directory: %v", err)
	}
}
