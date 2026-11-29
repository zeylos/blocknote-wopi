package docsfile

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
)

// IDLen is the length of an asset identifier in characters.
const IDLen = 32

// ImageType describes one image type that the format accepts.
type ImageType struct {
	Ext  string
	Type string
}

var (
	typePNG  = ImageType{"png", "image/png"}
	typeJPEG = ImageType{"jpg", "image/jpeg"}
	typeGIF  = ImageType{"gif", "image/gif"}
	typeWebP = ImageType{"webp", "image/webp"}
)

// TypeForExt returns the image type of the extension of an asset name.
func TypeForExt(ext string) (ImageType, bool) {
	for _, t := range []ImageType{typePNG, typeJPEG, typeGIF, typeWebP} {
		if t.Ext == ext {
			return t, true
		}
	}
	return ImageType{}, false
}

// AssetID returns the identifier of the bytes of an asset: the first 32 lower-case
// hexadecimal characters of their SHA-256.
func AssetID(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])[:IDLen]
}

// ValidID tells if s is an asset identifier.
func ValidID(s string) bool {
	return validIDBytes([]byte(s))
}

func validIDBytes(s []byte) bool {
	if len(s) != IDLen {
		return false
	}
	for _, c := range s {
		if !isHex(c) {
			return false
		}
	}
	return true
}

func isHex(c byte) bool { return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') }

// Sniff finds the image type from the first bytes of data. It never trusts a
// declared type. It does not read the dimensions: Inspect does.
func Sniff(data []byte) (ImageType, bool) {
	switch {
	case len(data) >= 33 && bytes.HasPrefix(data, []byte("\x89PNG\r\n\x1a\n")) && string(data[12:16]) == "IHDR":
		return typePNG, true
	case len(data) >= 4 && data[0] == 0xFF && data[1] == 0xD8 && data[2] == 0xFF:
		return typeJPEG, true
	case bytes.HasPrefix(data, []byte("GIF87a")) || bytes.HasPrefix(data, []byte("GIF89a")):
		return typeGIF, true
	case len(data) >= 12 && string(data[:4]) == "RIFF" && string(data[8:12]) == "WEBP":
		return typeWebP, true
	}
	return ImageType{}, false
}
