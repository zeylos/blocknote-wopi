package relay

import "encoding/json"

// eventHostVersion is the name of the EVENT that tells a page which host version covers which log position.
const eventHostVersion = "host-version"

// HostVersion tells that a page of this epoch and this instance with next >= CoverPos holds all the
// content of the host file at Version. Saved is true when the host file also holds each log entry below
// CoverPos. The JSON tags are the payload of the host-version event.
type HostVersion struct {
	Version  string `json:"version"`
	Epoch    string `json:"epoch"`
	Instance string `json:"instance"`
	CoverPos uint64 `json:"coverPos"`
	Saved    bool   `json:"saved"`
}

// seedBase is the host version that the seeder loaded for the epoch in its seed. retained is true when
// the seeder loaded the retained document: it holds the content of the version, and maybe more.
type seedBase struct {
	epoch, version string
	retained       bool
}

// AnnounceHostVersion sends the event to each connection of the room, in the ordered queue and after
// each log entry below CoverPos, and keeps it for later joins. The room accepts it only when it is
// live and has the epoch and the instance of hv. It returns false when it dropped the event.
// A CoverPos above the head becomes the head.
func (rl *Relay) AnnounceHostVersion(fileID string, hv HostVersion) bool {
	rm := rl.findRoom(fileID)
	if rm == nil {
		return false
	}
	rm.mu.Lock()
	defer rm.mu.Unlock()
	if rm.dead || rm.state != stateLive || hv.Epoch == "" || hv.Epoch != rm.epoch || hv.Instance != rm.instance {
		return false
	}
	rm.setHostVersion(hv)
	return true
}

// NoteSeedBase records the host version that the seeder of epoch loaded from the host file. At the end of
// that seed the room sends it as a host-version event with Saved true. An empty version removes the
// record. The room ignores a call for another epoch or for a room that is not in a seed.
func (rl *Relay) NoteSeedBase(fileID, epoch, version string) {
	rl.noteSeedBase(fileID, epoch, version, false)
}

// NoteRetainedBase records the host version that the retained document of the Manager rests on, for the
// seeder of epoch that loaded that document. At the end of that seed the room sends it as a host-version
// event with Saved false: the document can hold more than the host file. An empty version removes the
// record, and the room then sends no event until the first save.
func (rl *Relay) NoteRetainedBase(fileID, epoch, version string) {
	rl.noteSeedBase(fileID, epoch, version, true)
}

func (rl *Relay) noteSeedBase(fileID, epoch, version string, retained bool) {
	rm := rl.findRoom(fileID)
	if rm == nil {
		return
	}
	rm.mu.Lock()
	defer rm.mu.Unlock()
	if rm.dead || rm.state != stateWaiting || rm.epoch != epoch {
		return
	}
	rm.seedBase = nil
	if version != "" {
		rm.seedBase = &seedBase{epoch: epoch, version: version, retained: retained}
	}
}

// LastHostVersion returns the last host-version event of the present epoch and instance of the room.
func (rl *Relay) LastHostVersion(fileID string) (HostVersion, bool) {
	rm := rl.findRoom(fileID)
	if rm == nil {
		return HostVersion{}, false
	}
	rm.mu.Lock()
	defer rm.mu.Unlock()
	if rm.hostVer == nil {
		return HostVersion{}, false
	}
	return *rm.hostVer, true
}

// setHostVersion keeps hv and queues it for each connection. The caller holds the room lock.
func (r *room) setHostVersion(hv HostVersion) {
	hv.CoverPos = min(hv.CoverPos, r.log.head())
	r.hostVer = &hv
	for _, c := range r.order {
		r.pushHostVersion(c, hv)
	}
}

// pushHostVersion queues hv behind the items of c and after the log entries below its CoverPos.
// A queued older event goes away: the page keeps only the newest one.
func (r *room) pushHostVersion(c *conn, hv HostVersion) {
	if c.dead || c.closing {
		return
	}
	payload, err := json.Marshal(hv)
	if err != nil {
		return
	}
	kept := c.ctl[:0]
	for _, it := range c.ctl {
		if it.kind != kindHostVersion {
			kept = append(kept, it)
		}
	}
	c.ctl = kept
	r.push(c, ctlItem{kind: kindHostVersion, frame: encodeEvent(eventHostVersion, payload), gated: true, after: hv.CoverPos})
}
