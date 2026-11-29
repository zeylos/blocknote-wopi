package relay

import (
	"errors"
	"unicode/utf8"
)

// Frame types of PROTOCOL.md section 4.
const (
	typeJoin        = 1
	typeUpdate      = 2
	typeAwareness   = 3
	typeSeeded      = 4
	typeSnapshot    = 5
	typePing        = 6
	typeClientError = 7

	typeWelcome         = 32
	typeReset           = 33
	typeState           = 34
	typeEntry           = 35
	typeSynced          = 36
	typeAck             = 37
	typeServerAwareness = 38
	typeSeedRequest     = 39
	typeSnapshotRequest = 40
	typeRole            = 41
	typeEvent           = 42
	typePong            = 43
	typeStored          = 44
)

const (
	protocolVersion = 1
	maxUint         = 1<<53 - 1

	maxTokenBytes         = 8192
	maxEditorBytes        = 64
	maxEpochBytes         = 64
	maxInstanceBytes      = 64
	maxHostVersionBytes   = 256
	maxClientErrorMessage = 16 << 10

	// frameOverhead is the room for the frame header around a payload of MaxFrameBytes.
	frameOverhead = 1024
)

var errMalformed = errors.New("relay: malformed frame")

type decoder struct {
	b   []byte
	err error
}

func (d *decoder) fail() {
	if d.err == nil {
		d.err = errMalformed
	}
}

func (d *decoder) uint() uint64 {
	if d.err != nil {
		return 0
	}
	var v uint64
	for i := 0; i < 8; i++ {
		if i >= len(d.b) {
			d.fail()
			return 0
		}
		c := d.b[i]
		v |= uint64(c&0x7f) << (7 * uint(i))
		if c&0x80 == 0 {
			d.b = d.b[i+1:]
			if v > maxUint {
				d.fail()
				return 0
			}
			return v
		}
	}
	d.fail()
	return 0
}

// bytes returns a slice of the input, not a copy.
func (d *decoder) bytes() []byte {
	n := d.uint()
	if d.err != nil {
		return nil
	}
	if n > uint64(len(d.b)) {
		d.fail()
		return nil
	}
	v := d.b[:n:n]
	d.b = d.b[n:]
	return v
}

func (d *decoder) string(maxLen int) string {
	b := d.bytes()
	if d.err != nil {
		return ""
	}
	if len(b) > maxLen || !utf8.Valid(b) {
		d.fail()
		return ""
	}
	return string(b)
}

func (d *decoder) end() {
	if d.err == nil && len(d.b) != 0 {
		d.fail()
	}
}

func appendUint(b []byte, v uint64) []byte {
	for v >= 0x80 {
		b = append(b, byte(v)|0x80)
		v >>= 7
	}
	return append(b, byte(v))
}

func appendBytes(b, v []byte) []byte {
	b = appendUint(b, uint64(len(v)))
	return append(b, v...)
}

func appendString(b []byte, v string) []byte {
	b = appendUint(b, uint64(len(v)))
	return append(b, v...)
}

type joinFrame struct {
	version  uint64
	token    string
	editor   string
	schema   uint64
	epoch    string
	instance string
	next     uint64
	counter  uint64
	// hostVersion is the last host version that the page knows, or empty. unsaved is true when the page holds content that no stored file covers.
	hostVersion string
	unsaved     bool
}

type updateFrame struct {
	gen, seq uint64
	update   []byte
}

type awarenessFrame struct{ data []byte }

type seededFrame struct{ gen uint64 }

type snapshotFrame struct {
	gen, k uint64
	state  []byte
}

type pingFrame struct{ nonce uint64 }

type clientErrorFrame struct {
	code, index uint64
	message     string
}

// decodeClientFrame parses one client frame. The result holds slices of msg.
func decodeClientFrame(msg []byte) (any, error) {
	d := &decoder{b: msg}
	t := d.uint()
	var f any
	switch t {
	case typeJoin:
		j := &joinFrame{}
		j.version = d.uint()
		if d.err == nil && j.version != protocolVersion {
			// The layout of another version is unknown, so the other fields stay unread.
			return j, nil
		}
		j.token = d.string(maxTokenBytes)
		j.editor = d.string(maxEditorBytes)
		j.schema = d.uint()
		j.epoch = d.string(maxEpochBytes)
		j.instance = d.string(maxInstanceBytes)
		j.next = d.uint()
		j.counter = d.uint()
		j.hostVersion = d.string(maxHostVersionBytes)
		switch d.uint() {
		case 0:
		case 1:
			j.unsaved = true
		default:
			d.fail()
		}
		f = j
	case typeUpdate:
		u := &updateFrame{}
		u.gen = d.uint()
		u.seq = d.uint()
		u.update = d.bytes()
		f = u
	case typeAwareness:
		f = &awarenessFrame{data: d.bytes()}
	case typeSeeded:
		f = &seededFrame{gen: d.uint()}
	case typeSnapshot:
		s := &snapshotFrame{}
		s.gen = d.uint()
		s.k = d.uint()
		s.state = d.bytes()
		f = s
	case typePing:
		f = &pingFrame{nonce: d.uint()}
	case typeClientError:
		e := &clientErrorFrame{}
		e.code = d.uint()
		e.index = d.uint()
		e.message = d.string(maxClientErrorMessage)
		f = e
	default:
		d.fail()
	}
	d.end()
	if d.err != nil {
		return nil, d.err
	}
	return f, nil
}

func boolUint(v bool) uint64 {
	if v {
		return 1
	}
	return 0
}

func encodeWelcome(canWrite bool, instance string, gen uint64, epoch string, state roomState, resume bool, stored uint64, restore bool) []byte {
	b := appendUint(nil, typeWelcome)
	b = appendUint(b, boolUint(canWrite))
	b = appendString(b, instance)
	b = appendUint(b, gen)
	b = appendString(b, epoch)
	b = appendUint(b, uint64(state))
	b = appendUint(b, boolUint(resume))
	b = appendUint(b, stored)
	return appendUint(b, boolUint(restore))
}

func encodeReset(gen uint64, epoch string, state roomState) []byte {
	b := appendUint(nil, typeReset)
	b = appendUint(b, gen)
	b = appendString(b, epoch)
	return appendUint(b, uint64(state))
}

// stateHead returns the STATE frame without the state bytes.
func stateHead(k uint64, n int) []byte {
	b := appendUint(nil, typeState)
	b = appendUint(b, k)
	return appendUint(b, uint64(n))
}

// entryHead returns the ENTRY frame without the update bytes.
func entryHead(index uint64, n int) []byte {
	b := appendUint(nil, typeEntry)
	b = appendUint(b, index)
	return appendUint(b, uint64(n))
}

func encodeSynced(next uint64) []byte { return appendUint(appendUint(nil, typeSynced), next) }
func encodeAck(seq, next uint64) []byte {
	return appendUint(appendUint(appendUint(nil, typeAck), seq), next)
}

func encodeStored(gen, pos uint64) []byte {
	return appendUint(appendUint(appendUint(nil, typeStored), gen), pos)
}

// Values of the mode field of SEED_REQUEST.
const (
	seedFromFile    = 0
	seedFromRestore = 1
)

func encodeSeedRequest(gen, mode uint64) []byte {
	return appendUint(appendUint(appendUint(nil, typeSeedRequest), gen), mode)
}
func encodePong(nonce uint64) []byte { return appendUint(appendUint(nil, typePong), nonce) }

func encodeServerAwareness(data []byte) []byte {
	return appendBytes(appendUint(nil, typeServerAwareness), data)
}

func encodeSnapshotRequest(gen, k uint64) []byte {
	b := appendUint(nil, typeSnapshotRequest)
	b = appendUint(b, gen)
	return appendUint(b, k)
}

func encodeRole(syncer bool) []byte {
	return appendUint(appendUint(nil, typeRole), boolUint(syncer))
}

func encodeEvent(name string, payload []byte) []byte {
	b := appendUint(nil, typeEvent)
	b = appendString(b, name)
	return appendBytes(b, payload)
}
