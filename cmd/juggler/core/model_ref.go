//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package core

// ModelRef points to a concrete (provider, model) pair.
// An empty Provider or Model means no model is resolvable.
type ModelRef struct {
	Provider string `json:"provider"`
	Model    string `json:"model"`
	// Thinking is the optional thinking/reasoning-effort level, named in the
	// provider's own vocabulary; empty ⇒ the model's default level.
	// Old persisted files without the field load as empty — no migration.
	Thinking string `json:"thinking,omitempty"`
	// ServiceTier is the optional serving class, named by the id the model
	// advertised (e.g. "priority"); empty ⇒ standard serving. Loads as empty
	// from files written before it existed — no migration.
	ServiceTier string `json:"serviceTier,omitempty"`
}

// ResolvedModel is the model a spec an agent passed ("advanced", a model the
// user named) resolved to, and — when that model is only a stand-in for what
// was asked — the sentence that tells the agent so.
type ResolvedModel struct {
	ModelRef
	// Fallback is empty when the model is what the spec asked for. Otherwise
	// it says so, in English written for the model that asked: "the advanced
	// model openai/gpt-6.2-astra is not available, staying on
	// copilot/claude-opus-4.8".
	Fallback string `json:"fallback,omitempty"`
}

// Choice is how the model that asked is told what it got: the spec it passed,
// then the model, or the fallback that stood in for it.
func (r ResolvedModel) Choice(spec string) string {
	if r.Fallback != "" {
		return spec + ": " + r.Fallback
	}
	return spec + ": " + r.Provider + "/" + r.Model
}
