package editors_test

import (
	"slices"
	"testing"

	"github.com/zeylos/blocknote-wopi/internal/editors"
)

func TestForFileName(t *testing.T) {
	tests := []struct {
		name   string
		editor string
		ok     bool
	}{
		{"a.md", "md", true},
		{"A.MD", "md", true},
		{"notes.v2.txt", "txt", true},
		{"x.docs", "docs", true},
		{"a.pdf", "", false},
		{"README", "", false},
		{"md", "", false},
		{".md", "md", true},
		{"a.", "", false},
		{"", "", false},
	}
	for _, tt := range tests {
		editor, ok := editors.ForFileName(tt.name)
		if editor != tt.editor || ok != tt.ok {
			t.Errorf("ForFileName(%q) = %q, %v; want %q, %v", tt.name, editor, ok, tt.editor, tt.ok)
		}
	}
}

func TestEveryExtensionHasASchema(t *testing.T) {
	schemas := editors.Schemas()
	for _, ext := range editors.Extensions() {
		editor, _ := editors.ForExtension(ext)
		if schemas[editor] == 0 {
			t.Errorf("extension %q: editor %q has no schema", ext, editor)
		}
	}
	if !slices.Contains(editors.Extensions(), "md") {
		t.Error("Extensions() lacks md")
	}
	if !slices.IsSorted(editors.Extensions()) {
		t.Errorf("Extensions() = %v, want a sorted list", editors.Extensions())
	}
	schemas["md"] = 99
	if editors.Schemas()["md"] == 99 {
		t.Error("Schemas() returns the internal map")
	}
}
