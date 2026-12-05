//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

// Package jsonkeep keeps the keys of a JSON document that the build rewriting
// it does not know.
//
// A document parsed into a Go struct and written back loses every key the
// struct has no field for. When the document is shared between builds — a
// settings file an older Juggler rewrites after a newer one added a section to
// it — that loss is silent and lands on the newer build. Keep puts those keys
// back: everything the struct describes is written as the build decided, and
// everything it does not is left as it was.
package jsonkeep

import (
	"bytes"
	"encoding/json"
	"reflect"
	"strings"
)

// Keep returns next, the document as this build marshalled it from a T, with
// every key of prev that T does not describe put back. It works at every depth
// T describes: in a struct, a key with no field is kept from prev, and a field
// that is itself a struct, or a map of them, is merged the same way. A key T
// does describe is this build's to decide, so one next leaves out stays out,
// and so does an entry missing from a map next holds. Arrays are taken from
// next whole.
//
// prev that is empty or not a JSON object leaves next as it is, and so does a
// prev with nothing to keep, byte for byte. Otherwise the result is indented
// as json.MarshalIndent(v, "", "  ") indents, and the keys of every object it
// merged are in sorted order rather than T's field order.
func Keep[T any](prev, next []byte) ([]byte, error) {
	if len(bytes.TrimSpace(prev)) == 0 {
		return next, nil
	}
	merged, changed := merge(prev, next, reflect.TypeFor[T]())
	if !changed {
		return next, nil
	}
	var out bytes.Buffer
	if err := json.Indent(&out, merged, "", "  "); err != nil {
		return nil, err
	}
	if bytes.HasSuffix(next, []byte("\n")) {
		out.WriteByte('\n')
	}
	return out.Bytes(), nil
}

// merge merges prev into next as Keep describes, for a value of type t. It
// reports whether it added anything; when it did not, next is returned as is.
func merge(prev, next []byte, t reflect.Type) ([]byte, bool) {
	for t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	switch {
	case t.Kind() == reflect.Struct:
		return mergeObject(prev, next, func(key string) (reflect.Type, bool) {
			return fieldType(t, key)
		})
	case t.Kind() == reflect.Map && t.Key().Kind() == reflect.String:
		elem := t.Elem()
		// A map's keys are data, not schema: an entry next lacks was removed.
		// Only its values are merged, and only when they are objects.
		return mergeObject(prev, next, func(string) (reflect.Type, bool) { return elem, true })
	default:
		return next, false
	}
}

// mergeObject merges two JSON objects. known says, for a key, the type of its
// value when this build writes that key; an unknown key is kept from prev.
func mergeObject(prev, next []byte, known func(string) (reflect.Type, bool)) ([]byte, bool) {
	var p, n map[string]json.RawMessage
	if json.Unmarshal(prev, &p) != nil || json.Unmarshal(next, &n) != nil || p == nil || n == nil {
		return next, false
	}
	changed := false
	for key, pv := range p {
		t, ok := known(key)
		if !ok {
			if _, there := n[key]; !there {
				n[key] = pv
				changed = true
			}
			continue
		}
		nv, there := n[key]
		if !there {
			continue
		}
		if mv, c := merge(pv, nv, t); c {
			n[key] = mv
			changed = true
		}
	}
	if !changed {
		return next, false
	}
	out, err := json.Marshal(n)
	if err != nil {
		return next, false
	}
	return out, true
}

// fieldType returns the type of the field of struct t that encoding/json would
// decode key into, matching names case-insensitively as it does, and looking
// into embedded structs it flattens.
func fieldType(t reflect.Type, key string) (reflect.Type, bool) {
	for i := 0; i < t.NumField(); i++ {
		f := t.Field(i)
		tag := f.Tag.Get("json")
		if tag == "-" {
			continue
		}
		name, _, _ := strings.Cut(tag, ",")
		if f.Anonymous && name == "" {
			ft := f.Type
			if ft.Kind() == reflect.Pointer {
				ft = ft.Elem()
			}
			if ft.Kind() == reflect.Struct {
				if inner, ok := fieldType(ft, key); ok {
					return inner, true
				}
				continue
			}
		}
		if !f.IsExported() {
			continue
		}
		if name == "" {
			name = f.Name
		}
		if strings.EqualFold(name, key) {
			return f.Type, true
		}
	}
	return nil, false
}
