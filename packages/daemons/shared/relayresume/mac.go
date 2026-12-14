package relayresume

import (
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/binary"
	"hash"
	"strconv"
)

// PathContext names what every MAC of a path is bound to.
type PathContext struct {
	RouteID       string
	RelayID       string // path_relay_instance_id
	KeyID         string
	Key           []byte
	SessionID     [SessionIDLen]byte
	TargetNonce   [NonceLen]byte // unknown (zero) until HELLO_ACK
	HelloMAC      [MACLen]byte   // HELLO_ACK only
	ResumeMAC     [MACLen]byte   // RESUME_ACK only
	transcriptBuf [256]byte
}

func appendStr(dst []byte, value string) []byte {
	dst = binary.BigEndian.AppendUint16(dst, uint16(len(value)))
	return append(dst, value...)
}

func (c *PathContext) prefix(dst []byte, label string) []byte {
	dst = appendStr(dst, transcriptDomain)
	dst = appendStr(dst, label)
	dst = appendStr(dst, c.RouteID)
	dst = appendStr(dst, c.RelayID)
	dst = appendStr(dst, c.KeyID)
	return append(dst, c.SessionID[:]...)
}

// HelloTranscript is the MAC input of a HELLO.
func (c *PathContext) HelloTranscript(wnd uint64) []byte {
	dst := c.prefix(c.transcriptBuf[:0], "hello")
	return binary.BigEndian.AppendUint64(dst, wnd)
}

// HelloAckTranscript is the MAC input of a HELLO_ACK.
func (c *PathContext) HelloAckTranscript(nonce [NonceLen]byte, wnd uint64) []byte {
	dst := c.prefix(c.transcriptBuf[:0], "hello_ack")
	dst = append(dst, c.HelloMAC[:]...)
	dst = append(dst, nonce[:]...)
	return binary.BigEndian.AppendUint64(dst, wnd)
}

// ResumeTranscript is the MAC input of a RESUME.
func (c *PathContext) ResumeTranscript(epoch, rcvNxt uint64) []byte {
	dst := c.prefix(c.transcriptBuf[:0], "resume")
	dst = append(dst, c.TargetNonce[:]...)
	dst = binary.BigEndian.AppendUint64(dst, epoch)
	return binary.BigEndian.AppendUint64(dst, rcvNxt)
}

// ResumeAckTranscript is the MAC input of a RESUME_ACK.
func (c *PathContext) ResumeAckTranscript(epoch, rcvNxt, sendFrom uint64) []byte {
	dst := c.prefix(c.transcriptBuf[:0], "resume_ack")
	dst = append(dst, c.TargetNonce[:]...)
	dst = binary.BigEndian.AppendUint64(dst, epoch)
	dst = binary.BigEndian.AppendUint64(dst, rcvNxt)
	dst = binary.BigEndian.AppendUint64(dst, sendFrom)
	return append(dst, c.ResumeMAC[:]...)
}

// ComputeMAC is HMAC-SHA256(key, transcript) truncated to MACLen bytes.
func ComputeMAC(key, transcript []byte) [MACLen]byte {
	mac := hmac.New(sha256.New, key)
	mac.Write(transcript)
	var sum [sha256.Size]byte
	var out [MACLen]byte
	copy(out[:], mac.Sum(sum[:0]))
	return out
}

// VerifyMAC compares in constant time.
func VerifyMAC(key, transcript []byte, got [MACLen]byte) bool {
	want := ComputeMAC(key, transcript)
	return hmac.Equal(want[:], got[:])
}

// DeriveRouteKey is Opfield's route key derivation (the daemons only receive
// keys); it is here for the shared test vectors.
func DeriveRouteKey(secret []byte, routeID string, keyVersion uint64) ([]byte, error) {
	info := appendStr([]byte(transcriptDomain), routeID)
	info = binary.BigEndian.AppendUint64(info, keyVersion)
	return hkdf.Key(sha256.New, secret, nil, string(info), KeyLen)
}

// RouteKeyID is the key id of a route key version.
func RouteKeyID(keyVersion uint64) string {
	return "v" + strconv.FormatUint(keyVersion, 10)
}

// VerifyHello checks a HELLO received through relayID for routeID.
func VerifyHello(record *Record, routeID, relayID string, key []byte) bool {
	if record.Type != TypeHello || len(key) == 0 {
		return false
	}
	ctx := PathContext{RouteID: routeID, RelayID: relayID, KeyID: record.KeyID, Key: key, SessionID: record.SessionID}
	return VerifyMAC(key, ctx.HelloTranscript(record.Wnd), record.MAC)
}

// DataKey is the key every AUTH_DATA, AUTH_FIN and AUTH_ACK record of an
// authenticated stream's path is MACed with: HMAC-SHA256(key, transcript)
// over the path's prefix with the label "data_key", the target nonce and the
// epoch of the path (0 for the HELLO path, else its RESUME's). The target
// draws a fresh nonce for every authenticated stream, so the records of one
// stream or path never verify on another.
func (c *PathContext) DataKey(epoch uint64) []byte {
	dst := c.prefix(c.transcriptBuf[:0], "data_key")
	dst = append(dst, c.TargetNonce[:]...)
	dst = binary.BigEndian.AppendUint64(dst, epoch)
	mac := hmac.New(sha256.New, c.Key)
	mac.Write(dst)
	return mac.Sum(nil)
}

// Directions of authenticated records.
const (
	dirSourceToTarget byte = 0
	dirTargetToSource byte = 1
)

func sendDirection(role Role) byte {
	if role == RoleSource {
		return dirSourceToTarget
	}
	return dirTargetToSource
}

func recvDirection(role Role) byte {
	if role == RoleSource {
		return dirTargetToSource
	}
	return dirSourceToTarget
}

// RecordAuth MACs the records of one path of an authenticated stream:
//
//	AUTH_DATA: HMAC-SHA256(data_key, "D" dir u64(offset) u64(ack) payload)[:16]
//	AUTH_FIN:  HMAC-SHA256(data_key, "F" dir u64(offset) u64(ack))[:16]
//	AUTH_ACK:  HMAC-SHA256(data_key, "A" dir u64(ack) u64(wnd))[:16]
//
// dir is 0 for records the source sends, 1 for the target's; offset is the
// record's implicit stream offset.
type RecordAuth struct {
	mac  hash.Hash
	head [1 + 1 + 8 + 8]byte
	sum  [sha256.Size]byte
}

// NewRecordAuth MACs with a path's data key.
func NewRecordAuth(dataKey []byte) *RecordAuth {
	return &RecordAuth{mac: hmac.New(sha256.New, dataKey)}
}

func (a *RecordAuth) compute(label, dir byte, first, second uint64, payload []byte) [MACLen]byte {
	a.head[0], a.head[1] = label, dir
	binary.BigEndian.PutUint64(a.head[2:10], first)
	binary.BigEndian.PutUint64(a.head[10:18], second)
	a.mac.Reset()
	a.mac.Write(a.head[:])
	a.mac.Write(payload)
	var out [MACLen]byte
	copy(out[:], a.mac.Sum(a.sum[:0]))
	return out
}

// Data is the MAC of an AUTH_DATA record.
func (a *RecordAuth) Data(dir byte, offset, ack uint64, payload []byte) [MACLen]byte {
	return a.compute('D', dir, offset, ack, payload)
}

// Fin is the MAC of an AUTH_FIN record.
func (a *RecordAuth) Fin(dir byte, offset, ack uint64) [MACLen]byte {
	return a.compute('F', dir, offset, ack, nil)
}

// Ack is the MAC of an AUTH_ACK record.
func (a *RecordAuth) Ack(dir byte, ack, wnd uint64) [MACLen]byte {
	return a.compute('A', dir, ack, wnd, nil)
}

func macEqual(a, b [MACLen]byte) bool { return hmac.Equal(a[:], b[:]) }
