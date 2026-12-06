//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package provider

import (
	"strconv"
	"strings"
)

// Model tiers name model FAMILIES rather than model ids, because an id list is
// out of date the day a vendor ships the next version, and nothing complains:
// the tier simply keeps resolving to last generation's model. A family names a
// line a vendor versions over time — "claude-sonnet-*", "gpt-*-sol" — and is
// resolved against the live model list to the highest version listed, however
// the provider spells it.
//
// A hint is one of two things:
//
//   - A family pattern: a model id with "*" in place of its version, optionally
//     after one letter ("kimi-k*", "deepseek-v*-pro"). It matches any id of the
//     line, at any version, in any of the spellings providers use.
//   - Anything else: an exact id, matched first exactly and then as a prefix.
//     It is for the names no rule can express — a CLI alias ("opus"), or a
//     line a vendor names by codename instead of version ("gemini-4-hydrogen").
//
// How an id is read against a family pattern:
//
//   - Spelling is normalised first: lower case, any routing prefix up to the
//     last "/" ("anthropic/claude-opus-4.5", "models/gemini-3.8-flash"), and a
//     leading "~" (OpenRouter's aliases) dropped.
//   - The version is either dotted ("4.5", "k2.7") or a run of one- or
//     two-digit tokens ("4-5", "4-0-8"), so claude-opus-4-5 and claude-opus-4.5
//     are the same model. A token of four or more digits is a date, never a
//     version.
//   - What follows the pattern decides what the id is: nothing is the model
//     itself; a date is a dated duplicate of it; "preview" (dated or not) is a
//     preview of it; and any other word ("-healthcare", "-lite", "-pro",
//     "-highspeed", or a ":free" tag) is a different model, never chosen.
//   - The pattern with no version, followed by "latest" ("mistral-large-latest",
//     "gemini-pro-latest"), is the vendor's own alias for the line.
//
// Among the ids of one family the pick is the highest version; at the same
// version a release beats a preview and an undated id beats a dated one. The
// "-latest" alias is used only when no versioned id is listed — a concrete id
// says which model ran, and carries its own reasoning levels — and only failing
// that the newest id that carries nothing but a date.

// StandardTierModels is the ranked list of hints the standard tier resolves
// on this provider: StandardModels, or DefaultModels standing in for it.
func (info ProviderInfo) StandardTierModels() []string {
	if len(info.StandardModels) > 0 {
		return info.StandardModels
	}
	return info.DefaultModels
}

// vendorStandardModels is each vendor's standard-tier rule — its everyday
// line — written once. The vendor's own providers take theirs
// (VendorStandardModels), and a provider serving several vendors tries them
// all (AggregatorStandardModels), so the two cannot drift apart.
var vendorStandardModels = []struct {
	stem  string
	hints []string
}{
	{"claude", []string{"claude-sonnet-*"}},
	{"gpt", []string{"gpt-*-sol"}},
	// Gemini 4 names its models by codename, which no version rule can read,
	// so Hydrogen, which Google gives as the upgrade path from Flash, is named
	// outright; the Flash family stands in for an account without it.
	{"gemini", []string{"gemini-4-hydrogen", "gemini-*-flash"}},
	// Small, not Medium: Mistral deprecated the Medium line on 31 October
	// 2026, and its lineup features Small 4 and Large 4 alone.
	{"mistral", []string{"mistral-small-*"}},
}

// VendorStandardModels returns the standard-tier hints of the vendor whose
// model ids start with stem ("claude", "gpt"), or nil for a vendor with no
// shared rule.
func VendorStandardModels(stem string) []string {
	for _, v := range vendorStandardModels {
		if v.stem == stem {
			return v.hints
		}
	}
	return nil
}

// AggregatorStandardModels are the standard-tier hints of a provider that
// serves several vendors' lines side by side (Copilot, OpenRouter, OpenCode
// Zen, a custom endpoint): every vendor's rule. Each line's rule is tried; the
// one matching the vendor of the model the caller runs on wins
// (ResolveModelHints), and otherwise the first in this order that the provider
// lists.
var AggregatorStandardModels = func() []string {
	var hints []string
	for _, v := range vendorStandardModels {
		hints = append(hints, v.hints...)
	}
	return hints
}()

// ResolveModelHints returns the id among ids that hints resolve to, or "" when
// none does. Each hint is resolved on its own (a family to its newest member,
// any other hint by exact id and then by prefix). The first hint whose vendor
// stem is the first of preferStems wins, then the second, and so on; otherwise
// the first hint that resolves at all. preferStems are normally ModelStem of
// the model the caller runs on, then of the user's default; an empty one is
// skipped. ids are returned as given, not normalised.
func ResolveModelHints(hints, ids []string, preferStems ...string) string {
	resolved := make([]string, len(hints))
	first := ""
	for i, hint := range hints {
		resolved[i] = resolveModelHint(hint, ids)
		if first == "" {
			first = resolved[i]
		}
	}
	for _, stem := range preferStems {
		if stem == "" {
			continue
		}
		for i, hint := range hints {
			if resolved[i] != "" && ModelStem(hint) == stem {
				return resolved[i]
			}
		}
	}
	return first
}

// ModelStem is the vendor word a model id starts with once normalised —
// "claude", "gpt", "gemini" — or "" for an empty id.
func ModelStem(id string) string {
	norm, _ := normalizeModelID(id)
	stem, _, _ := strings.Cut(norm, "-")
	return stem
}

// IsModelFamily reports whether a hint is a family pattern rather than an id.
func IsModelFamily(hint string) bool {
	return strings.Contains(hint, "*")
}

// normalizeModelID lower-cases id and drops its routing prefix and a leading
// "~". tagged is true when the id carries a ":" variant tag (":free"), which
// makes it a different model from the untagged one.
func normalizeModelID(id string) (norm string, tagged bool) {
	norm = strings.ToLower(strings.TrimSpace(id))
	norm = norm[strings.LastIndex(norm, "/")+1:]
	norm = strings.TrimPrefix(norm, "~")
	return norm, strings.Contains(norm, ":")
}

func resolveModelHint(hint string, ids []string) string {
	if !IsModelFamily(hint) {
		want, _ := normalizeModelID(hint)
		if want == "" {
			// An empty hint names nothing; as a prefix it would match anything.
			return ""
		}
		for _, id := range ids {
			if norm, _ := normalizeModelID(id); norm == want {
				return id
			}
		}
		for _, id := range ids {
			if norm, _ := normalizeModelID(id); strings.HasPrefix(norm, want) {
				return id
			}
		}
		return ""
	}
	pattern, ok := parseFamilyPattern(hint)
	if !ok {
		return ""
	}
	var best *familyMember
	for _, id := range ids {
		member, ok := pattern.match(id)
		if ok && (best == nil || member.outranks(*best)) {
			best = &member
		}
	}
	if best == nil {
		return ""
	}
	return best.id
}

// familyPattern is a parsed family hint: the tokens before the version, the
// letter the version carries ("k" of "kimi-k*"), and the tokens after it.
type familyPattern struct {
	before, after []string
	letter        string
}

func parseFamilyPattern(hint string) (familyPattern, bool) {
	norm, _ := normalizeModelID(hint)
	tokens := strings.Split(norm, "-")
	for i, tok := range tokens {
		letter, found := strings.CutSuffix(tok, "*")
		if !found {
			continue
		}
		if len(letter) > 1 || strings.Contains(letter, "*") || i == 0 {
			return familyPattern{}, false
		}
		return familyPattern{before: tokens[:i], after: tokens[i+1:], letter: letter}, true
	}
	return familyPattern{}, false
}

// familyMember is one id a family pattern matched, and what it is.
type familyMember struct {
	id string
	// version is nil for the "-latest" alias and for an id carrying only a
	// date where its version would be.
	version []int
	preview bool
	// date is the digits of a date the id carries, "" when it carries none.
	date  string
	alias bool
}

// outranks reports whether m is the better pick of the two.
func (m familyMember) outranks(other familyMember) bool {
	mv, ov := m.version != nil, other.version != nil
	if mv != ov {
		return mv
	}
	if mv {
		if c := compareVersions(m.version, other.version); c != 0 {
			return c > 0
		}
		if m.preview != other.preview {
			return !m.preview
		}
		if (m.date == "") != (other.date == "") {
			return m.date == ""
		}
		return compareDates(m.date, other.date) > 0
	}
	if m.alias != other.alias {
		return m.alias
	}
	return compareDates(m.date, other.date) > 0
}

func (p familyPattern) match(id string) (familyMember, bool) {
	norm, tagged := normalizeModelID(id)
	if tagged {
		return familyMember{}, false
	}
	tokens := strings.Split(norm, "-")
	alias := append(append(append([]string{}, p.before...), p.after...), "latest")
	if equalTokens(tokens, alias) {
		return familyMember{id: id, alias: true}, true
	}
	if !hasTokenPrefix(tokens, p.before) {
		return familyMember{}, false
	}
	rest := tokens[len(p.before):]
	member := familyMember{id: id}
	switch version, n := readVersion(rest, p.letter); {
	case n > 0:
		member.version = version
		rest = rest[n:]
	case len(rest) > 0 && isDateToken(rest[0]) && p.letter == "":
		// A date where the version would be: "mistral-large-2512".
		member.date = rest[0]
		rest = rest[1:]
	default:
		return familyMember{}, false
	}
	if !hasTokenPrefix(rest, p.after) {
		return familyMember{}, false
	}
	rest = rest[len(p.after):]
	if len(rest) > 0 && rest[0] == "preview" {
		member.preview = true
		rest = rest[1:]
	}
	if len(rest) > 0 {
		// Only a date may follow, as one token or as YYYY-MM-DD; after
		// "preview" a date may be spelt in any order ("preview-04-2026").
		if !isDateToken(rest[0]) && !member.preview {
			return familyMember{}, false
		}
		for _, tok := range rest {
			if !isDigits(tok) {
				return familyMember{}, false
			}
		}
		if member.date != "" {
			return familyMember{}, false
		}
		member.date = strings.Join(rest, "")
	}
	return member, true
}

// readVersion reads a version at the start of tokens: one token of dotted
// numbers whose first part has at most two digits, after letter when the
// pattern carries one, or else a run of up to three one- or two-digit tokens.
// n is how many tokens it took, 0 when there is no version.
func readVersion(tokens []string, letter string) (version []int, n int) {
	if len(tokens) == 0 {
		return nil, 0
	}
	body, ok := strings.CutPrefix(tokens[0], letter)
	if !ok || body == "" {
		return nil, 0
	}
	parts := strings.Split(body, ".")
	for _, part := range parts {
		if !isDigits(part) {
			return nil, 0
		}
	}
	if len(parts[0]) > 2 {
		return nil, 0
	}
	for _, part := range parts {
		v, _ := strconv.Atoi(part)
		version = append(version, v)
	}
	n = 1
	if len(parts) == 1 {
		for n < len(tokens) && n < 3 && len(tokens[n]) <= 2 && isDigits(tokens[n]) {
			v, _ := strconv.Atoi(tokens[n])
			version = append(version, v)
			n++
		}
	}
	return version, n
}

func isDateToken(tok string) bool {
	return len(tok) >= 4 && isDigits(tok)
}

func isDigits(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

func equalTokens(a, b []string) bool {
	return len(a) == len(b) && hasTokenPrefix(a, b)
}

func hasTokenPrefix(tokens, prefix []string) bool {
	if len(prefix) > len(tokens) {
		return false
	}
	for i, tok := range prefix {
		if tokens[i] != tok {
			return false
		}
	}
	return true
}

// compareVersions orders two versions part by part, a missing part reading as
// 0, so "5" and "5.0" are the same version.
func compareVersions(a, b []int) int {
	for i := 0; i < max(len(a), len(b)); i++ {
		var x, y int
		if i < len(a) {
			x = a[i]
		}
		if i < len(b) {
			y = b[i]
		}
		if x != y {
			if x < y {
				return -1
			}
			return 1
		}
	}
	return 0
}

// compareDates orders two dates spelt as digit strings: the longer is the more
// precise, and the same length compares as text.
func compareDates(a, b string) int {
	if len(a) != len(b) {
		if len(a) < len(b) {
			return -1
		}
		return 1
	}
	return strings.Compare(a, b)
}
