// Package editors maps a file extension to the editor of the file. The editor
// name is the name that the relay accepts in JOIN (docs/PROTOCOL.md section 12).
package editors

import (
	"maps"
	"path"
	"slices"
	"strings"
)

// Docs is the name of the editor of the .docs file, which holds an archive.
const Docs = "docs"

// byExtension maps a lower case extension, with no dot, to an editor name.
// More than one extension can map to the same editor.
var byExtension = map[string]string{
	"md":   "md",
	"txt":  "txt",
	"docs": Docs,
}

// schemas holds the maximum schema of each editor.
var schemas = map[string]uint64{
	"md":   1,
	"txt":  1,
	"docs": 1,
}

// ForExtension returns the editor of an extension with no dot. It ignores case.
func ForExtension(ext string) (string, bool) {
	editor, ok := byExtension[strings.ToLower(ext)]
	return editor, ok
}

// ForFileName returns the editor of a file name, from the part after the last dot.
func ForFileName(name string) (string, bool) {
	return ForExtension(strings.TrimPrefix(path.Ext(name), "."))
}

// Schemas returns a copy of the maximum schema of each editor.
func Schemas() map[string]uint64 {
	return maps.Clone(schemas)
}

// Extensions returns the known extensions, sorted.
func Extensions() []string {
	return slices.Sorted(maps.Keys(byExtension))
}
