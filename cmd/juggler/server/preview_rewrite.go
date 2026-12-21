//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"io"
	"net/url"
	"regexp"
	"strings"

	"golang.org/x/net/html"
)

// An app served at the root of its port (previewPort.keep false) writes URLs
// to its own root — href="/about" — which the viewer, reading the app below
// the preview's mount, resolves against this server's root instead: the page
// loads, and every link, stylesheet and script it names is someone else's.
// Nothing at the root can tell which preview such a request was meant for
// (the frame has no origin and sends no referrer), and serving one there
// would bypass the preview's secret. So the URLs are kept below the mount at
// their source:
//   - in the app's pages and stylesheets, rewritten here as they pass;
//   - in its module imports, by an import map mapping the root to the mount;
//   - in what its scripts build, by preview-shim.js.
// What none of these reach is a script assigning to location. And a client-
// side router cannot route by path here at all: it reads location.pathname
// with the mount in it, and a sandboxed document may not pushState another
// path. Such an app wants starting with $JUGGLER_PREVIEW_PREFIX as its base.

// previewShimJS is the script every previewed page is given first.
//
//go:embed preview-shim.js
var previewShimJS string

// utf8BOM is a byte order mark, which a browser honours only at a page's start.
var utf8BOM = []byte{0xEF, 0xBB, 0xBF}

// previewShimTag is the shim as a page's first script, telling it the mount
// when the app is served at its root, so it keeps what scripts build below it.
func previewShimTag(mount string, port int, root bool) string {
	config := ""
	if root {
		b, _ := json.Marshal(struct {
			Mount string `json:"mount"`
			Port  int    `json:"port"`
		}{mount, port})
		config = ` data-juggler-preview="` + html.EscapeString(string(b)) + `"`
	}
	return "<script" + config + ">" + previewShimJS + "</script>"
}

// previewRootImports maps a root app's imports from its root to below mount.
// The mount maps to itself, as the longer prefix, so an import already below
// it is not put below it twice.
func previewRootImports(mount string) map[string]string {
	return map[string]string{"/": mount + "/", mount + "/": mount + "/"}
}

// previewPage is a page of the app as the viewer is sent it: the shim right
// after its doctype (anything ahead of one puts a page in quirks mode) and,
// for an app served at its root, every URL in it to the app's own root put
// below mount, and an import map doing the same for its modules. What the
// rewrite does not touch is passed through byte for byte.
func previewPage(page []byte, mount string, port int, root bool) []byte {
	var bom []byte
	if bytes.HasPrefix(page, utf8BOM) {
		bom, page = utf8BOM, page[len(utf8BOM):]
	}
	var out bytes.Buffer
	out.Grow(len(bom) + len(page) + len(previewShimJS) + 512)
	out.Write(bom)
	insertAt, placed, hasMap := out.Len(), false, false
	// rawText names the element whose text the next token is, when the
	// rewrite reads that text: a style sheet, or an import map.
	rawText := ""
	consumed := 0
	z := html.NewTokenizer(bytes.NewReader(page))
	for {
		tt := z.Next()
		if tt == html.ErrorToken {
			if z.Err() != io.EOF {
				return append(append(append([]byte(nil), bom...), previewShimTag(mount, port, false)...), page...)
			}
			break
		}
		raw := bytes.Clone(z.Raw())
		consumed += len(raw)
		if !placed {
			switch {
			case tt == html.DoctypeToken:
				out.Write(raw)
				insertAt, placed = out.Len(), true
				continue
			case tt == html.CommentToken, tt == html.TextToken && len(bytes.Trim(raw, " \t\n\f\r")) == 0:
				out.Write(raw)
				continue
			}
			placed = true
		}
		switch tt {
		case html.TextToken:
			switch {
			case root && rawText == "style":
				out.WriteString(rewritePreviewCSS(string(raw), mount, port))
			case root && rawText == "importmap":
				out.Write(rewritePreviewImportMap(raw, mount, port))
			default:
				out.Write(raw)
			}
			rawText = ""
		case html.StartTagToken, html.SelfClosingTagToken:
			tok := z.Token()
			rawText = ""
			switch {
			case tok.Data == "style":
				rawText = "style"
			case tok.Data == "script" && strings.EqualFold(strings.TrimSpace(previewAttr(tok, "type")), "importmap"):
				rawText, hasMap = "importmap", true
			}
			if root && rewritePreviewTag(&tok, mount, port) {
				out.WriteString(tok.String())
			} else {
				out.Write(raw)
			}
		default:
			rawText = ""
			out.Write(raw)
		}
	}
	// Whatever the tokenizer left unread (an unfinished tag at the end) is
	// the page's too.
	out.Write(page[min(consumed, len(page)):])

	head := previewShimTag(mount, port, root)
	if root && !hasMap {
		b, _ := json.Marshal(map[string]any{"imports": previewRootImports(mount)})
		head += `<script type="importmap">` + string(b) + `</script>`
	}
	b := out.Bytes()
	result := make([]byte, 0, len(b)+len(head))
	result = append(result, b[:insertAt]...)
	result = append(result, head...)
	return append(result, b[insertAt:]...)
}

// previewAttr is the value of a tag's attribute, or "" without one.
func previewAttr(tok html.Token, key string) string {
	for _, a := range tok.Attr {
		if a.Key == key {
			return a.Val
		}
	}
	return ""
}

// rewritePreviewTag puts below mount every URL in tok's attributes that names
// the app's root, and reports whether it changed any.
func rewritePreviewTag(tok *html.Token, mount string, port int) bool {
	changed := false
	for i := range tok.Attr {
		a := &tok.Attr[i]
		var v string
		switch a.Key {
		case "href", "src", "action", "formaction", "poster", "xlink:href", "background", "manifest":
			v = previewURLBelow(a.Val, mount, port)
		case "data":
			if tok.Data != "object" {
				continue
			}
			v = previewURLBelow(a.Val, mount, port)
		case "srcset", "imagesrcset":
			v = rewritePreviewSrcset(a.Val, mount, port)
		case "style":
			v = rewritePreviewCSS(a.Val, mount, port)
		case "content":
			if tok.Data != "meta" || !strings.EqualFold(strings.TrimSpace(previewAttr(*tok, "http-equiv")), "refresh") {
				continue
			}
			v = rewritePreviewRefresh(a.Val, mount, port)
		default:
			continue
		}
		if v != a.Val {
			a.Val, changed = v, true
		}
	}
	return changed
}

// previewURLBelow is raw below mount when it names the app's root: a path
// from the root ("/about", never "//host/…"), or a link to the app's own
// loopback port. Anything else — relative, elsewhere, already below the
// mount, not a URL at all — is returned as it is.
func previewURLBelow(raw, mount string, port int) string {
	s := strings.Trim(raw, " \t\n\f\r")
	switch {
	case s == "":
		return raw
	case s[0] == '/':
		if len(s) > 1 && (s[1] == '/' || s[1] == '\\') || belowMount(s, mount) {
			return raw
		}
		return mount + s
	case len(s) > 8 && (strings.EqualFold(s[:7], "http://") || strings.EqualFold(s[:8], "https://")):
		u, err := url.Parse(s)
		if err != nil || !isPreviewUpstream(u.Host, port) {
			return raw
		}
		rest := u.EscapedPath()
		if rest == "" {
			rest = "/"
		}
		if u.RawQuery != "" || u.ForceQuery {
			rest += "?" + u.RawQuery
		}
		if u.Fragment != "" {
			rest += "#" + u.EscapedFragment()
		}
		if belowMount(rest, mount) {
			return rest
		}
		return mount + rest
	}
	return raw
}

// belowMount reports whether path is mount or below it.
func belowMount(path, mount string) bool {
	if !strings.HasPrefix(path, mount) {
		return false
	}
	rest := path[len(mount):]
	return rest == "" || strings.ContainsRune("/?#", rune(rest[0]))
}

// previewCSSURL is a URL in a style sheet: in url(…), or a bare @import "…".
var previewCSSURL = regexp.MustCompile(`(?i)(url\(\s*['"]?|@import\s+['"])([^'")\s]+)`)

// rewritePreviewCSS puts below mount every URL in css that names the app's root.
func rewritePreviewCSS(css, mount string, port int) string {
	matches := previewCSSURL.FindAllStringSubmatchIndex(css, -1)
	if matches == nil {
		return css
	}
	var b strings.Builder
	last := 0
	for _, m := range matches {
		b.WriteString(css[last:m[4]])
		b.WriteString(previewURLBelow(css[m[4]:m[5]], mount, port))
		last = m[5]
	}
	b.WriteString(css[last:])
	return b.String()
}

// previewRefreshURL is the URL in a <meta http-equiv=refresh> content: after
// the delay, and an optional url=, optionally quoted.
var previewRefreshURL = regexp.MustCompile(`(?i)^(\s*[\d.]*\s*[;,]?\s*(?:url\s*=\s*)?['"]?)([^'"\s]+)`)

// rewritePreviewRefresh puts a refresh's URL below mount when it names the
// app's root.
func rewritePreviewRefresh(content, mount string, port int) string {
	m := previewRefreshURL.FindStringSubmatchIndex(content)
	if m == nil {
		return content
	}
	return content[:m[4]] + previewURLBelow(content[m[4]:m[5]], mount, port) + content[m[5]:]
}

// rewritePreviewSrcset puts below mount every candidate URL in a srcset that
// names the app's root, keeping its descriptors and spacing.
func rewritePreviewSrcset(set, mount string, port int) string {
	space := func(c byte) bool { return c == ' ' || c == '\t' || c == '\n' || c == '\f' || c == '\r' }
	var b strings.Builder
	for i := 0; i < len(set); {
		j := i
		for j < len(set) && (space(set[j]) || set[j] == ',') {
			j++
		}
		b.WriteString(set[i:j])
		if i = j; i >= len(set) {
			break
		}
		for j < len(set) && !space(set[j]) {
			j++
		}
		// A URL may hold commas (data:); only trailing ones end a candidate,
		// one with no descriptors.
		candidate := set[i:j]
		u := strings.TrimRight(candidate, ",")
		b.WriteString(previewURLBelow(u, mount, port))
		b.WriteString(candidate[len(u):])
		if i = j; len(u) < len(candidate) {
			continue
		}
		depth := 0
		for ; j < len(set); j++ {
			if c := set[j]; c == '(' {
				depth++
			} else if c == ')' && depth > 0 {
				depth--
			} else if c == ',' && depth == 0 {
				break
			}
		}
		b.WriteString(set[i:j])
		i = j
	}
	return b.String()
}

// rewritePreviewImportMap gives an app's own import map the root app's
// mapping (previewRootImports) beside its own entries, with the URLs it maps
// to and the scopes it names put below mount. A map that does not parse is
// left as it is: the browser refuses it either way.
func rewritePreviewImportMap(text []byte, mount string, port int) []byte {
	var m map[string]json.RawMessage
	if err := json.Unmarshal(text, &m); err != nil || m == nil {
		return text
	}
	imports := map[string]string{}
	if raw, ok := m["imports"]; ok {
		if err := json.Unmarshal(raw, &imports); err != nil {
			return text
		}
	}
	for k, v := range imports {
		imports[k] = previewURLBelow(v, mount, port)
	}
	for k, v := range previewRootImports(mount) {
		if _, ok := imports[k]; !ok {
			imports[k] = v
		}
	}
	m["imports"], _ = json.Marshal(imports)
	if raw, ok := m["scopes"]; ok {
		var scopes map[string]map[string]string
		if err := json.Unmarshal(raw, &scopes); err != nil {
			return text
		}
		below := make(map[string]map[string]string, len(scopes))
		for scope, specs := range scopes {
			for k, v := range specs {
				specs[k] = previewURLBelow(v, mount, port)
			}
			below[previewURLBelow(scope, mount, port)] = specs
		}
		m["scopes"], _ = json.Marshal(below)
	}
	if raw, ok := m["integrity"]; ok {
		var integrity map[string]string
		if err := json.Unmarshal(raw, &integrity); err != nil {
			return text
		}
		below := make(map[string]string, len(integrity))
		for k, v := range integrity {
			below[previewURLBelow(k, mount, port)] = v
		}
		m["integrity"], _ = json.Marshal(below)
	}
	out, err := json.Marshal(m)
	if err != nil {
		return text
	}
	return out
}
