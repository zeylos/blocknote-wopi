package docsfile

import "errors"

// Codec is the seam between the server and the format. The file API unpacks the
// host file with it, and the room packs the host file with it.
type Codec struct {
	maxDocs     int64
	maxDocument int64
	maxImage    int64
	maxMedia    int64
	maxPixels   int64
}

const (
	// MaxEntries is the largest count of entries that Read accepts.
	MaxEntries = 10000
	// documentReserve is the room for document.json in the byte budget of the assets.
	documentReserve = 4 << 20
)

// NewCodec builds a Codec. maxDocs limits the host file and the sum of the assets,
// maxDocument limits document.json, maxImage limits the size of one uploaded image in bytes,
// and maxPixels limits the pixel count of each image. A value of maxPixels that is not
// positive means DefaultMaxImagePixels.
func NewCodec(maxDocs, maxDocument, maxImage, maxPixels int64) *Codec {
	return &Codec{maxDocs: maxDocs, maxDocument: maxDocument, maxImage: maxImage, maxPixels: maxPixels}
}

// WithMediaLimit sets the largest size of one uploaded media or file asset. Without it, the limit is the image limit.
func (c *Codec) WithMediaLimit(n int64) *Codec {
	c.maxMedia = n
	return c
}

// InspectImage finds the type of an image from its header and checks its pixel size.
// It returns ErrImageType or ErrImageDimensions.
func (c *Codec) InspectImage(data []byte) (ImageType, error) { return Inspect(data, c.maxPixels) }

func (c *Codec) limits() Limits {
	return Limits{MaxEntries: MaxEntries, MaxDocumentBytes: c.maxDocument, MaxTotalBytes: c.maxDocs, MaxImagePixels: c.maxPixels}
}

// HostLimit is the largest size of the host file.
func (c *Codec) HostLimit() int64 { return c.maxDocs }

// ImageLimit is the largest size of one uploaded image.
func (c *Codec) ImageLimit() int64 { return c.maxImage }

// MediaLimit is the largest size of one uploaded media or file asset.
func (c *Codec) MediaLimit() int64 {
	if c.maxMedia > 0 {
		return c.maxMedia
	}
	return c.maxImage
}

// AssetBudget is the largest sum of the sizes of the assets of one room.
func (c *Codec) AssetBudget() int64 { return AssetBudgetOf(c.maxDocs) }

// AssetBudgetOf is the asset budget for a host file limit of maxDocs bytes.
func AssetBudgetOf(maxDocs int64) int64 {
	return maxDocs - min(documentReserve, maxDocs/4)
}

// Unpack reads the host file. A host file of zero bytes is a new document: it
// gives an empty document and no asset. The error is an *Error.
func (c *Codec) Unpack(host []byte) (document []byte, assets []Asset, err error) {
	if len(host) == 0 {
		return []byte{}, nil, nil
	}
	doc, err := Read(host, c.limits())
	if err != nil {
		return nil, nil, err
	}
	return doc.JSON, doc.Assets, nil
}

// ErrStoreNotLoaded is the error of Pack for a store that is not loaded.
// A pack from such a store could lack the images of the host file.
var ErrStoreNotLoaded = errors.New("docsfile: the asset store is not loaded")

// CheckDocument tells if document is a document.json that the reader accepts.
func (c *Codec) CheckDocument(document []byte) error { return CheckDocument(document) }

// Pack builds the host file from document.json and the assets of the store that
// the text of document.json names. missing holds the identifiers that the text
// names and the store lacks. Pack returns ErrStoreNotLoaded when the store is not
// loaded, and an *Error when the document or the archive is not acceptable.
func (c *Codec) Pack(document []byte, store *Store) (archive []byte, missing []string, err error) {
	if err := CheckDocument(document); err != nil {
		return nil, nil, err
	}
	var assets []Asset
	if store != nil {
		var ok bool
		if assets, missing, ok = store.Select(Referenced(document)); !ok {
			return nil, nil, ErrStoreNotLoaded
		}
	}
	archive, err = Write(document, assets, c.limits())
	return archive, missing, err
}
