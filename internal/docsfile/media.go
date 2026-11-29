package docsfile

import (
	"bytes"
	"errors"
)

// ErrMediaType means that the bytes are not an audio or video type that the format accepts.
var ErrMediaType = errors.New("docsfile: the bytes are not an accepted audio or video type")

// Class is the group of an asset. The extension of the entry gives the class.
type Class int

// The classes of an asset.
const (
	ClassImage Class = iota + 1
	ClassMedia
	ClassFile
)

var (
	typeMP4  = ImageType{"mp4", "video/mp4"}
	typeM4A  = ImageType{"m4a", "audio/mp4"}
	typeWebM = ImageType{"webm", "video/webm"}
	typeOgg  = ImageType{"ogg", "audio/ogg"}
	typeMP3  = ImageType{"mp3", "audio/mpeg"}
	typeWAV  = ImageType{"wav", "audio/wav"}
	typeFLAC = ImageType{"flac", "audio/flac"}

	// TypeFile is the type of each asset that is not an image or a media file.
	TypeFile = ImageType{"bin", "application/octet-stream"}
)

var mediaTypes = []ImageType{typeMP4, typeM4A, typeWebM, typeOgg, typeMP3, typeWAV, typeFLAC}

// mp4VideoBrands are the major brands of an MP4 file that a browser plays as video.
// The page uses the same list.
var mp4VideoBrands = []string{"isom", "iso2", "iso3", "iso4", "iso5", "iso6", "mp41", "mp42", "avc1", "M4V ", "dash", "mmp4", "f4v "}

// AssetTypeForExt returns the type and the class of the extension of an asset name.
func AssetTypeForExt(ext string) (ImageType, Class, bool) {
	if t, ok := TypeForExt(ext); ok {
		return t, ClassImage, true
	}
	for _, t := range mediaTypes {
		if t.Ext == ext {
			return t, ClassMedia, true
		}
	}
	if ext == TypeFile.Ext {
		return TypeFile, ClassFile, true
	}
	return ImageType{}, 0, false
}

// SniffMedia finds the audio or video type from the first bytes of data. It never trusts a declared type.
func SniffMedia(data []byte) (ImageType, bool) {
	switch {
	case len(data) >= 12 && string(data[4:8]) == "ftyp":
		return sniffBrand(string(data[8:12]))
	case bytes.HasPrefix(data, []byte{0x1A, 0x45, 0xDF, 0xA3}):
		return typeWebM, bytes.Contains(data[:min(len(data), 64)], []byte("webm"))
	case bytes.HasPrefix(data, []byte("OggS")):
		return typeOgg, true
	case bytes.HasPrefix(data, []byte("ID3")) || mpegFrame(data):
		return typeMP3, true
	case len(data) >= 12 && string(data[:4]) == "RIFF" && string(data[8:12]) == "WAVE":
		return typeWAV, true
	case bytes.HasPrefix(data, []byte("fLaC")):
		return typeFLAC, true
	}
	return ImageType{}, false
}

func sniffBrand(brand string) (ImageType, bool) {
	if brand == "M4A " || brand == "M4B " {
		return typeM4A, true
	}
	for _, b := range mp4VideoBrands {
		if b == brand {
			return typeMP4, true
		}
	}
	return ImageType{}, false
}

// mpegFrame tells if data starts with a valid header of an MPEG audio frame of layer III.
func mpegFrame(data []byte) bool {
	if len(data) < 4 || data[0] != 0xFF || data[1]&0xE0 != 0xE0 {
		return false
	}
	version, layer := (data[1]>>3)&3, (data[1]>>1)&3
	bitrate, rate := data[2]>>4, (data[2]>>2)&3
	return version != 1 && layer == 1 && bitrate != 0 && bitrate != 15 && rate != 3
}

// Kind is the value of the query parameter kind of an upload.
type Kind string

// The kinds of an upload.
const (
	KindImage Kind = "image"
	KindMedia Kind = "media"
	KindFile  Kind = "file"
)

// ParseKind reads the kind of an upload. An empty value is KindImage, for old pages.
func ParseKind(s string) (Kind, bool) {
	switch Kind(s) {
	case "", KindImage:
		return KindImage, true
	case KindMedia, KindFile:
		return Kind(s), true
	}
	return "", false
}

// ClassifyUpload finds the type of an uploaded body from its bytes only. KindImage needs an image
// (ErrImageType or ErrImageDimensions), and KindMedia needs a media type (ErrMediaType). KindFile
// takes each class: an image that passes the image checks and the image limit is an image, a media
// type is media, and all other bytes are a file.
func (c *Codec) ClassifyUpload(data []byte, kind Kind) (ImageType, error) {
	switch kind {
	case KindImage:
		return c.InspectImage(data)
	case KindMedia:
		if t, ok := SniffMedia(data); ok {
			return t, nil
		}
		return ImageType{}, ErrMediaType
	}
	if int64(len(data)) <= c.maxImage {
		if t, err := c.InspectImage(data); err == nil {
			return t, nil
		}
	}
	if t, ok := SniffMedia(data); ok {
		return t, nil
	}
	return TypeFile, nil
}
