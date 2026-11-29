package room

import (
	"container/list"
	"context"
	"crypto/sha256"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/wopiclient"
)

const (
	// lastSaveLimit is the most files that the Manager keeps a last save record for. The oldest record leaves first.
	lastSaveLimit = 10000
	// lastSaveTTL is how long a last save record stays valid.
	lastSaveTTL = 24 * time.Hour
)

// lastSave is the record of the last successful save of one file. The Manager keeps it after it deleted
// the room, so that a page can restore after the final save of a room that ended.
type lastSave struct {
	fileID   string
	version  string
	epoch    string
	instance string
	pos      uint64
	// full is true when the saved document came from a push with no update that waited for an ACK.
	full bool
	// hash is the SHA-256 of the bytes that the save wrote to the host.
	hash [sha256.Size]byte
	at   time.Time
}

// noteLastSaveLocked keeps the record of a save, and drops the records that are too old or over the limit.
// The caller must hold m.mu.
func (m *Manager) noteLastSaveLocked(rec lastSave) {
	if rec.fileID == "" || rec.version == "" {
		return
	}
	if m.saves == nil {
		m.saves = make(map[string]*list.Element)
		m.saveOrder = list.New()
	}
	if el, ok := m.saves[rec.fileID]; ok {
		m.saveOrder.Remove(el)
	}
	m.saves[rec.fileID] = m.saveOrder.PushBack(rec)
	for m.saveOrder.Len() > lastSaveLimit {
		m.dropLastSaveLocked(m.saveOrder.Front())
	}
	for el := m.saveOrder.Front(); el != nil; el = m.saveOrder.Front() {
		if rec.at.Sub(el.Value.(lastSave).at) <= lastSaveTTL {
			break
		}
		m.dropLastSaveLocked(el)
	}
}

func (m *Manager) dropLastSaveLocked(el *list.Element) {
	delete(m.saves, el.Value.(lastSave).fileID)
	m.saveOrder.Remove(el)
}

// lastSaveLocked returns the record of the file when it is not older than lastSaveTTL. The caller must hold m.mu.
func (m *Manager) lastSaveLocked(fileID string, now time.Time) (lastSave, bool) {
	el, ok := m.saves[fileID]
	if !ok {
		return lastSave{}, false
	}
	rec := el.Value.(lastSave)
	if now.Sub(rec.at) > lastSaveTTL {
		m.dropLastSaveLocked(el)
		return lastSave{}, false
	}
	return rec, true
}

// RestoreClaim is what a page says about its copy at JOIN.
type RestoreClaim struct {
	Epoch, Instance string
	// Next is the log position that the page holds.
	Next uint64
	// HostVersion is the last host version that the page knows.
	HostVersion string
}

// VerifyRestore tells whether the page of the claim holds all the content that the host file and the
// Manager hold. It returns the host version that proves it, or an empty string when the restore is
// refused. It returns an error, and no version, when the host failed (a timeout, a network error, a 5xx
// or 429 status): the claim is then not decided. token is the WOPI access token of the session.
//
// All of these must hold. The Manager holds no document for the file, or a document of the epoch and the
// instance of the claim at a position that the page has. The Manager is not in conflict and does not
// reload. The host answers CheckFileInfo for the token with a version, and the page may write. The last
// save record of the file names this version and has the epoch and the instance of the claim, and its
// position is not above Next; or the version equals HostVersion and that record does not apply.
func (m *Manager) VerifyRestore(ctx context.Context, wopiSrc, fileID, token string, claim RestoreClaim) (string, error) {
	if claim.Epoch == "" || claim.HostVersion == "" || token == "" {
		return "", nil
	}
	if !m.restoreAllowedByRoom(wopiSrc, fileID, claim) {
		return "", nil
	}

	info, err := m.checkFileInfo(ctx, wopiSrc, token)
	if err != nil {
		slog.Debug("room: restore check cannot read the host file info", "fileID", fileID, "error", err)
		if hostFailed(err) {
			return "", err
		}
		return "", nil
	}
	if !info.UserCanWrite || info.Version == "" {
		return "", nil
	}
	return m.restoreVersion(fileID, info.Version, claim), nil
}

// restoreAllowedByRoom tells that the room of the file, if there is one, does not refuse the claim.
func (m *Manager) restoreAllowedByRoom(wopiSrc, fileID string, claim RestoreClaim) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	rs, ok := m.rooms[wopiSrc]
	if !ok {
		rs = m.byFileID[fileID]
	}
	if rs == nil {
		return true
	}
	if rs.conflict || rs.reloading {
		return false
	}
	return rs.document == nil || (rs.documentEpoch == claim.Epoch && rs.documentInstance == claim.Instance && rs.documentPos <= claim.Next)
}

// restoreVersion returns the host version that proves the claim against the last save record, or an empty string.
func (m *Manager) restoreVersion(fileID, hostVersion string, claim RestoreClaim) string {
	m.mu.Lock()
	rec, hasRec := m.lastSaveLocked(fileID, m.clock.Now())
	m.mu.Unlock()
	if hasRec && rec.version == hostVersion && rec.epoch == claim.Epoch && rec.instance == claim.Instance {
		if rec.full && rec.pos <= claim.Next {
			return rec.version
		}
		return ""
	}
	if hostVersion == claim.HostVersion {
		return hostVersion
	}
	return ""
}

// hostFailed tells that err is a failure of the host and not an answer about the token or the file.
func hostFailed(err error) bool {
	var he wopiclient.HTTPError
	switch {
	case errors.As(err, new(wopiclient.ErrTokenRejected)), errors.As(err, new(wopiclient.ErrNoWriteAccess)),
		errors.As(err, new(wopiclient.ErrNotFound)), errors.As(err, new(wopiclient.ErrTooLarge)):
		return false
	case errors.As(err, &he):
		return he.Status >= 500 || he.Status == http.StatusTooManyRequests || he.Status == http.StatusRequestTimeout
	}
	return true
}

// NoteRestore records version as the base version of the file for epoch: a page restored the epoch
// and the host file was at that version. It is NoteHostLoad for a restore, and it takes the file id
// because the relay does not know the WOPISrc. The relay calls it under the lock of its room, so it
// does memory work only.
func (m *Manager) NoteRestore(fileID, epoch, version string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	rs, ok := m.byFileID[fileID]
	if !ok {
		return
	}
	rs.baseVersion, rs.baseEpoch, rs.baseSet = version, epoch, version != ""
}

// writesSameBytes tells that the host file still holds the bytes of the last successful save of the file:
// the check before the save found the version of that save, and hash is the hash of the bytes to write.
func (m *Manager) writesSameBytes(rs *roomState, check saveCheck, hash [sha256.Size]byte, now time.Time) bool {
	if !check.needed {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	rec, ok := m.lastSaveLocked(rs.fileID, now)
	return ok && rec.version == check.want && rec.hash == hash
}
