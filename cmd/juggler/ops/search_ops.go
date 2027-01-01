//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package ops

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/bmatcuk/doublestar/v4"

	"juggler/internal/gitignore"
)

// maxMatchContentBytes caps the "content" returned for one matching line, so a
// hit in a minified bundle costs a line's worth of context, not the bundle.
const maxMatchContentBytes = 1000

// maxSearchFileBytes is the size above which grep skips a file unread.
const maxSearchFileBytes = 10 * 1024 * 1024

// binarySniffBytes is how much of a file's head is checked for a NUL byte.
const binarySniffBytes = 8 * 1024

// SearchOperations handles code search operations
type SearchOperations struct {
	scope PathScope
}

// NewSearchOperations creates a new search operations handler
func NewSearchOperations(scope PathScope) *SearchOperations {
	return &SearchOperations{
		scope: scope,
	}
}

// filepathRelEvalSymlinks computes filepath.Rel after resolving both arguments
// through EvalSymlinks. The plain filepath.Rel treats /var and /private/var
// (macOS) as distinct roots and returns a long ../ path that points outside
// the project; resolving symlinks first puts both sides in the same canonical
// space. Falls back to the literal filepath.Rel result on any EvalSymlinks
// error (e.g. a path that doesn't exist yet).
func filepathRelEvalSymlinks(base, target string) string {
	absBase, errB := filepath.EvalSymlinks(base)
	absTarget, errT := filepath.EvalSymlinks(target)
	if errB != nil || errT != nil {
		rel, _ := filepath.Rel(base, target)
		return rel
	}
	rel, err := filepath.Rel(absBase, absTarget)
	if err != nil {
		return target
	}
	return rel
}

// displayPaths turns the absolute paths one search visits into the
// slash-separated, root-relative paths its results show. A path lexically
// under the root, or under the root's symlink-resolved form (a search path
// ResolveRead canonicalised to /private/var while the root says /var), is made
// relative with no file system access; only a path under neither pays
// filepathRelEvalSymlinks. Symlink resolution costs several system calls per
// path component on Windows, which per file dominated a whole-tree grep.
type displayPaths struct {
	root     string
	realRoot string // root with symlinks resolved; "" until first needed
}

func newDisplayPaths(root string) *displayPaths {
	return &displayPaths{root: root}
}

// rel returns abs relative to the root, slash-separated.
func (d *displayPaths) rel(abs string) string {
	if rel, ok := relWithin(d.root, abs); ok {
		return rel
	}
	if d.realRoot == "" {
		d.realRoot = d.root
		if real, err := filepath.EvalSymlinks(d.root); err == nil {
			d.realRoot = real
		}
	}
	if rel, ok := relWithin(d.realRoot, abs); ok {
		return rel
	}
	return filepath.ToSlash(filepathRelEvalSymlinks(d.root, abs))
}

// relWithin is filepath.Rel, slash-separated, reporting whether target lies
// at or under base.
func relWithin(base, target string) (string, bool) {
	rel, err := filepath.Rel(base, target)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", false
	}
	return filepath.ToSlash(rel), true
}

// Execute executes a search operation
func (ops *SearchOperations) Execute(ctx context.Context, operation string, params map[string]any) (any, error) {
	switch operation {
	case "grep":
		return ops.grep(ctx, params)
	case "findSymbol":
		return ops.findSymbol(ctx, params)
	default:
		return nil, fmt.Errorf("unknown operation: %s", operation)
	}
}

// grepParams are grep's params. Pattern and Include are pointers because an
// empty one is still the caller's choice: an empty pattern is refused by the
// pattern check, and an empty include still wins over filePattern.
type grepParams struct {
	Pattern           *string  `param:"pattern"`
	IgnoreCase        *bool    `param:"ignoreCase"`
	UserInitiated     bool     `param:"userInitiated"`
	OutOfRootApproved bool     `param:"outOfRootApproved"`
	Path              string   `param:"path"`
	MaxCount          *float64 `param:"maxCount"`
	MaxResults        *float64 `param:"maxResults"`
	Include           *string  `param:"include"`
	FilePattern       string   `param:"filePattern"`
	NoIgnore          bool     `param:"noIgnore"`
	ContextBefore     *float64 `param:"contextBefore"`
	ContextAfter      *float64 `param:"contextAfter"`
}

// maxContextLines bounds the lines grep returns before or after one match.
const maxContextLines = 50

// lineContext is how many lines grep returns before and after each match
// (grep -B / -A).
type lineContext struct{ before, after int }

func contextCount(n *float64) int {
	if n == nil || *n <= 0 {
		return 0
	}
	return min(int(*n), maxContextLines)
}

// fileFilter is grep's include glob. A leading "!" excludes what the rest
// matches, as ripgrep's -g '!…' does. A pattern holding a "/" or "**" is
// matched against the path relative to the search root, any other against
// the file's name, so "*.go" means every Go file at any depth.
type fileFilter struct {
	pattern string
	exclude bool
}

// newFileFilter parses include. A pattern doublestar cannot parse is an
// error: matching with it would silently admit no file at all.
func newFileFilter(include string) (fileFilter, error) {
	f := fileFilter{pattern: include}
	if rest, ok := strings.CutPrefix(include, "!"); ok {
		f = fileFilter{pattern: rest, exclude: true}
		if rest == "" {
			return fileFilter{}, fmt.Errorf("invalid glob %q in include: nothing follows the '!'", include)
		}
	}
	if !doublestar.ValidatePattern(f.pattern) {
		return fileFilter{}, fmt.Errorf("invalid glob %q in include", include)
	}
	return f, nil
}

// admits reports whether a file passes the filter. relPath is slash-separated
// and relative to the search root; a search rooted at the file itself has
// relPath ".", and is matched by its name.
func (f fileFilter) admits(relPath, name string) bool {
	if f.pattern == "" {
		return true
	}
	target := name
	if relPath != "." && (strings.Contains(f.pattern, "/") || strings.Contains(f.pattern, "**")) {
		target = relPath
	}
	matched, _ := doublestar.Match(f.pattern, target)
	return matched != f.exclude
}

// grep performs a grep search using native Go (no external dependencies)
func (ops *SearchOperations) grep(ctx context.Context, params map[string]any) (any, error) {
	p, err := decodeParams[grepParams](params)
	if err != nil {
		return nil, err
	}
	if p.Pattern == nil {
		return nil, fmt.Errorf("missing or invalid 'pattern' parameter")
	}
	pattern := *p.Pattern

	// SECURITY: Validate pattern (prevent ReDoS)
	if err := ValidateSearchPattern(pattern); err != nil {
		return nil, fmt.Errorf("invalid search pattern: %w", err)
	}

	// ignoreCase defaults to true, like grep -i.
	ignoreCase := true
	if p.IgnoreCase != nil {
		ignoreCase = *p.IgnoreCase
	}

	var re *regexp.Regexp
	if ignoreCase {
		re, err = regexp.Compile("(?i)" + pattern) // (?i) = case insensitive
	} else {
		re, err = regexp.Compile(pattern)
	}
	if err != nil {
		return nil, fmt.Errorf("invalid regex pattern: %w", err)
	}

	// Get search path (default to working directory)
	// Supports glob patterns like "src/**/*.go"
	searchPath := ""
	pathIsGlob := false
	if path := p.Path; path != "" {
		if containsGlobChars(path) {
			// A glob path is expanded via doublestar over DirFS(Root()) below, so
			// it is inherently confined to the project and needs no containment
			// check (it cannot reference an out-of-root location).
			searchPath = path
			pathIsGlob = true
		} else {
			// Validate path is within the working directory or an allowed root.
			// ResolveRead honours a user-initiated pin and the JS out-of-root
			// approval, so an approved out-of-project search resolves instead of
			// being rejected.
			absPath, err := ops.scope.ResolveRead(path, p.UserInitiated, p.OutOfRootApproved)
			if err != nil {
				return nil, fmt.Errorf("invalid path: %w", err)
			}
			searchPath = absPath
		}
	} else {
		searchPath = ops.scope.Root()
	}

	// Get max results limit (support both old and new param names)
	maxResults := 100
	if p.MaxCount != nil && *p.MaxCount > 0 {
		maxResults = int(*p.MaxCount)
	} else if p.MaxResults != nil && *p.MaxResults > 0 {
		maxResults = int(*p.MaxResults)
	}
	if maxResults > 1000 {
		maxResults = 1000 // Hard cap
	}

	// Get file pattern filter (support both old and new param names)
	filePattern := p.FilePattern
	if p.Include != nil {
		filePattern = *p.Include
	}
	include, err := newFileFilter(filePattern)
	if err != nil {
		return nil, err
	}
	lc := lineContext{before: contextCount(p.ContextBefore), after: contextCount(p.ContextAfter)}

	// An explicit list of files to search, in place of a walk. Read beside the
	// declared params because decodeParams takes no lists; absent (nil) and
	// empty are different requests — an empty list searches nothing.
	listed, err := listedPaths(params["paths"])
	if err != nil {
		return nil, err
	}

	// Get noIgnore parameter (when true, don't respect .gitignore)
	noIgnore := p.NoIgnore

	// Build a gitignore matcher unless opted out. A nil matcher means filtering
	// is off; every walking helper threads the single pointer. A glob path is
	// expanded relative to the project root, so its matcher is rooted there;
	// a plain path is walked directly, so its matcher is rooted at that path
	// (we never read ignore files above the resolved search root).
	var ign *gitignore.Matcher
	if !noIgnore {
		if pathIsGlob {
			ign = gitignore.NewMatcher(ops.scope.Root())
		} else {
			ign = gitignore.NewMatcher(searchPath)
		}
	}

	// Perform search
	var matches []map[string]any
	var truncated bool

	switch {
	case listed != nil:
		matches, truncated = ops.searchListedFiles(ctx, listed, re, maxResults, include, lc)
	case pathIsGlob:
		// Use glob to find matching files, then search in each
		matches, truncated = ops.searchGlobFiles(ctx, searchPath, re, maxResults, include, lc, ign)
	default:
		matches, truncated = ops.searchFiles(ctx, searchPath, re, maxResults, include, lc, ign)
	}
	fileCount := countUniqueFiles(matches)

	result := map[string]any{
		"pattern":    pattern,
		"matches":    matches,
		"fileCount":  fileCount,
		"matchCount": len(matches),
	}

	if truncated {
		result["truncated"] = true
	}

	return result, nil
}

// containsGlobChars checks if a path contains glob special characters
func containsGlobChars(path string) bool {
	return strings.ContainsAny(path, "*?[")
}

// listedPaths reads grep's "paths": the files to search instead of walking
// the tree, each relative to the root (or absolute). nil when absent; an
// empty slice for an empty list, which searches nothing.
func listedPaths(raw any) ([]string, error) {
	if raw == nil {
		return nil, nil
	}
	list, ok := raw.([]any)
	if !ok {
		return nil, fmt.Errorf("paths must be a list of strings, got %T", raw)
	}
	out := make([]string, 0, len(list))
	for _, v := range list {
		s, ok := v.(string)
		if !ok {
			return nil, fmt.Errorf("paths must be a list of strings, got a %T in it", v)
		}
		if s != "" {
			out = append(out, s)
		}
	}
	return out, nil
}

// searchListedFiles searches the files named, in their order, that include
// admits. A file named outright is searched whether or not .gitignore would
// hide it, as naming a path to grep does; one outside the scope, missing, a
// folder, too large or binary is passed over.
func (ops *SearchOperations) searchListedFiles(ctx context.Context, listed []string, pattern *regexp.Regexp, maxResults int, include fileFilter, lc lineContext) ([]map[string]any, bool) {
	matches := make([]map[string]any, 0)
	paths := newDisplayPaths(ops.scope.Root())
	for _, name := range listed {
		if ctx.Err() != nil {
			return matches, false
		}
		resolved, err := ops.scope.Resolve(name)
		if err != nil {
			continue
		}
		absPath := resolved.AbsPath
		info, err := os.Stat(absPath)
		if err != nil || info.IsDir() || info.Size() > maxSearchFileBytes {
			continue
		}
		rel := paths.rel(absPath)
		if !include.admits(rel, info.Name()) {
			continue
		}
		matches = append(matches, searchInFile(absPath, rel, pattern, maxResults-len(matches), lc)...)
		if len(matches) >= maxResults {
			return matches, true
		}
	}
	return matches, false
}

// searchGlobFiles searches files matching a glob pattern that include
// admits. A nil matcher disables .gitignore filtering.
func (ops *SearchOperations) searchGlobFiles(ctx context.Context, globPattern string, pattern *regexp.Regexp, maxResults int, include fileFilter, lc lineContext, ign *gitignore.Matcher) ([]map[string]any, bool) {
	matches := make([]map[string]any, 0, maxResults)
	truncated := false

	// Use doublestar to expand glob pattern
	files, err := doublestar.Glob(os.DirFS(ops.scope.Root()), globPattern)
	if err != nil {
		return matches, false
	}

	for _, relFile := range files {
		// Stop early if the client cancelled the request (Escape).
		if ctx.Err() != nil {
			return matches, truncated
		}
		absPath := filepath.Join(ops.scope.Root(), relFile)

		// Skip directories
		info, err := os.Stat(absPath)
		if err != nil || info.IsDir() {
			continue
		}

		// Skip gitignored files (the matcher's excluded-parent check covers
		// files inside ignored directories).
		if ign.Ignored(filepath.ToSlash(relFile), false) {
			continue
		}

		if !include.admits(filepath.ToSlash(relFile), info.Name()) {
			continue
		}

		// Skip very large files (searchInFile skips binary ones)
		if info.Size() > maxSearchFileBytes {
			continue
		}

		// Search within file
		fileMatches := searchInFile(absPath, filepath.ToSlash(relFile), pattern, maxResults-len(matches), lc)
		matches = append(matches, fileMatches...)

		if len(matches) >= maxResults {
			truncated = true
			break
		}
	}

	return matches, truncated
}

// searchFiles performs native Go file search with early termination, in the
// files include admits. A nil matcher disables .gitignore filtering (and
// hidden-entry skipping).
func (ops *SearchOperations) searchFiles(ctx context.Context, searchPath string, pattern *regexp.Regexp, maxResults int, include fileFilter, lc lineContext, ign *gitignore.Matcher) ([]map[string]any, bool) {
	matches := make([]map[string]any, 0, maxResults)
	truncated := false
	filter := ign != nil
	paths := newDisplayPaths(ops.scope.Root())

	// Walk directory tree
	err := filepath.WalkDir(searchPath, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil // Skip errors, continue walking
		}

		// Stop walking if the client cancelled the request (Escape). Returning
		// the ctx error halts WalkDir; the caller ignores it and returns the
		// matches gathered so far (the aborted response is discarded anyway).
		if ctx.Err() != nil {
			return ctx.Err()
		}

		// Relative path for gitignore matching, relative to the matcher root
		// (the resolved search root), slash-separated.
		relPath, _ := filepath.Rel(searchPath, path)
		relPath = filepath.ToSlash(relPath)

		// Skip directories
		if d.IsDir() {
			name := d.Name()
			// Always skip .git and node_modules (cheap first check; the matcher
			// is never consulted for them).
			if name == ".git" || name == "node_modules" || name == ".juggler" {
				return fs.SkipDir
			}
			// Skip hidden directories unless filtering is off.
			if filter && strings.HasPrefix(name, ".") {
				return fs.SkipDir
			}
			// Prune gitignored directories.
			if ign.Ignored(relPath, true) {
				return fs.SkipDir
			}
			return nil
		}

		// Skip hidden files unless filtering is off.
		if filter && strings.HasPrefix(d.Name(), ".") {
			return nil
		}

		// Skip gitignored files.
		if ign.Ignored(relPath, false) {
			return nil
		}

		if !include.admits(relPath, d.Name()) {
			return nil
		}

		// Skip very large files (searchInFile skips binary ones)
		info, err := d.Info()
		if err != nil || info.Size() > maxSearchFileBytes {
			return nil
		}

		// Search within file
		fileMatches := searchInFile(path, paths.rel(path), pattern, maxResults-len(matches), lc)
		matches = append(matches, fileMatches...)

		// Early termination when we hit max results
		if len(matches) >= maxResults {
			truncated = true
			return fs.SkipAll // Stop walking
		}

		return nil
	})

	// Ignore SkipAll errors - they're intentional for limiting results
	_ = err

	return matches, truncated
}

// searchInFile searches for pattern within a single file, reporting matches
// under relPath: the file's slash-separated path relative to the scope root,
// never the search path. With lc set, each match carries "before" and
// "after": the lines around it, as {line, content}, clipped at the file's
// ends. Lines after a match are read even once maxMatches is reached, so the
// last match is not short of them; a line that matches is context to its
// neighbours too, as in grep.
func searchInFile(filePath, relPath string, pattern *regexp.Regexp, maxMatches int, lc lineContext) []map[string]any {
	matches := make([]map[string]any, 0)

	file, err := os.Open(filePath)
	if err != nil {
		return matches
	}
	defer file.Close()

	// Binary files are skipped, detected as git and ripgrep do: a NUL byte in
	// the first 8KB. Their "lines" are whatever lies between stray newline
	// bytes, so a hit returns a blob of bytecode around a string the source
	// file already matched.
	reader := bufio.NewReaderSize(file, binarySniffBytes)
	if head, _ := reader.Peek(binarySniffBytes); bytes.IndexByte(head, 0) >= 0 {
		return matches
	}

	// Callers skip files over maxSearchFileBytes, so a buffer that size holds
	// any line; the default 64KB token limit would end the scan at the first
	// longer line and drop every match after it.
	scanner := bufio.NewScanner(reader)
	scanner.Buffer(make([]byte, 0, 64*1024), maxSearchFileBytes+1)
	lineNum := 1
	var prev []map[string]any    // the last lc.before lines, oldest first
	var pending []map[string]any // matches still short of their lines after

	for scanner.Scan() {
		full := len(matches) >= maxMatches
		if full && len(pending) == 0 {
			break
		}
		line := scanner.Text()
		var here map[string]any
		if lc.before > 0 || len(pending) > 0 {
			here = map[string]any{"line": strconv.Itoa(lineNum), "content": truncateMatchContent(line)}
		}

		kept := pending[:0]
		for _, m := range pending {
			after := append(m["after"].([]map[string]any), here)
			m["after"] = after
			if len(after) < lc.after {
				kept = append(kept, m)
			}
		}
		pending = kept

		if !full && pattern.MatchString(line) {
			m := map[string]any{
				"file":    relPath,
				"line":    strconv.Itoa(lineNum),
				"content": truncateMatchContent(line),
			}
			if len(prev) > 0 {
				m["before"] = slices.Clone(prev)
			}
			if lc.after > 0 {
				m["after"] = []map[string]any{}
				pending = append(pending, m)
			}
			matches = append(matches, m)
		}

		if lc.before > 0 {
			prev = append(prev, here)
			if len(prev) > lc.before {
				prev = prev[1:]
			}
		}
		lineNum++
	}

	return matches
}

// truncateMatchContent cuts line to maxMatchContentBytes on a rune boundary,
// appending a marker that says how much was dropped.
func truncateMatchContent(line string) string {
	if len(line) <= maxMatchContentBytes {
		return line
	}
	cut := maxMatchContentBytes
	for cut > 0 && !utf8.RuneStart(line[cut]) {
		cut--
	}
	return line[:cut] + fmt.Sprintf(" … [%d more bytes]", len(line)-cut)
}

// countUniqueFiles counts unique files in search results
func countUniqueFiles(matches []map[string]any) int {
	fileSet := make(map[string]bool)
	for _, match := range matches {
		if file, ok := match["file"].(string); ok {
			fileSet[file] = true
		}
	}
	return len(fileSet)
}

// findSymbol finds a symbol (function, class, etc.) using native Go search
// findSymbolParams are findSymbol's params.
type findSymbolParams struct {
	Symbol   *string `param:"symbol"`
	NoIgnore bool    `param:"noIgnore"`
}

func (ops *SearchOperations) findSymbol(ctx context.Context, params map[string]any) (any, error) {
	p, err := decodeParams[findSymbolParams](params)
	if err != nil {
		return nil, err
	}
	if p.Symbol == nil {
		return nil, fmt.Errorf("missing or invalid 'symbol' parameter")
	}
	symbol := *p.Symbol

	// Validate symbol name
	if err := validateSymbolName(symbol); err != nil {
		return nil, fmt.Errorf("invalid symbol name: %w", err)
	}

	// Escape regex special characters in symbol name for literal matching
	escapedSymbol := regexp.QuoteMeta(symbol)

	// Search for symbol definition patterns
	patterns := []string{
		fmt.Sprintf(`func\s+%s`, escapedSymbol),      // Go
		fmt.Sprintf(`def\s+%s`, escapedSymbol),       // Python
		fmt.Sprintf(`function\s+%s`, escapedSymbol),  // JavaScript
		fmt.Sprintf(`class\s+%s`, escapedSymbol),     // Multiple languages
		fmt.Sprintf(`interface\s+%s`, escapedSymbol), // Go, TypeScript
	}

	var allResults []map[string]any
	maxResults := 100

	// Respect .gitignore unless the caller opts out (matches grep's param).
	var ign *gitignore.Matcher
	if !p.NoIgnore {
		ign = gitignore.NewMatcher(ops.scope.Root())
	}

	for _, patternStr := range patterns {
		pattern, err := regexp.Compile(patternStr)
		if err != nil {
			continue
		}

		matches, _ := ops.searchFiles(ctx, ops.scope.Root(), pattern, maxResults-len(allResults), fileFilter{}, lineContext{}, ign)
		allResults = append(allResults, matches...)

		if len(allResults) >= maxResults {
			break
		}
	}

	return map[string]any{
		"symbol":  symbol,
		"results": allResults,
		"count":   len(allResults),
	}, nil
}

// validateSymbolName validates a symbol name for security
func validateSymbolName(symbol string) error {
	// Check for empty symbol
	if strings.TrimSpace(symbol) == "" {
		return fmt.Errorf("symbol name cannot be empty")
	}

	// Check symbol length
	const maxSymbolLength = 200
	if utf8.RuneCountInString(symbol) > maxSymbolLength {
		return fmt.Errorf("symbol name exceeds maximum length of %d characters", maxSymbolLength)
	}

	// Symbol should only contain alphanumeric characters, underscores, and basic punctuation
	// This prevents injection of regex special characters
	validSymbolPattern := regexp.MustCompile(`^[a-zA-Z0-9_\-\.]+$`)
	if !validSymbolPattern.MatchString(symbol) {
		return fmt.Errorf("symbol name contains invalid characters (only alphanumeric, underscore, hyphen, and dot allowed)")
	}

	return nil
}
