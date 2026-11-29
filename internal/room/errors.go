package room

import (
	"errors"

	"github.com/zeylos/blocknote-wopi/internal/fileapi"
)

// errDocumentTooLarge reports that PutDocument's defense-in-depth size check
// (see Config.MaxDocumentBytes) rejected a body fileapi should already have
// rejected before calling in.
var errDocumentTooLarge = errors.New("room: document exceeds the configured size limit")

// ErrReloading is the error of PutDocument while a reload drops the history of
// the room. fileapi maps it to 409.
var ErrReloading = fileapi.ErrReloading

// errShutdownFlushIncomplete reports that Shutdown's flush pass left at
// least one room still dirty when its context ran out or every tracked
// token failed.
var errShutdownFlushIncomplete = errors.New("room: shutdown flush left one or more rooms unsaved")

// errNoUsableToken reports that a save had no tracked, unexpired,
// write-capable, non-failed token to try.
var errNoUsableToken = errors.New("room: no usable token tracked for this room")
