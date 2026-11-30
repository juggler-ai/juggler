//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"sort"
	"strings"
	"testing"
)

// pageServingHandlers serve pages and static assets, which handlers/doc.go
// keeps in package server whatever they read.
var pageServingHandlers = map[string]string{
	"serveTestPool": "the browser-test pool's host page",
}

// TestServerHandlersReadServerState is the structural guard on the placement
// rule in handlers/doc.go: a route handler is a method on *Server only when it
// reads the server's own running state. A handler whose every use of the
// receiver is a serverStores field, or a member the server already hands to a
// handlers constructor, could be built in handlers with those injected, so it
// belongs there.
//
// Both sets are derived from the code rather than listed here: the stores are
// the fields of serverStores, and the injected members are every s.X passed as
// an argument to a handlers.New* call. A handler that calls another handler
// method is judged on the union of what both read.
func TestServerHandlersReadServerState(t *testing.T) {
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("read server dir: %v", err)
	}
	fset := token.NewFileSet()

	stores := map[string]bool{}
	injected := map[string]bool{}
	// uses holds, per handler, the receiver members it selects; calls the
	// handler-shaped methods it reaches through the receiver.
	uses := map[string]map[string]bool{}
	files := 0

	var decls []*ast.FuncDecl
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		parsed, err := parser.ParseFile(fset, name, nil, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", name, err)
		}
		files++
		ast.Inspect(parsed, func(n ast.Node) bool {
			switch n := n.(type) {
			case *ast.TypeSpec:
				if st, ok := n.Type.(*ast.StructType); ok && n.Name.Name == "serverStores" {
					for _, f := range st.Fields.List {
						for _, id := range f.Names {
							stores[id.Name] = true
						}
					}
				}
			case *ast.CallExpr:
				sel, ok := n.Fun.(*ast.SelectorExpr)
				if !ok {
					return true
				}
				if pkg, ok := sel.X.(*ast.Ident); !ok || pkg.Name != "handlers" || !strings.HasPrefix(sel.Sel.Name, "New") {
					return true
				}
				for _, arg := range n.Args {
					if c, ok := arg.(*ast.CallExpr); ok {
						arg = c.Fun
					}
					if s, ok := arg.(*ast.SelectorExpr); ok {
						if _, ok := s.X.(*ast.Ident); ok {
							injected[s.Sel.Name] = true
						}
					}
				}
			case *ast.FuncDecl:
				if isServerHandler(n) {
					decls = append(decls, n)
				}
			}
			return true
		})
	}

	handlerNames := map[string]bool{}
	for _, fn := range decls {
		handlerNames[fn.Name.Name] = true
	}
	for _, fn := range decls {
		recv := fn.Recv.List[0].Names[0].Name
		set := map[string]bool{}
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			if sel, ok := n.(*ast.SelectorExpr); ok {
				if id, ok := sel.X.(*ast.Ident); ok && id.Name == recv {
					set[sel.Sel.Name] = true
				}
			}
			return true
		})
		uses[fn.Name.Name] = set
	}

	// readsState reports whether the handler, or a handler it calls, selects a
	// receiver member that is neither a store nor already injected.
	var readsState func(name string, seen map[string]bool) bool
	readsState = func(name string, seen map[string]bool) bool {
		if seen[name] {
			return false
		}
		seen[name] = true
		for member := range uses[name] {
			if handlerNames[member] {
				if readsState(member, seen) {
					return true
				}
				continue
			}
			if !stores[member] && !injected[member] {
				return true
			}
		}
		return false
	}

	var violations []string
	for _, fn := range decls {
		name := fn.Name.Name
		if _, ok := pageServingHandlers[name]; ok || readsState(name, map[string]bool{}) {
			continue
		}
		violations = append(violations, fset.Position(fn.Pos()).String()+" "+name+
			" reads no server state — build it in package handlers (see handlers/doc.go)")
	}
	sort.Strings(violations)
	for _, v := range violations {
		t.Error(v)
	}
	for name, what := range pageServingHandlers {
		if !handlerNames[name] {
			t.Errorf("page-serving entry %s (%s) names no *Server handler — delete it", name, what)
		}
	}

	// Every assertion above is a scan finding nothing, so prove the scan sees
	// the package, the two derived sets, and a handler that does read state.
	if files < 30 || len(decls) < 20 {
		t.Fatalf("parsed %d files and %d *Server handlers — the scan has stopped seeing the package", files, len(decls))
	}
	if !stores["defaultModelStore"] {
		t.Fatalf("serverStores fields not found (got %v) — the store set has stopped being derived", stores)
	}
	if !injected["ProjectPath"] {
		t.Fatalf("s.ProjectPath not seen as a handlers.New* argument (got %v) — the injected set has stopped being derived", injected)
	}
	if !handlerNames["handleEngineStatus"] || !readsState("handleEngineStatus", map[string]bool{}) {
		t.Fatalf("handleEngineStatus, which reads the engine client, was not judged to read server state")
	}
}

// TestRouteMethodsShareAHome is the structural guard on the other half of the
// placement rule in handlers/doc.go: every method of one route is served from
// the same place. A path registered with a *Server handler for one method and a
// handlers API for another is split for no reason the rule allows — the
// handlers side can be handed what the server side reads.
//
// Every registration form is seen: HandleFunc and Handle, and
// PathPrefix(...).HandlerFunc / .Handler. A path is keyed by its literal, by
// the apipaths constant an apiRoute(...) names, or by the identifier a prefix
// is held in; a computed path (vPrefix + prefix) has no key and is skipped.
// A handler is the server's when it is a closure, or when it reaches a
// recv.handle* / recv.serve* method anywhere inside it (s.handleX itself, or
// s.handleX wrapped in a call); anything else (s.someAPI.HandleX, a local
// API's method, a handlers function) is handlers'.
func TestRouteMethodsShareAHome(t *testing.T) {
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("read server dir: %v", err)
	}
	fset := token.NewFileSet()
	// homes holds, per registered path, the homes its methods use and one
	// registration of each, for the message.
	homes := map[string]map[string]string{}
	routes, apiRoutes, prefixRoutes := 0, 0, 0
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		parsed, err := parser.ParseFile(fset, name, nil, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", name, err)
		}
		for _, decl := range parsed.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || fn.Body == nil || fn.Recv == nil || len(fn.Recv.List) != 1 || len(fn.Recv.List[0].Names) != 1 {
				continue
			}
			recv := fn.Recv.List[0].Names[0].Name
			ast.Inspect(fn.Body, func(n ast.Node) bool {
				call, ok := n.(*ast.CallExpr)
				if !ok {
					return true
				}
				sel, ok := call.Fun.(*ast.SelectorExpr)
				if !ok {
					return true
				}
				var pathExpr, handler ast.Expr
				switch {
				case (sel.Sel.Name == "HandleFunc" || sel.Sel.Name == "Handle") && len(call.Args) == 2:
					pathExpr, handler = call.Args[0], call.Args[1]
				case (sel.Sel.Name == "HandlerFunc" || sel.Sel.Name == "Handler") && len(call.Args) == 1:
					inner, ok := sel.X.(*ast.CallExpr)
					if !ok {
						return true
					}
					if isel, ok := inner.Fun.(*ast.SelectorExpr); !ok || isel.Sel.Name != "PathPrefix" || len(inner.Args) != 1 {
						return true
					}
					pathExpr, handler = inner.Args[0], call.Args[0]
					prefixRoutes++
				default:
					return true
				}
				key, viaAPIRoute := routeKey(pathExpr)
				if key == "" {
					return true
				}
				if viaAPIRoute {
					apiRoutes++
				}
				home := "handlers"
				if servedByReceiver(handler, recv) {
					home = "server"
				}
				routes++
				if homes[key] == nil {
					homes[key] = map[string]string{}
				}
				if _, seen := homes[key][home]; !seen {
					homes[key][home] = fset.Position(call.Pos()).String()
				}
				return true
			})
		}
	}

	var violations []string
	for path, by := range homes {
		if len(by) > 1 {
			violations = append(violations, path+" is served by *Server at "+by["server"]+
				" and by a handlers API at "+by["handlers"]+" — give every method of a route one home (see handlers/doc.go)")
		}
	}
	sort.Strings(violations)
	for _, v := range violations {
		t.Error(v)
	}

	// Every assertion above is a scan finding nothing, so prove the scan sees
	// every registration form and both homes.
	if routes < 50 || apiRoutes < 10 || prefixRoutes < 2 {
		t.Fatalf("saw %d registrations (%d through apiRoute, %d PathPrefix) — the scan has stopped seeing the routes", routes, apiRoutes, prefixRoutes)
	}
	if homes[`"/default-model"`]["handlers"] == "" || homes[`"/providers"`]["server"] == "" ||
		homes["apipaths.HealthActive"]["server"] == "" || homes["apipaths.SessionWindowState"]["handlers"] == "" {
		t.Fatalf("a known route was not classified — the scan has stopped telling homes apart")
	}
}

// routeKey names the path a registration's path expression gives: a literal as
// written, apiRoute(apipaths.X) as "apipaths.X" (reporting that it was one), an
// identifier or pkg.Name as its name, and anything computed as "".
func routeKey(e ast.Expr) (key string, viaAPIRoute bool) {
	switch e := e.(type) {
	case *ast.BasicLit:
		if e.Kind == token.STRING {
			return e.Value, false
		}
	case *ast.Ident:
		return e.Name, false
	case *ast.SelectorExpr:
		if pkg, ok := e.X.(*ast.Ident); ok {
			return pkg.Name + "." + e.Sel.Name, false
		}
	case *ast.CallExpr:
		if fn, ok := e.Fun.(*ast.Ident); ok && fn.Name == "apiRoute" && len(e.Args) == 1 {
			key, _ := routeKey(e.Args[0])
			return key, key != ""
		}
	}
	return "", false
}

// servedByReceiver reports whether a registered handler is the server's own: a
// closure, or an expression that reaches a recv.handle* or recv.serve* method.
func servedByReceiver(handler ast.Expr, recv string) bool {
	found := false
	ast.Inspect(handler, func(n ast.Node) bool {
		switch n := n.(type) {
		case *ast.FuncLit:
			found = true
		case *ast.SelectorExpr:
			if id, ok := n.X.(*ast.Ident); ok && id.Name == recv &&
				(strings.HasPrefix(n.Sel.Name, "handle") || strings.HasPrefix(n.Sel.Name, "serve")) {
				found = true
			}
		}
		return !found
	})
	return found
}

// isServerHandler reports whether fn is a method on *Server with the
// http.HandlerFunc signature.
func isServerHandler(fn *ast.FuncDecl) bool {
	if fn.Recv == nil || len(fn.Recv.List) != 1 || len(fn.Recv.List[0].Names) != 1 {
		return false
	}
	star, ok := fn.Recv.List[0].Type.(*ast.StarExpr)
	if !ok {
		return false
	}
	if id, ok := star.X.(*ast.Ident); !ok || id.Name != "Server" {
		return false
	}
	params := fn.Type.Params.List
	if len(params) != 2 || fn.Type.Results != nil {
		return false
	}
	return selectorIs(params[0].Type, "http", "ResponseWriter") && isStarSelector(params[1].Type, "http", "Request")
}

func selectorIs(e ast.Expr, pkg, name string) bool {
	sel, ok := e.(*ast.SelectorExpr)
	if !ok {
		return false
	}
	id, ok := sel.X.(*ast.Ident)
	return ok && id.Name == pkg && sel.Sel.Name == name
}

func isStarSelector(e ast.Expr, pkg, name string) bool {
	star, ok := e.(*ast.StarExpr)
	return ok && selectorIs(star.X, pkg, name)
}
