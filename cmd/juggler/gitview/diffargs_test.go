//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package gitview

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// diffVerbs are the git commands that produce a diff, and with it a chance to
// run a repository's external diff or textconv command.
var diffVerbs = map[string]bool{"diff": true, "diff-index": true, "diff-tree": true, "diff-files": true}

// enablingFlags are the options that undo DiffArgs' --no-ext-diff and
// --no-textconv when they come after it, as anything passed in its opts does.
var enablingFlags = map[string]bool{"--ext-diff": true, "--textconv": true}

// Every diff the packages that run git run is built by gitcmd.DiffArgs (the
// server runs none of its own: it asks gitview and gitops), which
// is what keeps a repository's configured external diff and textconv commands
// from running. A diff verb anywhere else in their code is a diff built by
// hand, which holds only for as long as its author remembered the flags; an
// --ext-diff or --textconv anywhere is the flags turned back on.
func TestDiffCommandsAreBuiltByDiffArgs(t *testing.T) {
	t.Parallel()
	for _, pkg := range []string{".", "../gitcmd", "../gitops", "../gitattr", "../workspace", "../shellattr", "../gitrepo"} {
		files, err := filepath.Glob(filepath.Join(pkg, "*.go"))
		if err != nil {
			t.Fatal(err)
		}
		for _, file := range files {
			if strings.HasSuffix(file, "_test.go") {
				continue
			}
			checkDiffVerbs(t, file)
		}
	}
}

// checkDiffVerbs reports every diff verb in file that is not the verb handed to
// gitcmd.DiffArgs, and every flag that would turn its refusals back on.
func checkDiffVerbs(t *testing.T, file string) {
	t.Helper()
	src, err := os.ReadFile(file) //nolint:gosec // a source file of this repository
	if err != nil {
		t.Fatal(err)
	}
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, file, src, 0)
	if err != nil {
		t.Fatal(err)
	}
	allowed := map[ast.Expr]bool{}
	ast.Inspect(f, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok || len(call.Args) == 0 {
			return true
		}
		if sel, ok := call.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "DiffArgs" {
			if pkg, ok := sel.X.(*ast.Ident); ok && pkg.Name == "gitcmd" {
				allowed[call.Args[0]] = true
			}
		}
		return true
	})
	ast.Inspect(f, func(n ast.Node) bool {
		lit, ok := n.(*ast.BasicLit)
		if !ok || lit.Kind != token.STRING || allowed[lit] {
			return true
		}
		value, err := strconv.Unquote(lit.Value)
		switch {
		case err != nil:
		case diffVerbs[value]:
			t.Errorf("%s: git %s built without gitcmd.DiffArgs", fset.Position(lit.Pos()), value)
		case enablingFlags[value]:
			t.Errorf("%s: %s turns back on what gitcmd.DiffArgs turns off", fset.Position(lit.Pos()), value)
		}
		return true
	})
}
