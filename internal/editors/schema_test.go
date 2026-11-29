package editors_test

import (
	"testing"

	"github.com/zeylos/blocknote-wopi/internal/editors"
)

func TestDocsJoinsWithSchema1(t *testing.T) {
	if got := editors.Schemas()[editors.Docs]; got != 1 {
		t.Errorf("maximum schema of docs = %d, want 1", got)
	}
}
