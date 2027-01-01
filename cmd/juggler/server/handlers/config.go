//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package handlers

import (
	"net/http"
	"path/filepath"
	"strings"

	"juggler/cmd/juggler/core"
	"juggler/cmd/juggler/msg"
	"juggler/cmd/juggler/providers/claudecode"
	"juggler/cmd/juggler/providers/llamacpp"
	"juggler/cmd/juggler/providers/lmstudio"
	"juggler/cmd/juggler/providers/localai"
	"juggler/cmd/juggler/providers/ollama"
	"juggler/cmd/juggler/providers/provider"
	"juggler/cmd/juggler/providers/streamidle"
)

// Raw credentials.json keys for settings that no provider package owns. The
// server reads them (server/llm_caller.go, server/auto_name.go) through these
// names, and the config PUT body carries them as its field names.
const (
	// SpendLimitTokensCredKey stores the conversation spend ceiling in
	// cumulative NEW input tokens — cache reads excluded, as the counter meters
	// them (worker/spend.go) — as a string. Absent/unparseable ⇒ the shipped
	// default (worker.DefaultSpendCeilingTokens); "0" ⇒ no ceiling. Read live by
	// the resolver in server/llm_caller.go.
	SpendLimitTokensCredKey = "spend_limit_tokens"
	// RunBudgetTokensCredKey stores the per-run budget of a delegated child in
	// weighted input tokens (worker/run_budget.go), as a string, under the same
	// rules: absent/unparseable ⇒ worker.DefaultRunBudgetTokens, "0" ⇒ no
	// budget. Read live by the resolver in server/llm_caller.go.
	RunBudgetTokensCredKey = "run_budget_tokens"
	// AutoCompactDisabledCredKey stores the disabled state of automatic
	// compaction, so an absent/empty value means enabled (the default). "1"
	// means disabled. Read by createAutoCompactGate in server/llm_caller.go.
	AutoCompactDisabledCredKey = "auto_compact_disabled"
	// CompactKeepRecentPercentCredKey stores the share of the conversation a
	// fold keeps verbatim, as a whole-percent string. Absent/unparseable ⇒
	// worker.DefaultCompactKeepRecentPercent. Read by the resolver in
	// server/llm_caller.go.
	CompactKeepRecentPercentCredKey = "compact_keep_recent_percent"
	// AutoNameDisabledCredKey stores the disabled state of tab auto-naming, so
	// an absent/empty value means enabled (the default). "1" means disabled.
	// Read live by server/auto_name.go's autoNamer (gates the LLM namer) and
	// mirrored on the client by services/auto-name-setting.js (gates the new-tab
	// rename prompt vs. focusing the composer).
	AutoNameDisabledCredKey = "auto_name_disabled"
	// AutoNameInstructionCredKey stores an optional custom title instruction for
	// the tab auto-namer, replacing the built-in autoNameTitleInstruction. Empty
	// ⇒ the built-in one applies. The fixed data guard is appended server-side
	// either way.
	AutoNameInstructionCredKey = "auto_name_instruction"
	// replySuggestionsDisabledKey stores the disabled state of reply
	// suggestions, so an absent/empty value means enabled (the default). "1"
	// means disabled. Read only on the client, by
	// services/reply-suggestions-setting.js — the suggestions are generated in
	// the browser through /api/llm/complete, so the server never consults this
	// key itself and only persists it.
	replySuggestionsDisabledKey = "reply_suggestions_disabled"
)

// rawSettingKind says how a raw setting is read from a config PUT body, stored,
// and echoed in the config GET.
type rawSettingKind int

const (
	// rawSettingText is a string, stored with surrounding whitespace trimmed and
	// echoed as stored. Blank deletes the key, restoring the default.
	rawSettingText rawSettingKind = iota
	// rawSettingDisabledFlag is an "off switch" stored as the DISABLED state, so
	// an absent or empty key means enabled — which is what makes every one of
	// these settings ship on without writing anything to disk. The wire value is
	// a bool or the string "1"/""; anything else reads as false, so a malformed
	// body turns a feature on rather than off. Echoed as a bool.
	rawSettingDisabledFlag
)

// rawSetting is one non-API-key setting persisted as a raw credential through
// /api/config. The PUT body names it by its credentials.json key; the GET
// payload by getField.
type rawSetting struct {
	credKey  string
	getField string
	kind     rawSettingKind
}

// rawSettings lists every raw setting /api/config reads and writes. Each is
// read live by its consumer — GetRawKey re-reads the file — so a change takes
// effect on the next turn, fold or stream without a restart:
//   - The local-server hosts (Ollama, llama.cpp, LocalAI, LM Studio) are
//     re-read on the provider refresh fireCredsChanged triggers, so the model
//     list and each model's context window re-fetch from the new server.
//   - The Claude Code binary path is read ahead of auto-detection, so a path
//     for an obscure install location applies on the next turn. Enabling the
//     provider is left to the settings UI's toggle.
//   - The stream idle timeout (whole seconds) is read at each stream start;
//     blank/invalid falls back to the provider watchdog's default.
//   - The spend ceiling, run budget and keep-recent share are read at each
//     turn boundary or fold; blank restores the default, "0" removes a limit.
//   - The off switches and the custom auto-name instruction are read by their
//     consumers on the next attempt.
var rawSettings = []rawSetting{
	{ollama.HostCredKey, "ollamaHost", rawSettingText},
	{llamacpp.HostCredKey, "llamacppHost", rawSettingText},
	{localai.HostCredKey, "localaiHost", rawSettingText},
	{lmstudio.HostCredKey, "lmstudioHost", rawSettingText},
	{claudecode.BinaryPathCredKey, "claudecodeBinaryPath", rawSettingText},
	{streamidle.CredKey, "streamIdleTimeout", rawSettingText},
	{SpendLimitTokensCredKey, "spendLimitTokens", rawSettingText},
	{RunBudgetTokensCredKey, "runBudgetTokens", rawSettingText},
	{AutoCompactDisabledCredKey, "autoCompactDisabled", rawSettingDisabledFlag},
	{CompactKeepRecentPercentCredKey, "compactKeepRecentPercent", rawSettingText},
	{AutoNameDisabledCredKey, "autoNameDisabled", rawSettingDisabledFlag},
	{AutoNameInstructionCredKey, "autoNameInstruction", rawSettingText},
	{replySuggestionsDisabledKey, "replySuggestionsDisabled", rawSettingDisabledFlag},
}

// storedValue returns what a PUT body's value for s stores, and false when the
// value has a type the setting does not take (the setting is then left alone).
func (s rawSetting) storedValue(v any) (string, bool) {
	switch s.kind {
	case rawSettingDisabledFlag:
		disabled := false
		switch t := v.(type) {
		case bool:
			disabled = t
		case string:
			disabled = strings.TrimSpace(t) == "1"
		}
		if disabled {
			return "1", true
		}
		return "", true
	default:
		str, ok := v.(string)
		if !ok {
			return "", false
		}
		return strings.TrimSpace(str), true
	}
}

// echoedValue returns the config GET's value for s, given what is stored.
func (s rawSetting) echoedValue(stored string) any {
	if s.kind == rawSettingDisabledFlag {
		return stored == "1"
	}
	return stored
}

// ConfigAPI handles configuration-related HTTP requests. It reads the
// project path through a provider func. onCredsChanged is invoked whenever
// the credentials store has been mutated, so the server can refresh and
// broadcast the provider list.
type ConfigAPI struct {
	pathProvider     func() string
	credStore        *core.CredentialsStore
	onCredsChanged   func()
	onPluginsChanged func()
	// AutoNameDefaultPrompt is the built-in tab auto-naming system prompt, echoed
	// to the client in the config GET so the settings UI shows it verbatim as the
	// custom-instruction placeholder — the exact prompt a custom one replaces.
	// Owned by server/auto_name.go and set by the server after construction;
	// empty for handlers that don't wire it (e.g. one-shot CLI tools).
	AutoNameDefaultPrompt string
}

// NewConfigAPI creates a ConfigAPI over a credentials store the caller has
// already opened, so building it cannot fail. pathProvider must be non-nil and
// return the current project path on each call (for an empty one, config
// reads/writes return errors). onCredsChanged is called after every credential
// mutation; may be nil for handlers that don't need to refresh the provider
// list (e.g. one-shot CLI tools).
func NewConfigAPI(credStore *core.CredentialsStore, pathProvider func() string, onCredsChanged func(), onPluginsChanged func()) *ConfigAPI {
	return &ConfigAPI{
		pathProvider:     pathProvider,
		credStore:        credStore,
		onCredsChanged:   onCredsChanged,
		onPluginsChanged: onPluginsChanged,
	}
}

func (c *ConfigAPI) fireCredsChanged() {
	if c.onCredsChanged != nil {
		c.onCredsChanged()
	}
}

func (c *ConfigAPI) firePluginsChanged() {
	if c.onPluginsChanged != nil {
		c.onPluginsChanged()
	}
}

// projectPath returns the current project path, or "" if none.
func (c *ConfigAPI) projectPath() string { return c.pathProvider() }

// HandleGetConfig returns the current configuration (without sensitive data)
func (c *ConfigAPI) HandleGetConfig(w http.ResponseWriter, r *http.Request) {
	// Load current config
	cfg, err := core.LoadConfig(c.projectPath())
	if err != nil {
		WriteMessageError(w, r, http.StatusInternalServerError, msg.New("Couldn't load config: {detail}", "detail", err.Error()))
		return
	}

	// Build keys map dynamically from registered providers
	keys := make(map[string]any)
	providerInfos := provider.ListProviderInfos()
	for _, info := range providerInfos {
		keys[info.Name] = c.credStore.HasKey(info.Name)
	}

	// Return config without exposing actual API keys (just show if they're set)
	response := map[string]any{
		"model": cfg.GetModel(),
		"keys":  keys,
		// The directory the credentials file is in (XDG on Linux, ~/.juggler
		// on macOS/Windows), so the settings UI can name the real credentials
		// path instead of a hardcoded, wrong-on-Linux literal.
		"configDir": filepath.Dir(core.CredentialsPath()),
		"server": map[string]any{
			"host": cfg.Server.Host,
			"port": cfg.Server.Port,
		},
		"autoNameDefaultPrompt": c.AutoNameDefaultPrompt,
	}
	for _, s := range rawSettings {
		response[s.getField] = s.echoedValue(c.credStore.GetRawKey(s.credKey))
	}

	WriteSuccess(w, r, response)
}

// HandleUpdateConfig updates the configuration
func (c *ConfigAPI) HandleUpdateConfig(w http.ResponseWriter, r *http.Request) {
	// Decode as generic map to handle dynamic provider keys
	req, ok := DecodeJSON[map[string]any](w, r)
	if !ok {
		return
	}

	// Track which providers now have keys
	providersWithKeys := []string{}

	// Get all registered providers to validate incoming keys
	providerInfos := provider.ListProviderInfos()
	configKeyToProvider := make(map[string]string)
	for _, info := range providerInfos {
		if info.ConfigKeyName == "" {
			continue
		}
		configKeyToProvider[info.ConfigKeyName] = info.Name
	}

	// Update API keys in credentials store (stored in ~/.juggler/credentials.json)
	// Process all fields that match provider config key names
	for key, value := range req {
		// Check if this key matches a provider's config key name
		if providerName, ok := configKeyToProvider[key]; ok {
			// This is a provider API key
			if apiKey, ok := value.(string); ok {
				// Empty string means delete, non-empty means save
				if err := c.credStore.SetAPIKey(providerName, apiKey); err != nil {
					WriteMessageError(w, r, http.StatusInternalServerError, msg.New("Couldn't save {provider} API key: {detail}", "provider", providerName, "detail", err.Error()))
					return
				}
				if apiKey != "" {
					providersWithKeys = append(providersWithKeys, providerName)
				}
			}
		}
	}

	// Raw settings (rawSettings). A failed write is reported as a failed API
	// key is: the settings UI must not show a value as saved that is not.
	for _, s := range rawSettings {
		v, ok := req[s.credKey]
		if !ok {
			continue
		}
		stored, ok := s.storedValue(v)
		if !ok {
			continue
		}
		if err := c.credStore.SetRawKey(s.credKey, stored); err != nil {
			WriteMessageError(w, r, http.StatusInternalServerError, msg.New("Couldn't save config: {detail}", "detail", s.credKey+": "+err.Error()))
			return
		}
	}

	// Update model in project config if provided
	if modelValue, ok := req["model"]; ok {
		if model, ok := modelValue.(string); ok && model != "" {
			cfg, err := core.LoadConfig(c.projectPath())
			if err != nil {
				WriteMessageError(w, r, http.StatusInternalServerError, msg.New("Couldn't load config: {detail}", "detail", err.Error()))
				return
			}

			cfg.Model = model

			if err := cfg.Save(c.projectPath()); err != nil {
				WriteMessageError(w, r, http.StatusInternalServerError, msg.New("Couldn't save config: {detail}", "detail", err.Error()))
				return
			}
		}
	}

	response := map[string]any{
		"message": "Configuration updated successfully",
	}

	// If keys were added, include them in response so UI can auto-select
	if len(providersWithKeys) > 0 {
		response["providersWithKeys"] = providersWithKeys
	}

	c.fireCredsChanged()
	WriteJSON(w, r, 0, response)
}

// HandleGetPluginConfig returns the ids that are switched off for this project:
// the build's defaults plus the project's own entries, minus what it switched
// back on. Callers get that one resolved answer and never see the two stored
// lists, so nothing outside this file has to know how a default is countermanded.
func (c *ConfigAPI) HandleGetPluginConfig(w http.ResponseWriter, r *http.Request) {
	cfg, err := core.LoadConfig(c.projectPath())
	if err != nil {
		WriteMessageError(w, r, http.StatusInternalServerError, msg.New("Couldn't load config: {detail}", "detail", err.Error()))
		return
	}

	WriteJSON(w, r, 0, map[string]any{
		"disabled":    cfg.ResolvedDisabledPlugins(),
		"attribution": cfg.Plugins.Attribution,
	})
}

// HandleUpdatePluginConfig records the ids that should be switched off. The
// caller states the resolved set it wants; splitting that across the stored
// disabled/enabled lists is this server's job.
func (c *ConfigAPI) HandleUpdatePluginConfig(w http.ResponseWriter, r *http.Request) {
	req, ok := DecodeJSON[struct {
		Disabled    []string                          `json:"disabled"`
		Attribution map[string]core.PluginAttribution `json:"attribution"`
	}](w, r)
	if !ok {
		return
	}

	cfg, err := core.LoadConfig(c.projectPath())
	if err != nil {
		WriteMessageError(w, r, http.StatusInternalServerError, msg.New("Couldn't load config: {detail}", "detail", err.Error()))
		return
	}

	cfg.SetResolvedDisabledPlugins(req.Disabled)
	cfg.RememberPluginAttribution(req.Attribution)

	if err := cfg.Save(c.projectPath()); err != nil {
		WriteMessageError(w, r, http.StatusInternalServerError, msg.New("Couldn't save config: {detail}", "detail", err.Error()))
		return
	}

	c.firePluginsChanged()

	WriteSuccess(w, r, nil)
}

// HandleSetProviderEnabled switches a keyless or OAuth provider on or off.
// Keyless providers are off until enabled; OAuth providers are on until
// switched off (core.CredentialsStore.IsProviderSwitchedOff).
// POST /api/config/provider-enabled
// Body: { "provider": "claudecode", "enabled": true }
func (c *ConfigAPI) HandleSetProviderEnabled(w http.ResponseWriter, r *http.Request) {
	req, ok := DecodeJSON[struct {
		Provider string `json:"provider"`
		Enabled  bool   `json:"enabled"`
	}](w, r)
	if !ok {
		return
	}

	if req.Provider == "" {
		WriteMessageError(w, r, http.StatusBadRequest, msg.New("Provider name is required"))
		return
	}

	// Verify provider exists and has a switch: keyless or OAuth.
	info, found := provider.GetProviderInfo(req.Provider)
	if found && info.EffectiveAuthType() != provider.AuthTypeToggle && info.EffectiveAuthType() != provider.AuthTypeOAuthBearer {
		WriteMessageError(w, r, http.StatusBadRequest, msg.New("This provider cannot be enabled with a toggle"))
		return
	}

	if !found {
		WriteMessageError(w, r, http.StatusBadRequest, msg.New("Unknown provider"))
		return
	}

	if err := c.credStore.SetProviderEnabled(req.Provider, req.Enabled); err != nil {
		WriteMessageError(w, r, http.StatusInternalServerError, msg.New("Couldn't update provider: {detail}", "detail", err.Error()))
		return
	}

	c.fireCredsChanged()
	WriteSuccess(w, r, nil)
}
