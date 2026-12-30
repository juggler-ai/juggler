//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"

	"juggler/cmd/juggler/gitrepo"
	"juggler/cmd/juggler/msg"
	"juggler/cmd/juggler/ops"
)

// The github tool: the GitHub pin's reads of a tree's GitHub repository, made
// with the GitHub CLI (gh) the user has installed and logged in, as operations
// of the tool "github" in the server's ops table (Server.opsTable).
//
// It is ClientOnly — it acts for the user in the pin, so the agent's tool
// calls never reach it (handlers.OpsAPI); the agent runs gh through its own,
// approved, shell — and not AnyTree: it runs only in a workspace. Its
// operations, each in the tree the call names:
//
//   - repos {}: the repositories in the tree a pin can be set to, as the git
//     client names them ("" the tree's own), as a githubRepos. It runs no gh.
//   - list {kind, search?, repo?}: the open issues (kind "issues") or pull
//     requests ("prs"), or the recent GitHub Actions workflow runs ("runs"),
//     of one of those repositories, as a githubList.
//   - item {kind, number, repo?}: one issue or pull request, with its body
//     and, for a pull request, its checks — or one run, by its id, with its
//     jobs — as a githubItem.
//   - delete {kind: "runs", number, repo?}: deletes one workflow run, by its
//     id (`gh run delete`). Runs are the only kind it deletes; the pin asks
//     the user first.
//   - cancel {kind: "runs", number, repo?}: cancels one workflow run in
//     progress, by its id (`gh run cancel`). Runs are the only kind it
//     cancels; the pin asks the user first.
//
// A read runs gh in the repository repo names — the tree's own when it names
// none, so a project whose root is one repository and whose subfolders are
// others reads whichever the pin is set to. A named repository must be one the
// git client's search finds in the tree (gitrepo.ResolveRepo); anything else
// is refused before gh runs. The read then asks gh which GitHub repository
// that is (`gh repo view`) and names it outright (-R), so the two can never
// disagree about which remote is meant. Every command is a fixed argv run
// without a shell: the only text a caller supplies is a search, which travels
// as one argument, --search=<text>, and the number of an item, which must be
// a positive whole number. gh cannot search runs, so a search of runs never
// reaches gh: it filters the runs listed (githubRunsMatching).
//
// The states the pin explains rather than reports fail with a code
// (ops.CodedError): githubCodeMissing, githubCodeUnauthenticated,
// githubCodeNoRepository, githubCodeNoSuchRepository. Any other failure is an
// error saying what gh said.

// githubToolID is the github tool's id on the wire.
const githubToolID = "github"

// The codes of the failures the pin explains (see the tool's comment).
const (
	// githubCodeMissing is gh not installed, or not where the server looks.
	githubCodeMissing = "GH_MISSING"
	// githubCodeUnauthenticated is gh installed but not logged in.
	githubCodeUnauthenticated = "GH_UNAUTHENTICATED"
	// githubCodeNoRepository is a tree that is not a repository, or none of
	// whose remotes is on a GitHub host gh knows.
	githubCodeNoRepository = "GH_NO_REPOSITORY"
	// githubCodeNoSuchRepository is a repository a pin was set to that the
	// tree does not hold: another workspace's tree, or one since removed.
	githubCodeNoSuchRepository = "GH_NO_SUCH_REPOSITORY"
)

// githubRepos is the repositories a pin can be set to, by path in the tree
// ("" the tree's own), the tree's own first and the rest in order.
type githubRepos struct {
	Repos []string `json:"repos"`
}

// A pull request's checks, summed up (checksSummary) or one by one
// (githubCheck.State). A summary is "" when nothing ran that counts.
const (
	githubChecksPass    = "pass"
	githubChecksFail    = "fail"
	githubChecksPending = "pending"
	githubChecksSkipped = "skipped"
)

// githubListLimit is how many open items a list asks for, newest first; a
// search reaches the rest.
const githubListLimit = "50"

// githubSearchLimit bounds the search text a list passes on, in bytes.
const githubSearchLimit = 256

// githubBodyLimit bounds an item's body, in bytes; a longer one is cut at a
// character boundary and marked truncated.
const githubBodyLimit = 64 * 1024

// The fields each read asks gh for: an item's are a list entry's and more.
const (
	githubIssueFields = "number,title,url,author,labels,updatedAt"
	githubPRFields    = githubIssueFields + ",isDraft,reviewDecision,headRefName,statusCheckRollup"
	githubItemFields  = "body,state"
	githubRunFields   = "databaseId,number,displayTitle,workflowName,status,conclusion,headBranch,event,url,updatedAt"
)

// nameWithOwnerPattern is a repository's owner/name as gh reports it: the
// only shape the tool puts after -R, with a host when not github.com. Neither
// part may start with a hyphen, so neither can be read as an option.
var nameWithOwnerPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9_.][A-Za-z0-9_.-]*$`)

// ghBinary is the gh the tool runs: found on PATH, which the app repairs from
// the login shell at startup, so a Homebrew install is found from the Dock.
// Tests point it elsewhere.
var ghBinary = "gh"

// ghResult is what one finished gh command said.
type ghResult struct {
	stdout   []byte
	stderr   string
	exitCode int
}

// runGH runs gh with args in dir. It fails only when gh could not be run at
// all (or ctx ended); a gh that ran and failed answers with its exit code and
// what it wrote to stderr. Tests replace it.
var runGH = func(ctx context.Context, dir string, args []string) (ghResult, error) {
	cmd := exec.CommandContext(ctx, ghBinary, args...)
	cmd.Dir = dir
	cmd.Env = githubEnv()
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	var exit *exec.ExitError
	if errors.As(err, &exit) && ctx.Err() == nil {
		return ghResult{stdout: out, stderr: stderr.String(), exitCode: exit.ExitCode()}, nil
	}
	if err != nil {
		return ghResult{}, err
	}
	return ghResult{stdout: out}, nil
}

// githubEnv is the inherited environment with gh told it has no terminal to
// prompt on, page into or colour, and without what would point it at another
// repository than the tree's: GH_REPO names one outright, and git's own
// variables would move the remotes it reads.
func githubEnv() []string {
	env := make([]string, 0, len(os.Environ())+6)
	for _, kv := range os.Environ() {
		name, _, _ := strings.Cut(kv, "=")
		switch strings.ToUpper(name) {
		case "GH_REPO", "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR":
			continue
		}
		env = append(env, kv)
	}
	return append(env, "GH_PROMPT_DISABLED=1", "GH_NO_UPDATE_NOTIFIER=1", "GH_SPINNER_DISABLED=1",
		"GH_PAGER=", "NO_COLOR=1", "GIT_TERMINAL_PROMPT=0")
}

// githubRepo is the repository a tree is on GitHub. Target is how a command
// names it after -R: owner/name, prefixed by its host when that is not
// github.com. Path is the folder it was read in, as repo named it ("" the
// tree's own).
type githubRepo struct {
	NameWithOwner string `json:"nameWithOwner"`
	URL           string `json:"url"`
	Target        string `json:"target"`
	Path          string `json:"path"`
}

// githubLabel is one of an item's labels; Color is hex without the '#'.
type githubLabel struct {
	Name  string `json:"name"`
	Color string `json:"color"`
}

// githubEntry is one issue or pull request as a list shows it. Draft and
// Review are a pull request's alone: Review is GitHub's review decision
// (APPROVED, CHANGES_REQUESTED, REVIEW_REQUIRED or ""). Branch is a pull
// request's or a run's head branch. Checks is a pull request's head commit's
// checks summed up (checksSummary), or a run's own outcome (runState).
//
// A run is an entry too: Number is its id (databaseId), the number its page
// and every gh run command name it by, Title its display title, Workflow its
// workflow's name, RunNumber its number among that workflow's runs (what
// GitHub shows beside it) and Event what started it. It has no author or
// labels.
type githubEntry struct {
	Number    int           `json:"number"`
	Title     string        `json:"title"`
	URL       string        `json:"url"`
	Author    string        `json:"author"`
	Labels    []githubLabel `json:"labels"`
	UpdatedAt string        `json:"updatedAt"`
	Draft     bool          `json:"draft,omitempty"`
	Review    string        `json:"review,omitempty"`
	Branch    string        `json:"branch,omitempty"`
	Checks    string        `json:"checks,omitempty"`
	Workflow  string        `json:"workflow,omitempty"`
	RunNumber int           `json:"runNumber,omitempty"`
	Event     string        `json:"event,omitempty"`
}

// githubList is a list's answer: the repository, and its open items.
type githubList struct {
	Repo  githubRepo    `json:"repo"`
	Items []githubEntry `json:"items"`
}

// githubCheck is one of a pull request's checks: a check run, named by its
// workflow and job, or a commit status, named by its context — or one of a
// run's jobs, named by the job, with its id (Job), which gh run view --job
// names it by.
type githubCheck struct {
	Name     string `json:"name"`
	Workflow string `json:"workflow,omitempty"`
	State    string `json:"state"`
	URL      string `json:"url,omitempty"`
	Job      int    `json:"job,omitempty"`
}

// githubItem is an item's answer: the repository, the item as a list shows
// it, its body (as written, Markdown), its state
// (OPEN, CLOSED, MERGED) and, for a pull request, its checks. A run has no
// body; its state is gh's status (queued, in_progress, completed…) and its
// checks are its jobs.
type githubItem struct {
	Repo      githubRepo    `json:"repo"`
	Item      githubEntry   `json:"item"`
	Body      string        `json:"body"`
	Truncated bool          `json:"truncated,omitempty"`
	State     string        `json:"state"`
	Checks    []githubCheck `json:"checks,omitempty"`
}

// ghItem is an issue or pull request as gh's --json writes it.
type ghItem struct {
	Number int    `json:"number"`
	Title  string `json:"title"`
	URL    string `json:"url"`
	Author struct {
		Login string `json:"login"`
	} `json:"author"`
	Labels            []githubLabel `json:"labels"`
	UpdatedAt         string        `json:"updatedAt"`
	IsDraft           bool          `json:"isDraft"`
	ReviewDecision    string        `json:"reviewDecision"`
	HeadRefName       string        `json:"headRefName"`
	StatusCheckRollup []ghCheck     `json:"statusCheckRollup"`
	Body              string        `json:"body"`
	State             string        `json:"state"`
}

// ghCheck is one entry of a pull request's statusCheckRollup: a CheckRun
// (Name, WorkflowName, DetailsURL, Status, Conclusion) or a StatusContext
// (Context, TargetURL, State).
type ghCheck struct {
	Typename     string `json:"__typename"`
	Name         string `json:"name"`
	WorkflowName string `json:"workflowName"`
	DetailsURL   string `json:"detailsUrl"`
	Status       string `json:"status"`
	Conclusion   string `json:"conclusion"`
	Context      string `json:"context"`
	TargetURL    string `json:"targetUrl"`
	State        string `json:"state"`
}

// entry is the item as a list shows it.
func (i ghItem) entry() githubEntry {
	labels := i.Labels
	if labels == nil {
		labels = []githubLabel{}
	}
	return githubEntry{
		Number: i.Number, Title: i.Title, URL: i.URL, Author: i.Author.Login, Labels: labels,
		UpdatedAt: i.UpdatedAt, Draft: i.IsDraft, Review: i.ReviewDecision, Branch: i.HeadRefName,
		Checks: checksSummary(i.StatusCheckRollup),
	}
}

// state is one check's state: a check run is pending until it completes, and
// then passed, skipped (skipped, neutral, stale) or failed (anything else —
// a failure, a time-out, a cancellation, an action required); a commit status
// is passed, pending or failed.
func (c ghCheck) state() string {
	if c.Typename == "StatusContext" {
		switch c.State {
		case "SUCCESS":
			return githubChecksPass
		case "PENDING", "EXPECTED":
			return githubChecksPending
		}
		return githubChecksFail
	}
	if c.Status != "COMPLETED" {
		return githubChecksPending
	}
	switch c.Conclusion {
	case "SUCCESS":
		return githubChecksPass
	case "SKIPPED", "NEUTRAL", "STALE":
		return githubChecksSkipped
	}
	return githubChecksFail
}

// check is the check as the pin shows it.
func (c ghCheck) check() githubCheck {
	if c.Typename == "StatusContext" {
		return githubCheck{Name: c.Context, State: c.state(), URL: c.TargetURL}
	}
	return githubCheck{Name: c.Name, Workflow: c.WorkflowName, State: c.state(), URL: c.DetailsURL}
}

// checksSummary is a pull request's checks summed up as the worst of them:
// any failure fails, then anything unfinished is pending, then any pass
// passes. Skipped checks count for nothing, and "" is nothing that counts.
func checksSummary(checks []ghCheck) string {
	summary := ""
	for _, c := range checks {
		switch c.state() {
		case githubChecksFail:
			return githubChecksFail
		case githubChecksPending:
			summary = githubChecksPending
		case githubChecksPass:
			if summary == "" {
				summary = githubChecksPass
			}
		}
	}
	return summary
}

// ghRun is a workflow run as gh run's --json writes it, with its jobs when
// viewed.
type ghRun struct {
	DatabaseID   int     `json:"databaseId"`
	Number       int     `json:"number"`
	DisplayTitle string  `json:"displayTitle"`
	WorkflowName string  `json:"workflowName"`
	Status       string  `json:"status"`
	Conclusion   string  `json:"conclusion"`
	HeadBranch   string  `json:"headBranch"`
	Event        string  `json:"event"`
	URL          string  `json:"url"`
	UpdatedAt    string  `json:"updatedAt"`
	Jobs         []ghJob `json:"jobs"`
}

// ghJob is one of a run's jobs as gh run view's --json writes it.
type ghJob struct {
	DatabaseID int    `json:"databaseId"`
	Name       string `json:"name"`
	Status     string `json:"status"`
	Conclusion string `json:"conclusion"`
	URL        string `json:"url"`
}

// runState is a run's or a job's outcome, from gh's lowercase status and
// conclusion: pending until it completes, then passed, failed (a failure, a
// time-out, a start-up failure, an action required) or skipped (skipped,
// cancelled, neutral, stale — nothing that says the code is wrong).
func runState(status, conclusion string) string {
	if !strings.EqualFold(status, "completed") {
		return githubChecksPending
	}
	switch strings.ToLower(conclusion) {
	case "success":
		return githubChecksPass
	case "skipped", "cancelled", "neutral", "stale":
		return githubChecksSkipped
	}
	return githubChecksFail
}

// entry is the run as a list shows it.
func (r ghRun) entry() githubEntry {
	return githubEntry{
		Number: r.DatabaseID, Title: r.DisplayTitle, URL: r.URL, Labels: []githubLabel{}, UpdatedAt: r.UpdatedAt,
		Branch: r.HeadBranch, Checks: runState(r.Status, r.Conclusion), Workflow: r.WorkflowName,
		RunNumber: r.Number, Event: r.Event,
	}
}

// githubRunsMatching is the runs whose title, workflow or branch holds
// search, ignoring case; all of them for a blank search.
func githubRunsMatching(runs []ghRun, search string) []ghRun {
	needle := strings.ToLower(strings.TrimSpace(search))
	if needle == "" {
		return runs
	}
	var kept []ghRun
	for _, r := range runs {
		for _, text := range []string{r.DisplayTitle, r.WorkflowName, r.HeadBranch} {
			if strings.Contains(strings.ToLower(text), needle) {
				kept = append(kept, r)
				break
			}
		}
	}
	return kept
}

// registerGitHubTool adds the github tool to the server's ops table.
func (s *Server) registerGitHubTool(table *ops.Table) {
	table.Register(githubToolID, ops.Registration{
		Factory:    func(scope ops.PathScope) ops.Operations { return githubTool{scope: scope} },
		ClientOnly: true,
	})
}

// githubTool is the github tool in one tree.
type githubTool struct {
	scope ops.PathScope
}

// githubParams are every operation's parameters: a list's Kind and Search,
// an item's Kind and Number, and the Repo either reads.
type githubParams struct {
	Kind   string `json:"kind"`
	Search string `json:"search"`
	Number int    `json:"number"`
	Repo   string `json:"repo"`
}

// noun is the gh command for Kind: issue, pr or run.
func (p githubParams) noun() (string, error) {
	switch p.Kind {
	case "issues":
		return "issue", nil
	case "prs":
		return "pr", nil
	case "runs":
		return "run", nil
	}
	return "", msg.NewError("Invalid request: {detail}", "detail", fmt.Sprintf("unknown kind %q", p.Kind))
}

// Execute runs one of the github tool's operations.
func (g githubTool) Execute(ctx context.Context, operation string, params map[string]any) (any, error) {
	if g.scope.Root() == "" {
		return nil, msg.NewError("No project is open")
	}
	p, err := paramsAs[githubParams](params)
	if err != nil {
		return nil, err
	}
	if operation == "repos" {
		return g.repos(ctx), nil
	}
	if operation != "list" && operation != "item" && operation != "delete" && operation != "cancel" {
		return nil, fmt.Errorf("unknown github operation: %s", operation)
	}
	noun, err := p.noun()
	if err != nil {
		return nil, err
	}
	if operation == "delete" && noun != "run" {
		return nil, msg.NewError("Invalid request: {detail}", "detail", "only a workflow run can be deleted")
	}
	if operation == "cancel" && noun != "run" {
		return nil, msg.NewError("Invalid request: {detail}", "detail", "only a workflow run can be cancelled")
	}
	if operation != "list" && p.Number <= 0 {
		return nil, msg.NewError("Invalid request: {detail}", "detail", "number must be a positive whole number")
	}
	in, err := g.checkout(ctx, p.Repo)
	if err != nil {
		return nil, err
	}
	switch {
	case operation == "delete":
		return in.deleteRun(ctx, p.Number)
	case operation == "cancel":
		return in.cancelRun(ctx, p.Number)
	case operation == "list" && noun == "run":
		return in.runs(ctx, p.Search)
	case operation == "list":
		return in.list(ctx, noun, p.Search)
	case noun == "run":
		return in.run(ctx, p.Number)
	}
	return in.item(ctx, noun, p.Number)
}

// repos is the repositories in the tree a pin can be set to: those the git
// client lists for the user to pick from, named as it names them.
func (g githubTool) repos(ctx context.Context) githubRepos {
	root := g.scope.Root()
	answer := githubRepos{Repos: []string{}}
	for _, dir := range gitrepo.List(ctx, root) {
		answer.Repos = append(answer.Repos, gitrepo.RepoPath(root, dir))
	}
	sort.Strings(answer.Repos)
	return answer
}

// checkout is the folder a read runs gh in: the tree's own for "", or the
// repository rel names, which must be one the git client finds in the tree.
func (g githubTool) checkout(ctx context.Context, rel string) (githubCheckout, error) {
	if rel == "" {
		return githubCheckout{dir: g.scope.Root()}, nil
	}
	dir, err := gitrepo.ResolveRepo(ctx, g.scope.Root(), rel)
	var refused *gitrepo.RequestError
	switch {
	case errors.As(err, &refused):
		return githubCheckout{}, &ops.CodedError{Code: githubCodeNoSuchRepository,
			Msg: fmt.Sprintf("This tree has no repository at %q.", rel), Detail: map[string]any{"repo": rel}}
	case err != nil:
		return githubCheckout{}, err
	}
	return githubCheckout{dir: dir, rel: gitrepo.RepoPath(g.scope.Root(), dir)}, nil
}

// githubCheckout is one repository of the tree, where a read runs gh: dir on
// disk, rel as the tree names it.
type githubCheckout struct {
	dir, rel string
}

// list is the repository's open items of one kind, newest first,
// matching search when it holds anything.
func (g githubCheckout) list(ctx context.Context, noun, search string) (githubList, error) {
	repo, err := g.repo(ctx)
	if err != nil {
		return githubList{}, err
	}
	fields := githubIssueFields
	if noun == "pr" {
		fields = githubPRFields
	}
	args := []string{noun, "list", "-R", repo.Target, "--state", "open", "--limit", githubListLimit, "--json", fields}
	if search = strings.TrimSpace(search); search != "" {
		args = append(args, "--search="+cutText(search, githubSearchLimit))
	}
	out, err := g.gh(ctx, args...)
	if err != nil {
		return githubList{}, err
	}
	var raw []ghItem
	if err := json.Unmarshal(out, &raw); err != nil {
		return githubList{}, msg.NewError("GitHub CLI answered with something unexpected: {detail}", "detail", err.Error())
	}
	items := make([]githubEntry, 0, len(raw))
	for _, i := range raw {
		items = append(items, i.entry())
	}
	return githubList{Repo: repo, Items: items}, nil
}

// item is one issue or pull request of the repository.
func (g githubCheckout) item(ctx context.Context, noun string, number int) (githubItem, error) {
	repo, err := g.repo(ctx)
	if err != nil {
		return githubItem{}, err
	}
	fields := githubIssueFields + "," + githubItemFields
	if noun == "pr" {
		fields = githubIssueFields + "," + githubItemFields + strings.TrimPrefix(githubPRFields, githubIssueFields)
	}
	out, err := g.gh(ctx, noun, "view", strconv.Itoa(number), "-R", repo.Target, "--json", fields)
	if err != nil {
		return githubItem{}, err
	}
	var raw ghItem
	if err := json.Unmarshal(out, &raw); err != nil {
		return githubItem{}, msg.NewError("GitHub CLI answered with something unexpected: {detail}", "detail", err.Error())
	}
	answer := githubItem{Repo: repo, Item: raw.entry(), Body: cutText(raw.Body, githubBodyLimit), State: raw.State}
	answer.Truncated = len(answer.Body) < len(raw.Body)
	for _, c := range raw.StatusCheckRollup {
		answer.Checks = append(answer.Checks, c.check())
	}
	return answer, nil
}

// runs is the repository's most recent workflow runs, of every state, newest
// first, those matching search when it holds anything.
func (g githubCheckout) runs(ctx context.Context, search string) (githubList, error) {
	repo, err := g.repo(ctx)
	if err != nil {
		return githubList{}, err
	}
	out, err := g.gh(ctx, "run", "list", "-R", repo.Target, "--limit", githubListLimit, "--json", githubRunFields)
	if err != nil {
		return githubList{}, err
	}
	var raw []ghRun
	if err := json.Unmarshal(out, &raw); err != nil {
		return githubList{}, msg.NewError("GitHub CLI answered with something unexpected: {detail}", "detail", err.Error())
	}
	kept := githubRunsMatching(raw, cutText(search, githubSearchLimit))
	items := make([]githubEntry, 0, len(kept))
	for _, r := range kept {
		items = append(items, r.entry())
	}
	return githubList{Repo: repo, Items: items}, nil
}

// run is one workflow run of the repository, by its id, with its jobs.
func (g githubCheckout) run(ctx context.Context, id int) (githubItem, error) {
	repo, err := g.repo(ctx)
	if err != nil {
		return githubItem{}, err
	}
	out, err := g.gh(ctx, "run", "view", strconv.Itoa(id), "-R", repo.Target, "--json", githubRunFields+",jobs")
	if err != nil {
		return githubItem{}, err
	}
	var raw ghRun
	if err := json.Unmarshal(out, &raw); err != nil {
		return githubItem{}, msg.NewError("GitHub CLI answered with something unexpected: {detail}", "detail", err.Error())
	}
	answer := githubItem{Repo: repo, Item: raw.entry(), State: raw.Status}
	for _, j := range raw.Jobs {
		answer.Checks = append(answer.Checks, githubCheck{Name: j.Name, State: runState(j.Status, j.Conclusion), URL: j.URL, Job: j.DatabaseID})
	}
	return answer, nil
}

// githubDeleted is a deletion's answer: the run that went, by its id.
type githubDeleted struct {
	Deleted int `json:"deleted"`
}

// deleteRun deletes one workflow run of the repository, by its id. GitHub
// refuses a run still in progress, and gh's word for that is the failure.
func (g githubCheckout) deleteRun(ctx context.Context, id int) (githubDeleted, error) {
	repo, err := g.repo(ctx)
	if err != nil {
		return githubDeleted{}, err
	}
	if _, err := g.gh(ctx, "run", "delete", strconv.Itoa(id), "-R", repo.Target); err != nil {
		return githubDeleted{}, err
	}
	return githubDeleted{Deleted: id}, nil
}

// githubCancelled is a cancellation's answer: the run asked to stop, by its id.
type githubCancelled struct {
	Cancelled int `json:"cancelled"`
}

// cancelRun cancels one workflow run of the repository, by its id. GitHub
// accepts at once and stops the run's jobs afterwards, so the run may read as
// in progress for a while yet. GitHub refuses a run already finished, and
// gh's word for that is the failure.
func (g githubCheckout) cancelRun(ctx context.Context, id int) (githubCancelled, error) {
	repo, err := g.repo(ctx)
	if err != nil {
		return githubCancelled{}, err
	}
	if _, err := g.gh(ctx, "run", "cancel", strconv.Itoa(id), "-R", repo.Target); err != nil {
		return githubCancelled{}, err
	}
	return githubCancelled{Cancelled: id}, nil
}

// repo is the GitHub repository gh says the checkout is.
func (g githubCheckout) repo(ctx context.Context) (githubRepo, error) {
	out, err := g.gh(ctx, "repo", "view", "--json", "nameWithOwner,url")
	if err != nil {
		return githubRepo{}, err
	}
	var repo githubRepo
	if err := json.Unmarshal(out, &repo); err != nil || !nameWithOwnerPattern.MatchString(repo.NameWithOwner) {
		return githubRepo{}, msg.NewError("GitHub CLI answered with something unexpected: {detail}", "detail", strings.TrimSpace(string(out)))
	}
	repo.Target = repo.NameWithOwner
	repo.Path = g.rel
	if u, err := url.Parse(repo.URL); err == nil && u.Host != "" && !strings.EqualFold(u.Host, "github.com") {
		repo.Target = u.Host + "/" + repo.NameWithOwner
	}
	return repo, nil
}

// gh runs gh with args in the checkout and answers with what it wrote to stdout,
// or the failure, coded when it is one the pin explains.
func (g githubCheckout) gh(ctx context.Context, args ...string) ([]byte, error) {
	res, err := runGH(ctx, g.dir, args)
	switch {
	case err != nil && ctx.Err() != nil:
		return nil, ctx.Err()
	case errors.Is(err, exec.ErrNotFound) || errors.Is(err, fs.ErrNotExist):
		return nil, &ops.CodedError{Code: githubCodeMissing, Msg: "The GitHub CLI (gh) is not installed."}
	case err != nil:
		return nil, msg.NewError("Couldn't run the GitHub CLI: {detail}", "detail", err.Error())
	case res.exitCode == 0:
		return res.stdout, nil
	}
	said := strings.TrimSpace(res.stderr)
	lower := strings.ToLower(said)
	switch {
	case res.exitCode == 4 || strings.Contains(lower, "gh auth login"):
		return nil, &ops.CodedError{Code: githubCodeUnauthenticated, Msg: "The GitHub CLI is not logged in: " + said}
	case strings.Contains(lower, "none of the git remotes"), strings.Contains(lower, "not a git repository"),
		strings.Contains(lower, "no git remotes"):
		return nil, &ops.CodedError{Code: githubCodeNoRepository, Msg: "This folder has no GitHub repository: " + said}
	}
	if said == "" {
		said = fmt.Sprintf("exit status %d", res.exitCode)
	}
	return nil, msg.NewError("The GitHub CLI failed: {detail}", "detail", cutText(said, 500))
}

// cutText is s cut to at most limit bytes, at a character boundary.
func cutText(s string, limit int) string {
	if len(s) <= limit {
		return s
	}
	i := limit
	for i > 0 && !utf8.RuneStart(s[i]) {
		i--
	}
	return s[:i]
}
