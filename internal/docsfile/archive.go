// Package docsfile reads and writes the .docs file: a ZIP archive that holds
// info.json, document.json, and the images of the document as assets. It also
// holds the asset store of a room and the codec that the server wires for the
// editor docs. docs/PROTOCOL.md describes the layout.
package docsfile

import (
	"archive/zip"
	"bytes"
	"compress/flate"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"math"
	"slices"
	"strconv"
	"strings"
)

// Names and versions of the format.
const (
	InfoName     = "info.json"
	DocumentName = "document.json"
	AssetDir     = "assets/"
	Generator    = "blocknote-wopi"
	// ArchiveFormat is the value of "format" of info.json that Write gives. Read refuses a higher value.
	ArchiveFormat = 1
	// DocumentFormat is the only value of "format" of document.json.
	DocumentFormat = 1
	// AssetRef is the prefix of the text with which a block of document.json names an asset.
	AssetRef = "asset:"

	maxInfoBytes = 64 << 10

	// dirBudgetBase covers the search of the end record, and dirBudgetPerEntry
	// is the room for one central entry: a header of 46 bytes and a name.
	dirBudgetBase     = 80 << 10
	dirBudgetPerEntry = 256
)

// sizeBudget is the rule for the unpacked size of an archive. Read and Write both use it,
// so that a file that Write makes is never above the limit that Read applies.
type sizeBudget struct{ limit, used int64 }

func (b *sizeBudget) take(n int64) error {
	if n < 0 || n > b.limit-b.used {
		return tooLarge("the unpacked archive is larger than the limit")
	}
	b.used += n
	return nil
}

// UniformLimits returns Limits with the same size n for document.json and for the sum of the entries.
func UniformLimits(n int64) Limits {
	return Limits{MaxEntries: MaxEntries, MaxDocumentBytes: n, MaxTotalBytes: n}
}

var errDirBudget = errors.New("docsfile: the central directory is above its budget")

// budgetReaderAt fails when the reads pass a budget in bytes.
type budgetReaderAt struct {
	r    io.ReaderAt
	left int64
}

func (b *budgetReaderAt) ReadAt(p []byte, off int64) (int, error) {
	if int64(len(p)) > b.left {
		return 0, errDirBudget
	}
	b.left -= int64(len(p))
	return b.r.ReadAt(p, off)
}

// Limits bounds what Read accepts from an archive.
type Limits struct {
	// MaxEntries is the largest count of entries in the archive.
	MaxEntries int
	// MaxDocumentBytes is the largest unpacked size of document.json.
	MaxDocumentBytes int64
	// MaxTotalBytes is the largest unpacked sum of all entries.
	MaxTotalBytes int64
	// MaxImagePixels is the largest count of pixels of one asset. Zero means DefaultMaxImagePixels.
	MaxImagePixels int64
}

// Asset is one image of a document. Data is never changed after the asset is created.
// A kept asset is an entry of the file that the present rules refuse to serve: it has no
// Type, the store never serves it, and Write copies it back with its name and bytes unchanged.
type Asset struct {
	ID   string
	Ext  string
	Type string
	Data []byte
	Kept bool
}

// Document is the content of a .docs file.
type Document struct {
	// Format and Schema come from info.json. Schema is zero when info.json has none.
	Format int
	Schema int64
	// JSON is the text of document.json.
	JSON   []byte
	Assets []Asset
}

type entryKind int

const (
	kindInfo entryKind = iota + 1
	kindDocument
	kindAsset
)

// legacySVGExt is the name extension svg, which the format does not allow for an asset. The reader
// still finds such an entry, so that it counts the entry as dropped.
const legacySVGExt = "svg"

// classify finds the kind of an entry from its name. A name that the format does
// not know has the kind 0, and Read ignores it.
func classify(name string) (kind entryKind, id, ext string) {
	switch name {
	case InfoName:
		return kindInfo, "", ""
	case DocumentName:
		return kindDocument, "", ""
	}
	rest, ok := strings.CutPrefix(name, AssetDir)
	if !ok || len(rest) <= IDLen+1 || rest[IDLen] != '.' {
		return 0, "", ""
	}
	id, ext = rest[:IDLen], rest[IDLen+1:]
	if _, _, ok := AssetTypeForExt(ext); (!ok && ext != legacySVGExt) || !ValidID(id) {
		return 0, "", ""
	}
	return kindAsset, id, ext
}

// Read unpacks an archive. It returns an *Error with the code CodeInvalid,
// CodeNewer, or CodeTooLarge when the archive is not acceptable. It never uses a
// name of the archive as a path.
func Read(archive []byte, lim Limits) (Document, error) {
	zr, err := openArchive(archive, lim)
	if err != nil {
		return Document{}, err
	}
	if err := checkDeclaredSizes(zr, lim); err != nil {
		return Document{}, err
	}
	infoFile, docFile, assetFiles, err := selectEntries(zr)
	if err != nil {
		return Document{}, err
	}

	var doc Document
	total := &sizeBudget{limit: lim.MaxTotalBytes}
	infoBytes, err := readEntry(infoFile, maxInfoBytes, total)
	if err != nil {
		return Document{}, err
	}
	if doc.Format, doc.Schema, err = parseInfo(infoBytes); err != nil {
		return Document{}, err
	}
	if docFile == nil {
		return Document{}, invalid("the archive has no " + DocumentName)
	}
	if doc.JSON, err = readEntry(docFile, lim.MaxDocumentBytes, total); err != nil {
		return Document{}, err
	}
	if !json.Valid(doc.JSON) {
		return Document{}, invalid(DocumentName + " is not JSON")
	}
	if doc.Assets, err = readAssets(assetFiles, lim, total); err != nil {
		return Document{}, err
	}
	return doc, nil
}

func openArchive(archive []byte, lim Limits) (*zip.Reader, error) {
	// archive/zip builds one File for each central entry before it returns, so the
	// bytes that it reads for the directory are the bound of its memory.
	budget := &budgetReaderAt{r: bytes.NewReader(archive), left: dirBudgetBase + int64(lim.MaxEntries)*dirBudgetPerEntry}
	zr, err := zip.NewReader(budget, int64(len(archive)))
	if errors.Is(err, errDirBudget) {
		return nil, tooLarge("the central directory of the archive is too large")
	}
	if err != nil {
		return nil, invalid("the file is not a ZIP archive")
	}
	budget.left = math.MaxInt64
	if len(zr.File) > lim.MaxEntries {
		return nil, tooLarge("the archive has too many entries")
	}
	return zr, nil
}

func checkDeclaredSizes(zr *zip.Reader, lim Limits) error {
	declared := sizeBudget{limit: lim.MaxTotalBytes}
	for _, f := range zr.File {
		if f.UncompressedSize64 > uint64(lim.MaxTotalBytes) {
			return tooLarge("an entry is larger than the limit")
		}
		if err := declared.take(int64(f.UncompressedSize64)); err != nil {
			return err
		}
	}
	return nil
}

func selectEntries(zr *zip.Reader) (infoFile, docFile *zip.File, assetFiles map[string]*zip.File, err error) {
	assetFiles = map[string]*zip.File{}
	seen := map[string]bool{}
	for _, f := range zr.File {
		kind, id, _ := classify(f.Name)
		if kind == 0 || !f.Mode().IsRegular() {
			continue
		}
		if seen[f.Name] {
			return nil, nil, nil, invalid("the archive has the entry " + strconv.Quote(f.Name) + " twice")
		}
		seen[f.Name] = true
		switch kind {
		case kindInfo:
			infoFile = f
		case kindDocument:
			docFile = f
		case kindAsset:
			if assetFiles[id] != nil {
				return nil, nil, nil, invalid("the archive has the asset " + id + " twice")
			}
			assetFiles[id] = f
		}
	}
	if infoFile == nil {
		return nil, nil, nil, invalid("the archive has no " + InfoName)
	}
	return infoFile, docFile, assetFiles, nil
}

func readAssets(assetFiles map[string]*zip.File, lim Limits, total *sizeBudget) ([]Asset, error) {
	var assets []Asset
	dropped, keptCount := 0, 0
	defer func() {
		if dropped > 0 {
			slog.Warn("docsfile: dropped assets that do not match their identifier", "count", dropped)
		}
		if keptCount > maxKeptLogs {
			slog.Warn("docsfile: more assets are kept and never served", "count", keptCount-maxKeptLogs)
		}
	}()
	for _, id := range slices.Sorted(maps.Keys(assetFiles)) {
		f := assetFiles[id]
		data, err := readEntry(f, lim.MaxTotalBytes, total)
		if err != nil {
			return nil, err
		}
		if AssetID(data) != id {
			dropped++
			continue
		}
		_, ext, _ := strings.Cut(strings.TrimPrefix(f.Name, AssetDir), ".")
		typ, err := checkEntry(data, ext, lim.MaxImagePixels)
		if err != nil {
			if keptCount++; keptCount <= maxKeptLogs {
				slog.Warn("docsfile: an asset is kept in the file and never served", "asset", id, "reason", keptReason(err))
			}
			assets = append(assets, Asset{ID: id, Ext: ext, Data: data, Kept: true})
			continue
		}
		assets = append(assets, Asset{ID: id, Ext: typ.Ext, Type: typ.Type, Data: data})
	}
	return assets, nil
}

func keptReason(err error) string {
	switch {
	case errors.Is(err, ErrImageDimensions):
		return "pixel limits"
	case errors.Is(err, ErrMediaType):
		return "media type"
	}
	return "image type"
}

// checkEntry checks the bytes of an asset entry against the class that its extension gives. A file
// entry takes any bytes. The legacy svg extension has no type, so Inspect refuses it.
func checkEntry(data []byte, ext string, maxPixels int64) (ImageType, error) {
	typ, class, known := AssetTypeForExt(ext)
	switch {
	case known && class == ClassFile:
		return typ, nil
	case known && class == ClassMedia:
		if sniffed, ok := SniffMedia(data); ok && sniffed.Ext == ext {
			return sniffed, nil
		}
		return ImageType{}, ErrMediaType
	}
	return Inspect(data, maxPixels)
}

// maxKeptLogs bounds the warnings of one Read about kept assets.
const maxKeptLogs = 20

// readEntry reads one entry and checks the real size against the declared size,
// the limit of the entry, and the budget of the whole archive.
func readEntry(f *zip.File, limit int64, total *sizeBudget) ([]byte, error) {
	declared := f.UncompressedSize64
	if declared > uint64(limit) {
		return nil, tooLarge("the entry " + strconv.Quote(f.Name) + " is larger than the limit")
	}
	rc, err := f.Open()
	if err != nil {
		return nil, invalid("the entry " + strconv.Quote(f.Name) + " cannot be read")
	}
	defer rc.Close()
	data, err := io.ReadAll(io.LimitReader(rc, int64(declared)+1))
	if err != nil {
		return nil, invalid("the entry " + strconv.Quote(f.Name) + " is damaged")
	}
	if uint64(len(data)) != declared {
		return nil, invalid("the size of the entry " + strconv.Quote(f.Name) + " differs from its header")
	}
	if err := total.take(int64(len(data))); err != nil {
		return nil, err
	}
	return data, nil
}

// parseInfo reads info.json. A format above ArchiveFormat gives CodeNewer.
func parseInfo(data []byte) (format int, schema int64, err error) {
	var raw struct {
		Format json.RawMessage `json:"format"`
		Schema json.RawMessage `json:"schema"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return 0, 0, invalid(InfoName + " is not a JSON object")
	}
	f, err := strconv.ParseInt(string(raw.Format), 10, 32)
	if err != nil || f < 1 {
		return 0, 0, invalid(InfoName + " has no valid format")
	}
	if f > ArchiveFormat {
		return 0, 0, newer("the file has the format " + strconv.FormatInt(f, 10))
	}
	if len(raw.Schema) > 0 {
		if schema, err = strconv.ParseInt(string(raw.Schema), 10, 64); err != nil || schema < 0 {
			return 0, 0, invalid(InfoName + " has no valid schema")
		}
	}
	return int(f), schema, nil
}

// CheckDocument tells if document is a document.json that Read accepts: JSON whose
// top level has "format" 1 and, when present, a "schema" that is a non-negative
// integer. It does not walk the blocks. The error is an *Error.
func CheckDocument(document []byte) error {
	_, _, err := envelope(document)
	return err
}

// maxTopLevelKeys is the largest count of keys that the top level of document.json can have.
const maxTopLevelKeys = 64

// envelope reads the format and the schema from the top level of document.json. It matches the
// keys with exact case, as JSON.parse does, and it refuses a top level that repeats a key, so the
// page and the server see the same value. It walks the top level with a scan of the bytes, with no
// recursion, and skips each value.
func envelope(document []byte) (format int, schema *int64, err error) {
	if !json.Valid(document) {
		return 0, nil, invalid(DocumentName + " is not JSON")
	}
	rawFormat, rawSchema, err := scanTopLevel(document)
	if err != nil {
		return 0, nil, err
	}
	f, perr := strconv.ParseInt(string(rawFormat), 10, 32)
	if perr != nil || f < 1 {
		return 0, nil, invalid(DocumentName + " has no valid format")
	}
	if f > DocumentFormat {
		return 0, nil, newer("the document has the format " + strconv.FormatInt(f, 10))
	}
	if len(rawSchema) > 0 {
		s, perr := strconv.ParseInt(string(rawSchema), 10, 64)
		if perr != nil || s < 0 {
			return 0, nil, invalid(DocumentName + " has no valid schema")
		}
		schema = &s
	}
	return int(f), schema, nil
}

// scanTopLevel returns the raw values of "format" and "schema" of the top-level object of a valid JSON text.
func scanTopLevel(b []byte) (format, schema []byte, err error) {
	bad := invalid(DocumentName + " is not a JSON object with distinct keys")
	i := skipSpace(b, 0)
	if i >= len(b) || b[i] != '{' {
		return nil, nil, bad
	}
	i++
	seen := map[string]struct{}{}
	for n := 0; ; n++ {
		i = skipSpace(b, i)
		if i >= len(b) {
			return nil, nil, bad
		}
		if b[i] == '}' {
			return format, schema, nil
		}
		if b[i] == ',' {
			i = skipSpace(b, i+1)
		}
		if n >= maxTopLevelKeys || i >= len(b) || b[i] != '"' {
			return nil, nil, bad
		}
		end := skipString(b, i)
		key, ok := topLevelKey(b[i:end], seen)
		if !ok {
			return nil, nil, bad
		}
		start, ok := valueStart(b, end)
		if !ok {
			return nil, nil, bad
		}
		i = start
		i = skipValue(b, i)
		switch key {
		case "format":
			format = b[start:i]
		case "schema":
			schema = b[start:i]
		}
	}
}

// valueStart returns the index of the value after the colon that follows the key which ends at b[end].
func valueStart(b []byte, end int) (int, bool) {
	i := skipSpace(b, end)
	if i >= len(b) || b[i] != ':' {
		return 0, false
	}
	i = skipSpace(b, i+1)
	return i, i < len(b)
}

// topLevelKey decodes a key and records it in seen. A key over 256 bytes is not decoded: it cannot be "format" or "schema".
func topLevelKey(raw []byte, seen map[string]struct{}) (key string, ok bool) {
	if len(raw) > 256 {
		return "", true
	}
	if json.Unmarshal(raw, &key) != nil {
		return "", false
	}
	if _, dup := seen[key]; dup {
		return "", false
	}
	seen[key] = struct{}{}
	return key, true
}

func skipSpace(b []byte, i int) int {
	for i < len(b) && (b[i] == ' ' || b[i] == '\t' || b[i] == '\r' || b[i] == '\n') {
		i++
	}
	return i
}

// skipString returns the index after the string that starts at b[i].
func skipString(b []byte, i int) int {
	for i++; i < len(b); i++ {
		switch b[i] {
		case '\\':
			i++
		case '"':
			return i + 1
		}
	}
	return len(b)
}

// skipValue returns the index after the JSON value that starts at b[i]. It counts the depth and uses no recursion.
func skipValue(b []byte, i int) int {
	switch b[i] {
	case '"':
		return skipString(b, i)
	case '{', '[':
		return skipContainer(b, i)
	}
	for i < len(b) && !isScalarEnd(b[i]) {
		i++
	}
	return i
}

func skipContainer(b []byte, i int) int {
	depth := 0
	for ; i < len(b); i++ {
		switch b[i] {
		case '"':
			i = skipString(b, i) - 1
		case '{', '[':
			depth++
		case '}', ']':
			depth--
			if depth == 0 {
				return i + 1
			}
		}
	}
	return len(b)
}

func isScalarEnd(c byte) bool {
	return c == ',' || c == '}' || c == ']' || c == ' ' || c == '\t' || c == '\r' || c == '\n'
}

// Write packs a document and its assets into an archive. The output is
// deterministic: a fixed modification time, names in sorted order, no extra
// fields, Store for the assets, and Deflate for the two JSON entries. It
// returns an *Error with the code CodeTooLarge when the entries, document.json, or the
// unpacked sum of the entries pass lim, or when the archive passes lim.MaxTotalBytes. It refuses a
// document that CheckDocument refuses, and an asset that Inspect refuses or whose Ext is not its type
// (the code CodeInvalid). So it never writes a file that Read refuses with the same lim.
// The caller selects the assets: Write writes each one it gets.
func Write(document []byte, assets []Asset, lim Limits) ([]byte, error) {
	_, schema, err := envelope(document)
	if err != nil {
		return nil, err
	}
	if 2+len(assets) > lim.MaxEntries {
		return nil, tooLarge("the archive would have too many entries")
	}
	if int64(len(document)) > lim.MaxDocumentBytes {
		return nil, tooLarge(DocumentName + " is larger than the limit")
	}
	info := struct {
		Format    int    `json:"format"`
		Schema    *int64 `json:"schema,omitempty"`
		Generator string `json:"generator"`
	}{ArchiveFormat, schema, Generator}
	infoJSON, err := json.Marshal(info)
	if err != nil {
		return nil, fmt.Errorf("docsfile: encode %s: %w", InfoName, err)
	}

	if len(infoJSON) > maxInfoBytes {
		return nil, tooLarge(InfoName + " is larger than the limit")
	}
	if err := checkUnpacked(infoJSON, document, assets, lim); err != nil {
		return nil, err
	}
	return packEntries(document, infoJSON, assets, lim.MaxTotalBytes)
}

func checkUnpacked(infoJSON, document []byte, assets []Asset, lim Limits) error {
	unpacked := sizeBudget{limit: lim.MaxTotalBytes}
	if err := unpacked.take(int64(len(infoJSON))); err != nil {
		return err
	}
	if err := unpacked.take(int64(len(document))); err != nil {
		return err
	}
	for _, a := range assets {
		if a.Kept {
			if !keptEntry(a) {
				return invalid("the kept asset " + a.ID + " does not match its name")
			}
		} else if typ, err := checkEntry(a.Data, a.Ext, lim.MaxImagePixels); err != nil || typ.Ext != a.Ext {
			return invalid("the asset " + a.ID + " does not match its type")
		}
		if err := unpacked.take(int64(len(a.Data))); err != nil {
			return err
		}
	}
	return nil
}

func packEntries(document, infoJSON []byte, assets []Asset, maxBytes int64) ([]byte, error) {
	type entry struct {
		name   string
		method uint16
		data   []byte
	}
	entries := []entry{{DocumentName, zip.Deflate, document}, {InfoName, zip.Deflate, infoJSON}}
	var stored int64
	for _, a := range assets {
		entries = append(entries, entry{AssetDir + a.ID + "." + a.Ext, zip.Store, a.Data})
		stored += int64(len(a.Data))
	}
	slices.SortFunc(entries, func(a, b entry) int { return strings.Compare(a.name, b.name) })

	var buf bytes.Buffer
	buf.Grow(int(min(stored+int64(len(document))/4+4096, maxBytes)))
	zw := zip.NewWriter(&buf)
	zw.RegisterCompressor(zip.Deflate, func(w io.Writer) (io.WriteCloser, error) {
		return flate.NewWriter(w, flate.DefaultCompression)
	})
	for _, e := range entries {
		hdr := &zip.FileHeader{Name: e.name, Method: e.method}
		// 1980-01-01 in the MS-DOS form. Modified would add an extra field.
		hdr.ModifiedDate = 1<<5 | 1 //nolint:staticcheck // Modified writes an extra field, and the output must have none.
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			return nil, fmt.Errorf("docsfile: create the entry %s: %w", e.name, err)
		}
		if _, err := w.Write(e.data); err != nil {
			return nil, fmt.Errorf("docsfile: write the entry %s: %w", e.name, err)
		}
		if int64(buf.Len()) > maxBytes {
			return nil, tooLarge("the archive is larger than the limit")
		}
	}
	if err := zw.Close(); err != nil {
		return nil, fmt.Errorf("docsfile: close the archive: %w", err)
	}
	if int64(buf.Len()) > maxBytes {
		return nil, tooLarge("the archive is larger than the limit")
	}
	return buf.Bytes(), nil
}

// keptEntry tells if a kept asset has a name that Read classifies as an asset and bytes that match its identifier.
func keptEntry(a Asset) bool {
	kind, id, _ := classify(AssetDir + a.ID + "." + a.Ext)
	return kind == kindAsset && id == a.ID && AssetID(a.Data) == a.ID
}

// Referenced returns the identifiers that the text of document.json names as
// asset:<32 hex>. It scans the bytes and does not parse the JSON.
func Referenced(document []byte) map[string]struct{} {
	out := map[string]struct{}{}
	rest := document
	for {
		i := bytes.Index(rest, []byte(AssetRef))
		if i < 0 {
			return out
		}
		rest = rest[i+len(AssetRef):]
		if len(rest) < IDLen {
			return out
		}
		id := rest[:IDLen]
		if validIDBytes(id) && (len(rest) == IDLen || !isHex(rest[IDLen])) {
			out[string(id)] = struct{}{}
		}
	}
}
