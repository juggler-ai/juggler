//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package worker

import (
	"go/ast"
	"go/parser"
	"go/token"
	"go/types"
	"path/filepath"
	"strings"
	"testing"
)

// TestNoYcrdtHoldNamesAnotherDocument pins the rule that a hold of one
// document's ycrdtMu never takes another's (ConversationDocument.ycrdtMu):
// nothing orders the documents' locks, so two paths taking a pair in opposite
// orders deadlock both conversations, on an interleaving no test may meet.
// Inside a hold — the statements after cd.ycrdtMu.Lock(), or a withYDoc
// closure — it finds any other document's lock taken directly, and any call of
// a ConversationDocument method that takes the lock, on another document.
//
// A source walk, so it sees only what a hold names itself: a helper that takes
// another document's lock is caught at run time instead, in test builds, by
// checkYcrdtLockOrder.
func TestNoYcrdtHoldNamesAnotherDocument(t *testing.T) {
	fset := token.NewFileSet()
	paths, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	var files []*ast.File
	for _, p := range paths {
		if strings.HasSuffix(p, "_test.go") {
			continue
		}
		f, err := parser.ParseFile(fset, p, nil, 0)
		if err != nil {
			t.Fatalf("parsing %s: %v", p, err)
		}
		files = append(files, f)
	}
	locking := documentMethodsThatLock(files)
	// The walk recognises a locking method by its body; finding few means it
	// no longer does, and the calls below go unchecked.
	if len(locking) < 50 {
		t.Fatalf("found only %d ConversationDocument methods that take ycrdtMu; the walk is not recognising them", len(locking))
	}

	holds := 0
	for _, f := range files {
		n, found := holdsNamingAnotherDocument(fset, f, locking)
		holds += n
		for _, finding := range found {
			t.Error(finding)
		}
	}
	if holds < 100 {
		t.Fatalf("found only %d holds; the walk is not recognising them, and has checked none", holds)
	}
}

// The walk itself, on a fixture that breaks the rule in each way it looks for,
// beside holds that keep to it.
func TestHoldsNamingAnotherDocumentFindsEachKind(t *testing.T) {
	const src = `package worker

import ycrdt "github.com/skyterra/y-crdt"

func (cd *ConversationDocument) takesOthersLock(other *ConversationDocument) {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	other.ycrdtMu.Lock()
}

func (cd *ConversationDocument) holdsOthersInClosure(other *ConversationDocument) {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	other.withYDoc(func() {})
}

func (w *ConversationWorker) callsOthersLockingMethod(tmp *ConversationDocument) {
	w.doc.withYDoc(func() {
		tmp.SetMetadata("k", 1)
	})
}

func (w *ConversationWorker) keepsToItsOwn() {
	w.doc.withYDoc(func() {
		_ = w.doc.getItems()
	})
	w.doc.SetMetadata("k", 1)
}

func (cd *ConversationDocument) usesItsOwnPartsAndThePackage(update []byte) {
	cd.ycrdtMu.Lock()
	defer cd.ycrdtMu.Unlock()
	cd.doc.SetMetadata("k", 1)
	ycrdt.SetMetadata(cd.doc, update)
}

func (w *ConversationWorker) startsWorkThatRunsLater(tmp *ConversationDocument) {
	w.doc.withYDoc(func() {
		go tmp.SetMetadata("k", 1)
	})
}
`
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, "fixture.go", src, 0)
	if err != nil {
		t.Fatal(err)
	}
	found := holdsNamingAnotherDocumentList(fset, f, map[string]bool{"SetMetadata": true})
	want := []string{"takesOthersLock", "holdsOthersInClosure", "callsOthersLockingMethod"}
	if len(found) != len(want) {
		t.Fatalf("found %d (%v), want one in each of %v", len(found), found, want)
	}
	for i, name := range want {
		if !strings.Contains(found[i], name) {
			t.Errorf("finding %d = %q, want one in %s", i, found[i], name)
		}
	}
}

// documentMethodsThatLock names the ConversationDocument methods whose body
// takes the receiver's ycrdtMu, directly or through withYDoc.
func documentMethodsThatLock(files []*ast.File) map[string]bool {
	locking := map[string]bool{}
	for _, f := range files {
		for _, d := range f.Decls {
			fn, ok := d.(*ast.FuncDecl)
			if !ok || fn.Body == nil || fn.Recv == nil || len(fn.Recv.List) != 1 || len(fn.Recv.List[0].Names) != 1 {
				continue
			}
			if types.ExprString(fn.Recv.List[0].Type) != "*ConversationDocument" {
				continue
			}
			recv := fn.Recv.List[0].Names[0].Name
			ast.Inspect(fn.Body, func(n ast.Node) bool {
				if call, ok := n.(*ast.CallExpr); ok {
					if holder, ok := holdTakenBy(call); ok && holder == recv {
						locking[fn.Name.Name] = true
					}
				}
				return true
			})
		}
	}
	return locking
}

// holdTakenBy returns the document whose lock call takes, as source text
// ("cd", "w.doc"), when it is a ycrdtMu.Lock() or a withYDoc call.
func holdTakenBy(call *ast.CallExpr) (string, bool) {
	if lock, ok := ycrdtMuOf(call, "Lock"); ok {
		return strings.TrimSuffix(lock, ".ycrdtMu"), true
	}
	if sel, ok := call.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "withYDoc" {
		return types.ExprString(sel.X), true
	}
	return "", false
}

// holdsNamingAnotherDocument returns how many holds f takes, and a finding for
// each call inside one that takes, or calls a locking method of, a document
// other than the held one.
func holdsNamingAnotherDocument(fset *token.FileSet, f *ast.File, locking map[string]bool) (int, []string) {
	// A method name is matched without types, so a call qualified by one of
	// f's imports (ycrdt.ApplyUpdate) is a package function, not a document's.
	imports := map[string]bool{}
	for _, imp := range f.Imports {
		name := strings.Trim(imp.Path.Value, `"`)
		name = name[strings.LastIndex(name, "/")+1:]
		if imp.Name != nil {
			name = imp.Name.Name
		}
		imports[name] = true
	}
	holds := 0
	var found []string
	for _, d := range f.Decls {
		fn, ok := d.(*ast.FuncDecl)
		if !ok || fn.Body == nil {
			continue
		}
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			var held string
			var within []ast.Stmt
			switch n := n.(type) {
			case *ast.BlockStmt:
				for i, s := range n.List {
					es, ok := s.(*ast.ExprStmt)
					if !ok {
						continue
					}
					call, ok := es.X.(*ast.CallExpr)
					if !ok {
						continue
					}
					if lock, ok := ycrdtMuOf(call, "Lock"); ok {
						holds++
						found = append(found, otherDocumentCalls(fset, fn, strings.TrimSuffix(lock, ".ycrdtMu"), n.List[i+1:], locking, imports)...)
					}
				}
				return true
			case *ast.CallExpr:
				sel, ok := n.Fun.(*ast.SelectorExpr)
				if !ok || sel.Sel.Name != "withYDoc" || len(n.Args) != 1 {
					return true
				}
				body, ok := n.Args[0].(*ast.FuncLit)
				if !ok {
					return true
				}
				holds++
				held, within = types.ExprString(sel.X), body.Body.List
				found = append(found, otherDocumentCalls(fset, fn, held, within, locking, imports)...)
			}
			return true
		})
	}
	return holds, found
}

// holdsNamingAnotherDocumentList is holdsNamingAnotherDocument's findings alone.
func holdsNamingAnotherDocumentList(fset *token.FileSet, f *ast.File, locking map[string]bool) []string {
	_, found := holdsNamingAnotherDocument(fset, f, locking)
	return found
}

// otherDocumentCalls returns a finding for each call in stmts, a hold of held's
// lock inside fn, that takes another document's lock or calls a locking method
// on another document. A goroutine a hold starts runs outside it, so what a go
// statement calls is not looked at. A field of the held document (cd.doc, its
// y-crdt Doc) is part of it, and a call qualified by an import is a package
// function, so neither is another document.
func otherDocumentCalls(fset *token.FileSet, fn *ast.FuncDecl, held string, stmts []ast.Stmt, locking, imports map[string]bool) []string {
	var found []string
	for _, s := range stmts {
		ast.Inspect(s, func(n ast.Node) bool {
			if _, ok := n.(*ast.GoStmt); ok {
				return false
			}
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			other := ""
			if holder, ok := holdTakenBy(call); ok && holder != held {
				other = holder
			} else if locking[sel.Sel.Name] {
				recv := types.ExprString(sel.X)
				if recv != held && !strings.HasPrefix(recv, held+".") && !imports[recv] {
					other = recv
				}
			}
			if other != "" {
				found = append(found, fset.Position(call.Pos()).String()+": "+fn.Name.Name+" holds "+held+
					"'s ycrdtMu and takes "+other+"'s ("+sel.Sel.Name+"); a hold takes no other document's lock")
			}
			return true
		})
	}
	return found
}
