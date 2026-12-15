//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package doctor

import (
	"context"
	"fmt"
	"io/fs"
	"path/filepath"
	"strings"

	"juggler/cmd/juggler/gitview"
	"juggler/cmd/juggler/msg"
)

// The size past which a folder Juggler fills is worth mentioning. None of
// them is a fault: they are what the user may want to reclaim.
const (
	binWarnBytes   int64 = 1 << 30 // the project's bin of deleted conversations
	logsWarnBytes  int64 = 1 << 30 // every project's logs together
	cacheWarnBytes int64 = 1 << 30 // the regenerable cache
)

// There is no check for a stale lock: the project and server locks are
// flocks, which the operating system releases when their holder exits, so a
// lock cannot outlive its process.
func init() {
	Register(Check{ID: "storage", Run: checkStorage})
	Register(Check{ID: "worktrees", Run: checkWorktrees})
}

// checkStorage reports the folders that have grown large enough to be worth
// reclaiming.
func checkStorage(ctx context.Context, env Env) []Finding {
	var out []Finding
	if env.ProjectState != "" {
		if n := dirSize(ctx, filepath.Join(env.ProjectState, "trash")); n > binWarnBytes {
			out = append(out, Finding{
				ID: "storage.bin", Severity: SeverityWarn,
				Title: msg.New("Deleted conversations in the bin take {size}", "size", humanBytes(n)),
				Path:  filepath.Join(env.ProjectState, "trash"),
				Fix:   &FixHint{Kind: "setting", Description: msg.New("Empty the bin from the conversation list")},
			})
		}
	}
	if env.LogDir != "" {
		if n := dirSize(ctx, env.LogDir); n > logsWarnBytes {
			out = append(out, Finding{
				ID: "storage.logs", Severity: SeverityWarn,
				Title: msg.New("Juggler's logs take {size}", "size", humanBytes(n)),
				Path:  env.LogDir,
				Fix:   &FixHint{Kind: "advice", Description: msg.New("Delete old project log folders you no longer need")},
			})
		}
	}
	if env.CacheDir != "" {
		if n := dirSize(ctx, env.CacheDir); n > cacheWarnBytes {
			out = append(out, Finding{
				ID: "storage.cache", Severity: SeverityWarn,
				Title:  msg.New("Juggler's cache takes {size}", "size", humanBytes(n)),
				Detail: msg.New("Everything in it is rebuilt when needed."),
				Path:   env.CacheDir,
				Fix:    &FixHint{Kind: "advice", Description: msg.New("Delete the cache folder while Juggler is closed")},
			})
		}
	}
	return out
}

// dirSize is the total size of the regular files under root; 0 for a folder
// that does not exist. It stops early, with what it has counted, when ctx
// ends.
func dirSize(ctx context.Context, root string) int64 {
	var total int64
	_ = filepath.WalkDir(root, func(_ string, d fs.DirEntry, err error) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil || d.IsDir() {
			return nil
		}
		if info, err := d.Info(); err == nil {
			total += info.Size()
		}
		return nil
	})
	return total
}

// humanBytes renders a size for a title: "1.4 GB", "320 MB".
func humanBytes(n int64) string {
	const unit = 1024
	units := []string{"B", "KB", "MB", "GB", "TB"}
	f, i := float64(n), 0
	for f >= unit && i < len(units)-1 {
		f /= unit
		i++
	}
	return strings.TrimSuffix(fmt.Sprintf("%.1f", f), ".0") + " " + units[i]
}

// checkWorktrees reports the project's git worktrees whose folders have gone:
// git keeps their records, and their branches stay checked out, until they are
// pruned. A project that is not a repository, or a machine with no git, has
// nothing to report.
func checkWorktrees(ctx context.Context, env Env) []Finding {
	if env.Project == "" {
		return nil
	}
	w, err := gitview.ListWorktrees(ctx, env.Project, "")
	if err != nil {
		return nil
	}
	return worktreeFindings(w.Trees)
}

// worktreeFindings is the testable core of checkWorktrees.
func worktreeFindings(trees []gitview.Worktree) []Finding {
	var out []Finding
	for _, t := range trees {
		if !t.Prunable || t.Locked {
			continue
		}
		f := Finding{
			ID:       "worktrees.prunable:" + t.Path,
			Severity: SeverityWarn,
			Title:    msg.New("The worktree at {path} has been deleted, but git still records it", "path", t.Path),
			Fix: &FixHint{Kind: "command", Command: "git worktree prune",
				Description: msg.New("Prune the worktrees whose folders are gone")},
		}
		if t.Branch != "" {
			f.Detail = msg.New("Its branch {branch} stays checked out there, so no other worktree can check it out.", "branch", t.Branch)
		}
		out = append(out, f)
	}
	return out
}
