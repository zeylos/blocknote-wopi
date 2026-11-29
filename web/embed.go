//go:build !webdist

// Package web embeds the frontend files into the Go binary.
//
// The default build embeds the committed placeholder in static/, so that Go
// tests need no frontend build. The webdist tag embeds the Vite output in
// dist/ instead. See README.md.
package web

import (
	"embed"
	"io/fs"
)

//go:embed static
var static embed.FS

// StaticFS returns the embedded frontend files, rooted at their directory.
func StaticFS() fs.FS {
	sub, err := fs.Sub(static, "static")
	if err != nil {
		panic(err)
	}
	return sub
}
