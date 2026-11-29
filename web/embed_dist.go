//go:build webdist

// Package web embeds the frontend files into the Go binary.
package web

import (
	"embed"
	"io/fs"
)

//go:embed all:dist
var dist embed.FS

// StaticFS returns the embedded frontend files, rooted at their directory.
func StaticFS() fs.FS {
	sub, err := fs.Sub(dist, "dist")
	if err != nil {
		panic(err)
	}
	return sub
}
