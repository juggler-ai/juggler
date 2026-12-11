# ─────────────────────────────────────────────────────────────────────────────
# tool-versions.mk — the pinned versions of the Go lint tools, and the deadcode
# seam list, said once.
#
# Included by this repo's own Makefile (`include mk/tool-versions.mk`). Another
# Makefile that builds on this module may include it too, unmodified, so that it
# lints its own Go with exactly these tools; it defines variables only, no
# targets, and depends on nothing defined before it.
#
# scripts/ensure-go-tool installs and checks the binaries against these pins;
# never install either tool by hand, or the pin drifts.
# ─────────────────────────────────────────────────────────────────────────────

# golangci-lint, the same version the CI workflow installs, so local and CI runs
# see the same rule set and the same false-positive surface.
GOLANGCI_LINT_VERSION := v2.14.0

# deadcode, a golang.org/x/tools release (the tool is versioned with the module).
DEADCODE_VERSION := v0.53.0

# DEADCODE_SEAMS: exported registration seams of the server whose only callers
# are mains in another module, which embeds this one and registers into them
# before app.Run. deadcode sees only this module's mains, so in lint-deadcode's
# mains and release passes they are provably wrong, and they alone are dropped
# from those passes' output, by file and name. An entry the release pass no
# longer reports fails the target, so the list cannot outlive the code it names.
# Each entry is file:func, the file relative to this module's root.
#   - tunnel.RegisterMode: adds a WAN tunnel mode (a build that registers
#     none has no WAN feature).
#   - tunnel.RegisterLANAnnouncer: adds a third party that lists this server
#     to browsers on its network (a build that registers none is never
#     findable that way, and shows no switch for it).
#   - webui.RegisterCatalogFS: adds a UI-message catalogue for Go code outside
#     this module; updateCatalogSources is reached only through it.
#   - claudecode.ConfigDirs, claudecode.JugglerSessionUUIDs and
#     openaicodex.CodexHomes: where the CLIs keep the user's own transcripts,
#     and which of them Juggler wrote, for a reader of those outside this
#     module.
#   - core.ProjectImportRecords: which transcripts a project has imported,
#     read from disk without opening a session, for an importer outside this
#     module.
#   - core.ProjectConversationFolders: every conversation folder of a project,
#     read from disk without opening a session, for a reader outside this
#     module (ProjectImportRecords is its only caller here).
DEADCODE_SEAMS := \
	cmd/juggler/tunnel/tunnel.go:RegisterMode \
	cmd/juggler/tunnel/lan_announcer.go:RegisterLANAnnouncer \
	cmd/juggler/webui/webui.go:RegisterCatalogFS \
	cmd/juggler/webui/webui.go:updateCatalogSources \
	cmd/juggler/providers/claudecode/transcripts.go:ConfigDirs \
	cmd/juggler/providers/claudecode/transcripts.go:JugglerSessionUUIDs \
	cmd/juggler/providers/openaicodex/transcripts.go:CodexHomes \
	cmd/juggler/core/conv_import.go:ProjectImportRecords \
	cmd/juggler/core/project_conversations.go:ProjectConversationFolders
