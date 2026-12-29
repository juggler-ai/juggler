//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

// Package gateways is the built-in OpenAI-compatible gateways that need no code
// of their own: each is one entry in gateways.json, registered as an API-key
// provider. An entry names the endpoint and where its key comes from, and may
// describe a spend endpoint (openaibase.UsageSpec) and further model lists.
// Everything else comes from the shared endpoint descriptor
// (customprovider.EndpointDescriptor): limits, image support and reasoning
// levels read from the gateway's own model list, models.dev's figures where it
// catalogues the gateway, and every vendor's step-down rule.
//
// A gateway that needs more than an entry can say — its own auth, a request
// shape of its own, reasoning replay — is a provider package instead.
package gateways

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"sync"

	"juggler/cmd/juggler/providers/customprovider"
	"juggler/cmd/juggler/providers/openaibase"
)

//go:embed gateways.json
var embedded []byte

// Gateway is one entry of gateways.json.
type Gateway struct {
	// Name is the provider id: lowercase letters and digits.
	Name string `json:"name"`
	// DisplayName is the gateway's own name, shown as written.
	DisplayName string `json:"displayName"`
	// BaseURL is the OpenAI-compatible API root, e.g. "https://router.example.com/v1".
	BaseURL string `json:"baseURL"`
	// APIKeyURL is the page where a user creates a key.
	APIKeyURL string `json:"apiKeyURL"`
	// EnvVar is the environment variable the key may be given in: the one the
	// gateway's own tools read (HF_TOKEN), else NAME_API_KEY.
	EnvVar string `json:"envVar"`
	// ConfigKey is the credential slot; empty means "<name>_api_key".
	ConfigKey string `json:"configKey,omitempty"`
	// Headers are sent on every request (attribution headers a gateway asks for).
	Headers map[string]string `json:"headers,omitempty"`
	// Usage describes the gateway's spend endpoint, if it has one.
	Usage *openaibase.UsageSpec `json:"usage,omitempty"`
	// ExtraModelPaths are further model lists under BaseURL (see
	// openaibase.Descriptor.ExtraModelPaths).
	ExtraModelPaths []string `json:"extraModelPaths,omitempty"`
}

var (
	namePattern   = regexp.MustCompile(`^[a-z][a-z0-9]*$`)
	envVarPattern = regexp.MustCompile(`^[A-Z][A-Z0-9_]*$`)
)

// Parse reads and validates a gateways file. Unknown fields are refused, so a
// misspelt one fails here rather than being silently ignored.
func Parse(data []byte) ([]Gateway, error) {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	var gateways []Gateway
	if err := decoder.Decode(&gateways); err != nil {
		return nil, fmt.Errorf("gateways: %w", err)
	}
	seen := map[string]bool{}
	for _, g := range gateways {
		if err := g.validate(); err != nil {
			return nil, fmt.Errorf("gateways: %q: %w", g.Name, err)
		}
		if seen[g.Name] {
			return nil, fmt.Errorf("gateways: %q is listed twice", g.Name)
		}
		seen[g.Name] = true
	}
	return gateways, nil
}

func (g Gateway) validate() error {
	if !namePattern.MatchString(g.Name) {
		return fmt.Errorf("name must be lowercase letters and digits")
	}
	if strings.TrimSpace(g.DisplayName) == "" {
		return fmt.Errorf("displayName is empty")
	}
	for field, value := range map[string]string{"baseURL": g.BaseURL, "apiKeyURL": g.APIKeyURL} {
		u, err := url.Parse(value)
		if err != nil || u.Scheme != "https" || u.Host == "" {
			return fmt.Errorf("%s %q is not an https URL", field, value)
		}
	}
	if strings.HasSuffix(g.BaseURL, "/") {
		return fmt.Errorf("baseURL %q ends in a slash", g.BaseURL)
	}
	if !envVarPattern.MatchString(g.EnvVar) {
		return fmt.Errorf("envVar %q is not an upper-case environment variable name", g.EnvVar)
	}
	for name := range g.Headers {
		if strings.TrimSpace(name) == "" {
			return fmt.Errorf("a header has no name")
		}
	}
	for _, path := range g.ExtraModelPaths {
		if !strings.HasPrefix(path, "/") {
			return fmt.Errorf("extraModelPaths entry %q does not start with /", path)
		}
	}
	if g.Usage != nil {
		if err := g.Usage.Validate(); err != nil {
			return err
		}
	}
	return nil
}

// Descriptor is the descriptor the gateway registers through.
func (g Gateway) Descriptor() openaibase.Descriptor {
	d := customprovider.EndpointDescriptor(g.BaseURL)
	d.Name = g.Name
	d.DisplayName = g.DisplayName
	d.DisplayProvider = g.DisplayName
	d.ConfigKeyName = g.ConfigKey
	if d.ConfigKeyName == "" {
		d.ConfigKeyName = g.Name + "_api_key"
	}
	d.EnvVarName = g.EnvVar
	d.APIKeyURL = g.APIKeyURL
	d.BaseURL = g.BaseURL
	d.Headers = g.Headers
	d.Usage = g.Usage
	d.ExtraModelPaths = g.ExtraModelPaths
	return d
}

// Register adds the gateway to the global provider registry.
func (g Gateway) Register() {
	openaibase.Register(g.Descriptor())
}

var all = sync.OnceValue(func() []Gateway {
	gateways, err := Parse(embedded)
	if err != nil {
		// TestEmbeddedGatewaysParse keeps this from shipping.
		panic(err)
	}
	return gateways
})

// All is every built-in gateway, in the order gateways.json lists them.
func All() []Gateway { return all() }
