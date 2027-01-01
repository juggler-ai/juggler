//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package ops

// CodedError is an operation failure a caller may need to tell apart from
// other failures without reading its prose. It is an error like any other: the
// operation fails, and the message is written for whoever reads the failure
// (usually the model). The code is the stable contract, and the detail carries
// any values the caller needs to act on the code.
//
// The ops API sends the code and detail beside the message
// (handlers.OperationResponse), and ops-api.js surfaces them on OpsError as
// `code` and `detail`. What a caller does with a code is its own business: an
// op says what went wrong, never how it should be shown.
type CodedError struct {
	Code   string
	Msg    string
	Detail map[string]any
}

func (e *CodedError) Error() string { return e.Msg }

// CodeNoProject is an operation refused because no project is open: every
// operation belongs to one (handlers.OpsAPI). A caller polling for something
// that is simply absent with no project — the git status card — reads it as
// that absence rather than as a failure.
const CodeNoProject = "NO_PROJECT"

// CodeSearchNotFound is an edit whose old_str matches nothing in the file. Its
// detail carries `path` and `contentHash` (the file's current bytes), so a
// caller can tell a stale read from a wrong old_str.
const CodeSearchNotFound = "SEARCH_NOT_FOUND"

// CodeFileChanged is a writeFile, editFile or editFileLines refused because
// the file's bytes no longer hash to the caller's expectedHash: something else
// wrote it since the caller read it. Its detail carries `path` and
// `contentHash` (the file's current bytes), so an editor can offer to reload
// or overwrite rather than report a failure.
const CodeFileChanged = "FILE_CHANGED"

// fileChangedError is the CodeFileChanged refusal of a mutation of path whose
// bytes now hash to currentHash.
func fileChangedError(path, currentHash, msg string) *CodedError {
	return &CodedError{
		Code:   CodeFileChanged,
		Msg:    msg,
		Detail: map[string]any{"path": path, "contentHash": currentHash},
	}
}
