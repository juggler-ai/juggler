//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

//go:build windows

package term

import (
	"os"
	"os/exec"
	"path/filepath"

	"juggler/cmd/juggler/ops"
)

// detectProfiles is PowerShell (7 when installed, otherwise the one Windows
// ships, and the default either way), Command Prompt, Git Bash when Git for
// Windows is installed, and each WSL distro.
func detectProfiles() []Profile {
	var list []Profile
	if p, err := exec.LookPath("pwsh.exe"); err == nil {
		list = append(list, Profile{ID: "pwsh", Label: "PowerShell", path: p, args: []string{"-NoLogo"}})
	}
	if p := system32("WindowsPowerShell", "v1.0", "powershell.exe"); p != "" {
		list = append(list, Profile{ID: "powershell", Label: "Windows PowerShell", path: p, args: []string{"-NoLogo"}})
	}
	if p := system32("cmd.exe"); p != "" {
		list = append(list, Profile{ID: "cmd", Label: "Command Prompt", path: p})
	}
	if p := ops.GitBashPath(); p != "" {
		list = append(list, Profile{
			ID: "gitbash", Label: "Git Bash", path: p, args: []string{"--login", "-i"},
			// Git Bash's profile changes to the home folder unless told to stay.
			env: map[string]string{"CHERE_INVOKING": "1", "MSYSTEM": "MINGW64"},
		})
	}
	if wsl := system32("wsl.exe"); wsl != "" {
		for _, d := range ops.WSLDistros() {
			list = append(list, Profile{
				ID: "wsl:" + d, Label: d + " (WSL)", path: wsl, args: []string{"-d", d},
				dirArgs: func(dir string) []string { return []string{"--cd", dir} },
				noJobs:  true,
			})
		}
	}
	if len(list) > 0 {
		list[0].Default = true
	}
	return list
}

// system32 is a file under the Windows system folder, or "" when it is missing.
func system32(parts ...string) string {
	root := os.Getenv("SystemRoot")
	if root == "" {
		root = `C:\Windows`
	}
	p := filepath.Join(append([]string{root, "System32"}, parts...)...)
	if st, err := os.Stat(p); err == nil && !st.IsDir() {
		return p
	}
	return ""
}
