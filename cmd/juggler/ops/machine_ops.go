//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package ops

import (
	"context"
	"fmt"

	"juggler/internal/machinestat"
)

// MachineOperations describe the machine the server runs on — which, for a
// window on another computer, is the remote one. Read-only, and nothing in it
// needs a permission (package machinestat).
type MachineOperations struct {
	scope PathScope
}

// NewMachineOperations creates the handler.
func NewMachineOperations(scope PathScope) *MachineOperations {
	return &MachineOperations{scope: scope}
}

// Execute dispatches:
//
//	status    what the machine is and how busy it is, with the disk figures
//	          for the volume the working directory is on
func (o *MachineOperations) Execute(_ context.Context, operation string, _ map[string]any) (any, error) {
	switch operation {
	case "status":
		return machinestat.Default.Read(o.scope.Root()), nil
	default:
		return nil, fmt.Errorf("unknown operation: %s", operation)
	}
}
