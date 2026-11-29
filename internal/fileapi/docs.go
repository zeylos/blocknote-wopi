package fileapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/docsfile"
	"github.com/zeylos/blocknote-wopi/internal/editors"
	"github.com/zeylos/blocknote-wopi/internal/session"
	"github.com/zeylos/blocknote-wopi/internal/wopiclient"
)

const (
	// assetUploadTimeout is the time that a client has to send the body of one small asset.
	// It replaces the read timeout of the server for POST /api/assets.
	assetUploadTimeout = 5 * time.Minute
	// largeUploadPerMiB adds to assetUploadTimeout for each MiB of a large body: the longest time of the body.
	largeUploadPerMiB = 6 * time.Second
	// largeUploadStep is the time that a large body has at the start and after each chunk, so that a
	// stalled body loses its slot. largeUploadChunk is 4 MiB: with a step of 60 s the client needs 68 KiB/s.
	largeUploadStep  = 60 * time.Second
	largeUploadChunk = 4 << 20
)

// DocsCodec reads the host file of the editor docs. *docsfile.Codec implements it.
type DocsCodec interface {
	// Unpack gives document.json and the assets of a host file. A file of zero bytes is a new document.
	// The error is a *docsfile.Error.
	Unpack(host []byte) (document []byte, assets []docsfile.Asset, err error)
	// CheckDocument tells if a pushed body is a document.json that Unpack accepts. The error is a *docsfile.Error.
	CheckDocument(document []byte) error
	// ClassifyUpload finds the type of an uploaded body from its bytes. The error is docsfile.ErrImageType,
	// docsfile.ErrImageDimensions, or docsfile.ErrMediaType.
	ClassifyUpload(data []byte, kind docsfile.Kind) (docsfile.ImageType, error)
	// HostLimit is the largest size of the host file.
	HostLimit() int64
	// ImageLimit is the largest size of one uploaded image.
	ImageLimit() int64
	// MediaLimit is the largest size of one uploaded media or file asset.
	MediaLimit() int64
	// AssetBudget is the largest sum of the sizes of the assets of one room.
	AssetBudget() int64
}

// AssetStores gives the asset store of the room of a session. internal/room's Manager implements it.
type AssetStores interface {
	AssetStore(claims session.Claims) *docsfile.Store
}

// AssetNotifier is an AssetStores that wants to know about each new asset: a room that saved a
// document before the upload must save again. internal/room's Manager implements it.
type AssetNotifier interface {
	AssetAdded(claims session.Claims)
}

// WithDocs turns on the editor docs: GET /api/file unpacks the host file of a session
// with that editor, and the routes under /api/assets work for it.
func WithDocs(codec DocsCodec, stores AssetStores) Option {
	return func(h *Handler) { h.docs, h.assetStores = codec, stores }
}

func (h *Handler) isDocs(claims session.Claims) bool {
	return h.docs != nil && h.assetStores != nil && claims.Editor == editors.Docs
}

// refusalTTL is the time that the Handler remembers that a version of a host file is not
// acceptable, so that a loop of requests does not read and parse the same bad file again.
const (
	refusalTTL  = 30 * time.Second
	maxRefusals = 256
)

type refusal struct {
	err   *docsfile.Error
	until time.Time
}

// refusalCache holds the refusals by WOPISrc and host version.
type refusalCache struct {
	mu sync.Mutex
	m  map[string]refusal
}

func (c *refusalCache) get(key string, now time.Time) *docsfile.Error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if r, ok := c.m[key]; ok && now.Before(r.until) {
		return r.err
	}
	return nil
}

func (c *refusalCache) put(key string, err *docsfile.Error, now time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.m == nil {
		c.m = map[string]refusal{}
	}
	if len(c.m) >= maxRefusals {
		for k, r := range c.m {
			if !now.Before(r.until) {
				delete(c.m, k)
			}
		}
		if len(c.m) >= maxRefusals {
			return
		}
	}
	c.m[key] = refusal{err: err, until: now.Add(refusalTTL)}
}

// errUpstreamRead marks a failure while the handler reads the body of the host.
var errUpstreamRead = errors.New("read the host body")

type docsLoad struct {
	document []byte
	assets   []docsfile.Asset
	version  string
}

// loadDocs gets the host file of claims and unpacks it. The error is a *docsfile.Error, an
// error of the WOPI client, or errUpstreamRead.
func (h *Handler) loadDocs(ctx context.Context, claims session.Claims) (docsLoad, error) {
	limit := h.docs.HostLimit()
	ctx, cancel := context.WithTimeout(wopiclient.WithLongTransfer(ctx), wopiclient.TransferTimeout(limit))
	defer cancel()

	rc, version, err := h.client.GetFile(ctx, claims.WOPISrc, claims.AccessToken, limit)
	if err != nil {
		return docsLoad{}, err
	}
	defer rc.Close()
	key := claims.WOPISrc + "\x00" + version
	if cached := h.refusals.get(key, time.Now()); cached != nil && version != "" {
		return docsLoad{}, cached
	}
	data, err := io.ReadAll(io.LimitReader(rc, limit+1))
	if err != nil {
		slog.Error("fileapi: read GetFile body", "error", err)
		return docsLoad{}, fmt.Errorf("%w: %w", errUpstreamRead, err)
	}
	var refusal *docsfile.Error
	if int64(len(data)) > limit {
		refusal = &docsfile.Error{Code: docsfile.CodeTooLarge, Message: "the host file is larger than the limit"}
	}
	var document []byte
	var assets []docsfile.Asset
	if refusal == nil {
		document, assets, err = h.docs.Unpack(data)
		if e, ok := errors.AsType[*docsfile.Error](err); ok {
			refusal = e
		} else if err != nil {
			return docsLoad{}, err
		}
	}
	if refusal != nil {
		if version != "" {
			h.refusals.put(key, refusal, time.Now())
		}
		return docsLoad{}, refusal
	}
	return docsLoad{document: document, assets: assets, version: version}, nil
}

// writeDocsLoadError answers a loadDocs failure.
func writeDocsLoadError(w http.ResponseWriter, err error) {
	if e, ok := errors.AsType[*docsfile.Error](err); ok {
		writeCode(w, http.StatusUnprocessableEntity, e.Code, e.Message)
		return
	}
	if errors.Is(err, errUpstreamRead) {
		http.Error(w, "upstream WOPI host error", http.StatusBadGateway)
		return
	}
	writeWOPIError(w, err)
}

// serveDocsFromHost answers GET /api/file for the editor docs when the room holds no document.
func (h *Handler) serveDocsFromHost(w http.ResponseWriter, r *http.Request, claims session.Claims) {
	load, err := h.loadDocs(r.Context(), claims)
	if err != nil {
		writeDocsLoadError(w, err)
		return
	}
	if store := h.assetStores.AssetStore(claims); store != nil {
		store.Merge(load.assets)
	}
	if h.hostLoad != nil && claims.CanWrite {
		h.hostLoad(claims, load.version)
	}
	writeFileBytes(w, load.document)
}

// assetsOf returns the asset store of the session, filled from the host when it is not loaded yet.
// It writes the answer and returns nil on a failure.
func (h *Handler) assetsOf(w http.ResponseWriter, r *http.Request, claims session.Claims) *docsfile.Store {
	store := h.assetStores.AssetStore(claims)
	if store == nil {
		writeCode(w, http.StatusNotFound, "not-docs", "this file has no assets")
		return nil
	}
	err := store.EnsureLoaded(func() ([]docsfile.Asset, error) {
		load, err := h.loadDocs(r.Context(), claims)
		return load.assets, err
	})
	if err != nil {
		writeDocsLoadError(w, err)
		return nil
	}
	return store
}

type assetInfo struct {
	ID   string `json:"id"`
	Ext  string `json:"ext"`
	Type string `json:"type"`
	Size int    `json:"size"`
	// Used and Budget are the bytes of the store of the room and its limit.
	Used   int64 `json:"used"`
	Budget int64 `json:"budget"`
}

// handlePostAsset stores one asset in the asset store of the room. The type comes from the
// first bytes of the body, not from the request. The query parameter kind says what the page expects.
func (h *Handler) handlePostAsset(w http.ResponseWriter, r *http.Request) {
	claims, kind, ok := h.authorizeAssetPost(w, r)
	if !ok {
		return
	}

	limit, tooLarge := h.docs.ImageLimit(), "image-too-large"
	if kind != docsfile.KindImage {
		limit, tooLarge = h.docs.MediaLimit(), "media-too-large"
	}
	if r.ContentLength > limit {
		writeCode(w, http.StatusRequestEntityTooLarge, tooLarge, "the file exceeds the size limit")
		return
	}
	large := r.ContentLength > h.docs.ImageLimit()
	release := h.acquireUploadSlot(w, r, claims.FileID, large)
	if release == nil {
		return
	}
	defer release()

	data, status, code := h.readUpload(r, kind, large)
	if code != "" {
		if code == "too-large" {
			code = tooLarge
		}
		if status != http.StatusServiceUnavailable {
			deadlineOf(r.Context()).skipDrain()
		}
		writeCode(w, status, code, "the upload cannot be read")
		return
	}
	typ, err := h.docs.ClassifyUpload(data, kind)
	if writeClassifyError(w, err) {
		return
	}

	store := h.assetsOf(w, r, claims)
	if store == nil {
		return
	}
	asset, existed, ok := h.addAsset(w, store, kind, data, typ)
	if !ok {
		return
	}
	status = http.StatusCreated
	if existed {
		status = http.StatusOK
	} else if n, ok := h.assetStores.(AssetNotifier); ok {
		n.AssetAdded(claims)
	}
	body, _ := json.Marshal(assetInfo{
		ID: asset.ID, Ext: asset.Ext, Type: asset.Type, Size: len(data),
		Used: store.Bytes(), Budget: h.docs.AssetBudget(),
	})
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

func (h *Handler) authorizeAssetPost(w http.ResponseWriter, r *http.Request) (claims session.Claims, kind docsfile.Kind, ok bool) {
	claims, err := h.authenticate(r)
	if err != nil {
		writeAuthError(w, err)
		return claims, kind, false
	}
	if !h.isDocs(claims) {
		writeCode(w, http.StatusNotFound, "not-docs", "this file has no assets")
		return claims, kind, false
	}
	if !claims.CanWrite {
		writeCode(w, http.StatusForbidden, "read-only", "read-only session cannot upload")
		return claims, kind, false
	}
	kind, ok = docsfile.ParseKind(r.URL.Query().Get("kind"))
	if !ok {
		writeCode(w, http.StatusBadRequest, "bad-kind", "the kind must be image, media, or file")
		return claims, kind, false
	}
	if h.uploadCtx.Err() != nil {
		writeCode(w, http.StatusServiceUnavailable, "shutting-down", "the server stops")
		return claims, kind, false
	}
	return claims, kind, true
}

// acquireUploadSlot returns nil after it wrote the error response.
func (h *Handler) acquireUploadSlot(w http.ResponseWriter, r *http.Request, fileID string, large bool) func() {
	slots, roomCap, totalCap := &h.uploads, h.uploadRoomCap, h.uploadTotalCap
	if large {
		slots, roomCap, totalCap = &h.largeUploads, h.largeRoomCap, h.largeTotalCap
	}
	release := slots.acquire(fileID, roomCap, totalCap)
	if release == nil && large {
		release = h.waitForLargeSlot(r.Context(), fileID)
	}
	if release == nil {
		if h.uploadCtx.Err() != nil {
			writeCode(w, http.StatusServiceUnavailable, "shutting-down", "the server stops")
			return nil
		}
		writeCode(w, http.StatusTooManyRequests, "too-many-uploads", "too many uploads are in progress")
		return nil
	}
	return release
}

// writeClassifyError writes the response for an error of ClassifyUpload. It returns false for a nil error.
func writeClassifyError(w http.ResponseWriter, err error) bool {
	switch {
	case errors.Is(err, docsfile.ErrImageDimensions):
		writeCode(w, http.StatusRequestEntityTooLarge, "image-dimensions", "the image has too many pixels or a side that is too long")
	case errors.Is(err, docsfile.ErrMediaType):
		writeCode(w, http.StatusUnsupportedMediaType, "media-type", "the body is not an audio or video file that the editor can play")
	case err != nil:
		writeCode(w, http.StatusUnsupportedMediaType, "image-type", "the body is not a readable PNG, JPEG, GIF, or WebP image")
	default:
		return false
	}
	return true
}

// addAsset adds the asset to the store. It returns false after it wrote the error response.
func (h *Handler) addAsset(w http.ResponseWriter, store *docsfile.Store, kind docsfile.Kind, data []byte, typ docsfile.ImageType) (asset docsfile.Asset, existed, ok bool) {
	asset = docsfile.Asset{ID: docsfile.AssetID(data), Ext: typ.Ext, Type: typ.Type, Data: data}
	stored, existed, err := store.AddOrGet(asset, h.docs.AssetBudget())
	if errors.Is(err, docsfile.ErrStoreFull) {
		writeCode(w, http.StatusRequestEntityTooLarge, "file-too-large", "the assets of the file exceed the size limit")
		return asset, existed, false
	}
	if existed && stored.Kept && store.ReplaceKept(asset) {
		existed = false
	}
	if existed && !stored.Kept {
		_, class, _ := docsfile.AssetTypeForExt(stored.Ext)
		switch {
		case kind == docsfile.KindImage && class != docsfile.ClassImage:
			writeCode(w, http.StatusUnsupportedMediaType, "image-type", "the asset is stored as another type")
			return asset, existed, false
		case kind == docsfile.KindMedia && class != docsfile.ClassMedia:
			writeCode(w, http.StatusUnsupportedMediaType, "media-type", "the asset is stored as another type")
			return asset, existed, false
		}
		asset = stored
	}
	return asset, existed, true
}

// waitForLargeSlot waits for a free large slot without a read of the body, so that TCP flow control holds the sender. It returns nil
// when the wait limit ends, the request ends, the server stops, or too many uploads of the room or the process already wait.
func (h *Handler) waitForLargeSlot(ctx context.Context, room string) (release func()) {
	leave := h.largeWaiters.acquire(room, h.waitRoomCap, h.waitTotalCap)
	if leave == nil {
		return nil
	}
	defer leave()
	ctx, cancel := context.WithTimeout(ctx, h.largeWait)
	defer cancel()
	defer context.AfterFunc(h.uploadCtx, cancel)()
	return h.largeUploads.acquireWait(ctx, room, h.largeRoomCap, h.largeTotalCap)
}

// readUpload reads the body of an upload. It returns the code of the error, "too-large" for a body above
// the limit of the kind, and an empty code on success. A body of a known length gets one buffer of that length.
func (h *Handler) readUpload(r *http.Request, kind docsfile.Kind, large bool) (data []byte, status int, code string) {
	d := deadlineOf(r.Context())
	if r.ContentLength < 0 {
		d.set(time.Now().Add(assetUploadTimeout))
		smallLimit := h.docs.ImageLimit()
		data, err := io.ReadAll(io.LimitReader(r.Body, smallLimit+1))
		switch {
		case err != nil:
			return nil, h.readFailure(), "bad-request"
		case int64(len(data)) > smallLimit && kind == docsfile.KindImage:
			return nil, http.StatusRequestEntityTooLarge, "too-large"
		case int64(len(data)) > smallLimit:
			return nil, http.StatusLengthRequired, "length-required"
		}
		return data, 0, ""
	}
	data = make([]byte, r.ContentLength)
	if !large {
		d.set(time.Now().Add(assetUploadTimeout))
		if _, err := io.ReadFull(r.Body, data); err != nil {
			return nil, h.readFailure(), "bad-request"
		}
		return data, 0, ""
	}
	hardEnd := time.Now().Add(assetUploadTimeout + time.Duration((r.ContentLength+1<<20-1)>>20)*largeUploadPerMiB)
	for off := 0; off < len(data); {
		d.set(minTime(time.Now().Add(h.largeStep), hardEnd))
		end := min(off+h.largeChunk, len(data))
		n, err := io.ReadFull(r.Body, data[off:end])
		off += n
		if err != nil {
			return nil, h.readFailure(), "bad-request"
		}
	}
	return data, 0, ""
}

// readFailure gives the status of a body that cannot be read: 503 when the server stops, else 400.
func (h *Handler) readFailure() int {
	if h.uploadCtx.Err() != nil {
		return http.StatusServiceUnavailable
	}
	return http.StatusBadRequest
}

func minTime(a, b time.Time) time.Time {
	if b.Before(a) {
		return b
	}
	return a
}

// handleGetAsset answers the bytes of one asset to each user of the file. The route also serves HEAD.
func (h *Handler) handleGetAsset(w http.ResponseWriter, r *http.Request) {
	claims, err := h.authenticate(r)
	if err != nil {
		writeAuthError(w, err)
		return
	}
	if !h.isDocs(claims) {
		writeCode(w, http.StatusNotFound, "not-docs", "this file has no assets")
		return
	}
	id := r.PathValue("id")
	if !docsfile.ValidID(id) {
		writeCode(w, http.StatusBadRequest, "bad-id", "the asset identifier must be 32 lower-case hexadecimal characters")
		return
	}
	store := h.assetsOf(w, r, claims)
	if store == nil {
		return
	}
	asset, ok := store.Get(id)
	if !ok {
		writeCode(w, http.StatusNotFound, "not-found", "no asset has this identifier")
		return
	}
	hdr := w.Header()
	hdr.Set("Content-Type", asset.Type)
	hdr.Set("Content-Length", strconv.Itoa(len(asset.Data)))
	hdr.Set("X-Content-Type-Options", "nosniff")
	hdr.Set("Content-Security-Policy", "default-src 'none'; sandbox")
	hdr.Set("Cache-Control", "private, max-age=31536000, immutable")
	hdr.Set("Content-Disposition", "attachment")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(asset.Data)
}

func writeCode(w http.ResponseWriter, status int, code, message string) {
	body, _ := json.Marshal(struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	}{code, message})
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(status)
	_, _ = w.Write(body)
}
