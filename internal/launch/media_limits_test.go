package launch_test

import (
	"testing"

	"github.com/zeylos/blocknote-wopi/internal/launch"
)

func TestLaunchConfigCarriesTheMediaLimitsOfTheDocsEditor(t *testing.T) {
	cfg := launchFileConfig(t, "a.docs", launch.WithMediaLimits(52428800, 100663296))
	if cfg["maxMediaBytes"] != float64(52428800) || cfg["assetBudget"] != float64(100663296) {
		t.Errorf("docs config = %v, want maxMediaBytes and assetBudget", cfg)
	}
	for _, name := range []string{"a.md", "a.txt"} {
		cfg := launchFileConfig(t, name, launch.WithMediaLimits(52428800, 100663296))
		for _, key := range []string{"maxMediaBytes", "assetBudget"} {
			if _, present := cfg[key]; present {
				t.Errorf("%s: %s is present for another editor", name, key)
			}
		}
	}
}
