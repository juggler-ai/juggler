//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package audit

import (
	"encoding/json"
	"os"
	"slices"
	"sort"
	"strings"
	"testing"

	"juggler/cmd/juggler/providers/provider"
)

// imageInputDisagreements records the catalogued models whose image handling
// differs from models.dev's on purpose, keyed "provider/model", each with the
// reason ours is right. Anything not listed here that disagrees fails
// TestImageInputAgainstModelsDev.
var imageInputDisagreements = map[string]string{}

// TestImageInputAgainstModelsDev compares, for every catalogued model of a
// provider that withholds images by rule (ProviderInfo.ImagesWithheld — the
// decision its converters act on, not a label), whether we send it images with
// whether models.dev says it takes them.
//
// Both directions fail. Withholding images from a model that takes them is the
// silent one: the image is stripped, the model is told it was not sent, and
// the user's only symptom is a model that says it cannot see. Sending images to
// a model that does not take them is a 400 on every turn the image stays in the
// history. A hand-kept rule falls behind in the first direction each time a
// vendor ships a multimodal model whose name the rule did not anticipate.
//
// imageInputDisagreements records the differences that are decisions. Opt-in,
// like TestModelsDevDrift: it reads the catalogue named by JUGGLER_MODELSDEV_API,
// and `make models-sync` writes no snapshot until it passes.
func TestImageInputAgainstModelsDev(t *testing.T) {
	path := os.Getenv("JUGGLER_MODELSDEV_API")
	if path == "" {
		t.Skip("set JUGGLER_MODELSDEV_API to a models.dev api.json (`make models-sync` does) to audit image input against it")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var upstream map[string]struct {
		Models map[string]struct {
			Modalities struct {
				Input []string `json:"input"`
			} `json:"modalities"`
		} `json:"models"`
	}
	if err := json.Unmarshal(raw, &upstream); err != nil {
		t.Fatalf("decoding %s: %v", path, err)
	}

	registerCatalogProviders()
	infos := map[string]provider.ProviderInfo{}
	for _, info := range provider.ListProviderInfos() {
		infos[info.Name] = info
	}

	names := make([]string, 0, len(modelsDevIDs))
	for name := range modelsDevIDs {
		names = append(names, name)
	}
	sort.Strings(names)
	checked := 0
	for _, name := range names {
		devID := modelsDevIDs[name]
		t.Run(name, func(t *testing.T) {
			info, ok := infos[name]
			if !ok {
				t.Fatalf("no built-in provider %q is registered; update modelsDevIDs", name)
			}
			if info.ImagesWithheld == nil {
				t.Skipf("%s never withholds images", name)
			}
			dev, ok := upstream[devID]
			if !ok {
				t.Fatalf("models.dev has no provider %q any more; update modelsDevIDs", devID)
			}
			folded := make(map[string]string, len(dev.Models))
			for id := range dev.Models {
				folded[strings.ToLower(id)] = id
			}
			ids := make([]string, 0, len(info.ModelContextWindows))
			for id := range info.ModelContextWindows {
				ids = append(ids, id)
			}
			sort.Strings(ids)

			for _, id := range ids {
				devModelID, listed := folded[strings.ToLower(id)]
				if !listed {
					continue
				}
				checked++
				key := name + "/" + id
				withheld := info.WithholdsImages(id)
				takes := slices.Contains(dev.Models[devModelID].Modalities.Input, "image")
				if withheld != takes {
					continue
				}
				if reason, decided := imageInputDisagreements[key]; decided {
					t.Logf("%s: differs from models.dev on purpose: %s", key, reason)
					continue
				}
				if withheld {
					t.Errorf("%s: images are withheld, but models.dev says it takes %v — the user's image is stripped and the model says it cannot see; fix the provider's modality rule, or record why ours is right in imageInputDisagreements",
						key, dev.Models[devModelID].Modalities.Input)
				} else {
					t.Errorf("%s: images are sent, but models.dev says it takes only %v — the provider rejects the request; fix the provider's modality rule, or record why ours is right in imageInputDisagreements",
						key, dev.Models[devModelID].Modalities.Input)
				}
			}
		})
	}
	if checked == 0 {
		t.Fatal("no image input was checked — either no provider withholds images, or none of their catalogued models are on models.dev")
	}
	t.Logf("checked the image input of %d catalogued models", checked)
}
