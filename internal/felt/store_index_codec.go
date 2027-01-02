package felt

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"strings"
	"time"

	"gopkg.in/yaml.v3"
)

const (
	tierIndexMagic   = "FELTIDX3"
	tierHeaderSize   = 64
	bodyPackMagic    = "FELTBOD1"
	noBodyPackOffset = ^uint64(0)
)

const (
	statusCodeNone   uint8 = 0
	statusCodeOpen   uint8 = 1
	statusCodeActive uint8 = 2
	statusCodeClosed uint8 = 3
	statusCodeOther  uint8 = 4
)

func encodeStatusCode(status string) uint8 {
	switch status {
	case "":
		return statusCodeNone
	case StatusOpen:
		return statusCodeOpen
	case StatusActive:
		return statusCodeActive
	case StatusClosed:
		return statusCodeClosed
	default:
		return statusCodeOther
	}
}

func statusMaskFromList(statuses []string) uint8 {
	if len(statuses) == 0 {
		return 0xFF
	}
	var mask uint8
	for _, st := range statuses {
		mask |= 1 << encodeStatusCode(st)
	}
	return mask
}

var crc32cTable = crc32.MakeTable(crc32.Castagnoli)

// fileStamp records filesystem stat metadata that changes on any modification,
// replacement, or type change.
type fileStamp struct {
	MtimeSec  int64
	MtimeNsec int32
	CtimeSec  int64
	CtimeNsec int32
	Size      int64
	Ino       uint64
	Dev       uint64
	Mode      uint32
}

func (s fileStamp) modTime() time.Time {
	return time.Unix(s.MtimeSec, int64(s.MtimeNsec))
}

const (
	entryKindSubdir  uint8 = 1
	entryKindSymlink uint8 = 2
	entryKindFiber   uint8 = 3
	entryKindLoose   uint8 = 4
)

type cachedDirEntry struct {
	Name      string
	Kind      uint8
	TargetIdx int32
}

type cachedDir struct {
	Rel        string
	Stamp      fileStamp
	PermDenied bool
	ReportName string
	Entries    []cachedDirEntry
}

type cachedProseRef struct {
	Target         string
	Fragment       string
	MarkdownTarget string
}

// cachedFiber holds the lightweight Section 0 entry for one regular fiber plus
// byte ranges into the lazy Section 1 (metadata) and Section 2 (relationships)
// blobs. During cold build or repair, MetaRaw/RefsRaw carry newly encoded
// section records before serialization.
type cachedFiber struct {
	InnerID         string
	RelPath         string
	ReportName      string
	EntryPoint      bool
	Unparseable     bool
	HasLines        bool
	HasSpecialFold  bool
	StatusCode      uint8
	Stamp           fileStamp
	NativeKeyMask   uint16
	ExtraFieldOrder []string

	BodyOffset uint64
	BodyLen    uint32

	MetaOff uint32
	MetaLen uint32
	RefsOff uint32
	RefsLen uint32

	// Populated in memory only for freshly parsed fibers prior to persistence.
	MetaRaw []byte
	RefsRaw []byte
}

type tierIndexHeader struct {
	BodyPackID   uint64
	SnapshotTime time.Time
	Sec0Len      uint32
	Sec0CRC      uint32
	Sec1Len      uint32
	Sec1CRC      uint32
	Sec2Len      uint32
	Sec2CRC      uint32
}

type tierIndex struct {
	TierRoot     string
	SnapshotTime time.Time
	BodyPackID   uint64
	Dirs         []cachedDir
	Fibers       []cachedFiber
}

var nativeKeyBits = map[string]uint16{
	"id":          1 << 0,
	"name":        1 << 1,
	"title":       1 << 2,
	"status":      1 << 3,
	"tags":        1 << 4,
	"created-at":  1 << 5,
	"updated-at":  1 << 6,
	"closed-at":   1 << 7,
	"outcome":     1 << 8,
	"outcome-at":  1 << 9,
	"due":         1 << 10,
	"description": 1 << 11,
	"role":        1 << 12,
}

func computeNativeKeyMask(mapping *yaml.Node) uint16 {
	if mapping == nil {
		return 0
	}
	var mask uint16
	for i := 0; i+1 < len(mapping.Content); i += 2 {
		if bit, ok := nativeKeyBits[mapping.Content[i].Value]; ok {
			mask |= bit
		}
	}
	return mask
}

func (cf *cachedFiber) hasFrontmatterKeys(fields []string) bool {
	for _, key := range fields {
		if bit, native := nativeKeyBits[key]; native {
			if cf.NativeKeyMask&bit == 0 {
				return false
			}
			continue
		}
		found := false
		for _, k := range cf.ExtraFieldOrder {
			if k == key {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	return true
}

func (cf *cachedFiber) matchesStatusMask(mask uint8) bool {
	return mask&(1<<cf.StatusCode) != 0
}

// --- Low-level binary reader/writer ---

var errCorruptIndex = errors.New("corrupt store index")

type idxWriter struct {
	buf []byte
}

func (w *idxWriter) writeByte(b byte) { w.buf = append(w.buf, b) }

func (w *idxWriter) writeU16(v uint16) { w.buf = binary.LittleEndian.AppendUint16(w.buf, v) }

func (w *idxWriter) writeU32(v uint32) { w.buf = binary.LittleEndian.AppendUint32(w.buf, v) }

func (w *idxWriter) writeU64(v uint64) { w.buf = binary.LittleEndian.AppendUint64(w.buf, v) }

func (w *idxWriter) writeUvarint(v uint64) { w.buf = binary.AppendUvarint(w.buf, v) }

func (w *idxWriter) writeString(s string) {
	w.writeUvarint(uint64(len(s)))
	w.buf = append(w.buf, s...)
}

func (w *idxWriter) writeStamp(s fileStamp) {
	w.writeU64(uint64(s.MtimeSec))
	w.writeU32(uint32(s.MtimeNsec))
	w.writeU64(uint64(s.CtimeSec))
	w.writeU32(uint32(s.CtimeNsec))
	w.writeU64(uint64(s.Size))
	w.writeU64(s.Ino)
	w.writeU64(s.Dev)
	w.writeU32(s.Mode)
}

func (w *idxWriter) writeTime(t time.Time) {
	if t.IsZero() {
		w.writeByte(0)
		return
	}
	var scratch [16]byte
	encoded, err := t.AppendBinary(scratch[:0])
	if err != nil {
		w.writeByte(0)
		return
	}
	w.writeByte(byte(len(encoded)))
	w.buf = append(w.buf, encoded...)
}

func (w *idxWriter) writeTimePtr(t *time.Time) {
	if t == nil {
		w.writeByte(0)
		return
	}
	var scratch [16]byte
	encoded, err := t.AppendBinary(scratch[:0])
	if err != nil {
		w.writeByte(0)
		return
	}
	w.writeByte(byte(len(encoded)))
	w.buf = append(w.buf, encoded...)
}

type idxReader struct {
	s   string
	pos int
}

func (r *idxReader) rem() int { return len(r.s) - r.pos }

func (r *idxReader) readByte() (byte, error) {
	if r.pos >= len(r.s) {
		return 0, errCorruptIndex
	}
	b := r.s[r.pos]
	r.pos++
	return b, nil
}

func (r *idxReader) readU16() (uint16, error) {
	if r.rem() < 2 {
		return 0, errCorruptIndex
	}
	v := uint16(r.s[r.pos]) | uint16(r.s[r.pos+1])<<8
	r.pos += 2
	return v, nil
}

func (r *idxReader) readU32() (uint32, error) {
	if r.rem() < 4 {
		return 0, errCorruptIndex
	}
	p := r.pos
	v := uint32(r.s[p]) | uint32(r.s[p+1])<<8 | uint32(r.s[p+2])<<16 | uint32(r.s[p+3])<<24
	r.pos += 4
	return v, nil
}

func (r *idxReader) readU64() (uint64, error) {
	if r.rem() < 8 {
		return 0, errCorruptIndex
	}
	p := r.pos
	v := uint64(r.s[p]) | uint64(r.s[p+1])<<8 | uint64(r.s[p+2])<<16 | uint64(r.s[p+3])<<24 |
		uint64(r.s[p+4])<<32 | uint64(r.s[p+5])<<40 | uint64(r.s[p+6])<<48 | uint64(r.s[p+7])<<56
	r.pos += 8
	return v, nil
}

func (r *idxReader) readUvarint() (uint64, error) {
	var x uint64
	var s uint
	for i := 0; i < binary.MaxVarintLen64; i++ {
		if r.pos >= len(r.s) {
			return 0, errCorruptIndex
		}
		b := r.s[r.pos]
		r.pos++
		if b < 0x80 {
			if i == binary.MaxVarintLen64-1 && b > 1 {
				return 0, errCorruptIndex
			}
			return x | uint64(b)<<s, nil
		}
		x |= uint64(b&0x7f) << s
		s += 7
	}
	return 0, errCorruptIndex
}

func (r *idxReader) readString() (string, error) {
	n, err := r.readUvarint()
	if err != nil || n > uint64(r.rem()) {
		return "", errCorruptIndex
	}
	end := r.pos + int(n)
	out := r.s[r.pos:end]
	r.pos = end
	return out, nil
}

func (r *idxReader) readCount(minBytesPerItem int) (int, error) {
	n, err := r.readUvarint()
	if err != nil {
		return 0, errCorruptIndex
	}
	if minBytesPerItem > 0 && n > uint64(r.rem()/minBytesPerItem) {
		return 0, errCorruptIndex
	}
	if n > uint64(r.rem()) {
		return 0, errCorruptIndex
	}
	return int(n), nil
}

func (r *idxReader) readStamp() (fileStamp, error) {
	if r.rem() < 52 {
		return fileStamp{}, errCorruptIndex
	}
	var st fileStamp
	v, _ := r.readU64()
	st.MtimeSec = int64(v)
	v32, _ := r.readU32()
	st.MtimeNsec = int32(v32)
	v, _ = r.readU64()
	st.CtimeSec = int64(v)
	v32, _ = r.readU32()
	st.CtimeNsec = int32(v32)
	v, _ = r.readU64()
	st.Size = int64(v)
	st.Ino, _ = r.readU64()
	st.Dev, _ = r.readU64()
	st.Mode, _ = r.readU32()
	return st, nil
}

func (r *idxReader) readTime() (time.Time, error) {
	n, err := r.readByte()
	if err != nil {
		return time.Time{}, err
	}
	if n == 0 {
		return time.Time{}, nil
	}
	if int(n) > r.rem() {
		return time.Time{}, errCorruptIndex
	}
	var t time.Time
	if err := t.UnmarshalBinary([]byte(r.s[r.pos : r.pos+int(n)])); err != nil {
		return time.Time{}, errCorruptIndex
	}
	r.pos += int(n)
	return t, nil
}

func (r *idxReader) readTimePtr() (*time.Time, error) {
	n, err := r.readByte()
	if err != nil {
		return nil, err
	}
	if n == 0 {
		return nil, nil
	}
	if int(n) > r.rem() {
		return nil, errCorruptIndex
	}
	var t time.Time
	if err := t.UnmarshalBinary([]byte(r.s[r.pos : r.pos+int(n)])); err != nil {
		return nil, errCorruptIndex
	}
	r.pos += int(n)
	return &t, nil
}

// byteReader reads directly from mmapped byte slices without copying.
type byteReader struct {
	b   []byte
	pos int
}

func (r *byteReader) rem() int { return len(r.b) - r.pos }

func (r *byteReader) readUvarint() (uint64, error) {
	var x uint64
	var s uint
	for i := 0; i < binary.MaxVarintLen64; i++ {
		if r.pos >= len(r.b) {
			return 0, errCorruptIndex
		}
		c := r.b[r.pos]
		r.pos++
		if c < 0x80 {
			if i == binary.MaxVarintLen64-1 && c > 1 {
				return 0, errCorruptIndex
			}
			return x | uint64(c)<<s, nil
		}
		x |= uint64(c&0x7f) << s
		s += 7
	}
	return 0, errCorruptIndex
}

func (r *byteReader) readSlice() ([]byte, error) {
	n, err := r.readUvarint()
	if err != nil || n > uint64(r.rem()) {
		return nil, errCorruptIndex
	}
	end := r.pos + int(n)
	out := r.b[r.pos:end]
	r.pos = end
	return out, nil
}

// --- Per-fiber Section 1 (Meta) and Section 2 (Refs) record codecs ---

func encodeFiberMetaRecord(f *Felt, extraYAML, extraNodes string) []byte {
	w := idxWriter{buf: make([]byte, 0, len(f.Name)+len(f.Outcome)+len(extraYAML)+len(extraNodes)+128)}
	// Searchable text fields first (for zero-alloc scanning in ListMentioning and UID lookup):
	w.writeString(f.UID)
	w.writeString(f.Name)
	w.writeString(f.Status)
	w.writeString(f.Outcome)
	w.writeString(f.Description)
	w.writeString(f.Role)
	w.writeString(extraYAML)
	// Structured fields:
	w.writeUvarint(uint64(len(f.Tags)))
	for _, tag := range f.Tags {
		w.writeString(tag)
	}
	w.writeTime(f.CreatedAt)
	w.writeTimePtr(f.UpdatedAt)
	w.writeTimePtr(f.ClosedAt)
	w.writeTimePtr(f.OutcomeAt)
	w.writeTimePtr(f.Due)
	w.writeString(extraNodes)
	return w.buf
}

func encodeFiberRefsRecord(name string, bodyRefs, outcomeRefs []cachedProseRef, inputs []DataFlowInputRef) []byte {
	w := idxWriter{buf: make([]byte, 0, len(name)+(len(bodyRefs)+len(outcomeRefs))*32+len(inputs)*32+16)}
	w.writeString(name)
	w.writeUvarint(uint64(len(bodyRefs)))
	for _, r := range bodyRefs {
		w.writeString(r.Target)
		w.writeString(r.Fragment)
		w.writeString(r.MarkdownTarget)
	}
	w.writeUvarint(uint64(len(outcomeRefs)))
	for _, r := range outcomeRefs {
		w.writeString(r.Target)
		w.writeString(r.Fragment)
		w.writeString(r.MarkdownTarget)
	}
	w.writeUvarint(uint64(len(inputs)))
	for _, in := range inputs {
		w.writeString(in.InputID)
		w.writeString(in.From)
		w.writeUvarint(uint64(in.Index))
	}
	return w.buf
}

// decodeFiberMetaRecord decodes one fiber's Section 1 bytes into a fresh *Felt
// whose strings do not alias the mmapped backing slice. When decodeExtra is
// false, ExtraFields is left nil while cachedExtraYAML and ExtraFieldOrder
// remain populated for text search and key checks.
func decodeFiberMetaRecord(rec []byte, cf *cachedFiber, file fiberFile, modTime time.Time, includeModTime, decodeExtra bool) (*Felt, error) {
	// Single copy into an owned string arena for this fiber (~200-800 bytes),
	// so every field string slices it without per-field allocations or mmap aliasing.
	r := idxReader{s: string(rec)}
	uid, err := r.readString()
	if err != nil {
		return nil, err
	}
	name, err := r.readString()
	if err != nil {
		return nil, err
	}
	status, err := r.readString()
	if err != nil {
		return nil, err
	}
	outcome, err := r.readString()
	if err != nil {
		return nil, err
	}
	desc, err := r.readString()
	if err != nil {
		return nil, err
	}
	role, err := r.readString()
	if err != nil {
		return nil, err
	}
	extraYAML, err := r.readString()
	if err != nil {
		return nil, err
	}
	numTags, err := r.readCount(1)
	if err != nil {
		return nil, err
	}
	var tags []string
	if numTags > 0 {
		tags = make([]string, numTags)
		for i := range tags {
			if tags[i], err = r.readString(); err != nil {
				return nil, err
			}
		}
	}
	createdAt, err := r.readTime()
	if err != nil {
		return nil, err
	}
	updatedAt, err := r.readTimePtr()
	if err != nil {
		return nil, err
	}
	closedAt, err := r.readTimePtr()
	if err != nil {
		return nil, err
	}
	outcomeAt, err := r.readTimePtr()
	if err != nil {
		return nil, err
	}
	due, err := r.readTimePtr()
	if err != nil {
		return nil, err
	}
	extraNodes, err := r.readString()
	if err != nil {
		return nil, err
	}
	if r.rem() != 0 {
		return nil, errCorruptIndex
	}

	f := &Felt{
		ID:              file.id,
		UID:             uid,
		Name:            name,
		Status:          status,
		Tags:            tags,
		CreatedAt:       createdAt,
		UpdatedAt:       updatedAt,
		ClosedAt:        closedAt,
		Outcome:         outcome,
		OutcomeAt:       outcomeAt,
		Due:             due,
		Description:     desc,
		Role:            role,
		ExtraFieldOrder: cf.ExtraFieldOrder,
		Path:            file.path,
		ReportPath:      file.reportPath,
		EntryPoint:      file.entryPoint,
		cachedExtraYAML: extraYAML,
		hasExtraYAML:    true,
	}
	if includeModTime {
		f.ModifiedAt = modTime
	}
	if decodeExtra && extraNodes != "" {
		extra, err := decodeExtraFields(extraNodes)
		if err != nil {
			return nil, err
		}
		f.ExtraFields = extra
	}
	return f, nil
}

// metaRecordUIDMatches checks the leading UID field directly in raw bytes.
func metaRecordUIDMatches(rec []byte, uid string) bool {
	r := byteReader{b: rec}
	rawUID, err := r.readSlice()
	if err != nil || len(rawUID) != len(uid) {
		return false
	}
	for i := range rawUID {
		a, b := rawUID[i], uid[i]
		if a == b {
			continue
		}
		if asciiLowerByte(a) != asciiLowerByte(b) {
			return false
		}
	}
	return true
}

// metaRecordMatchesSearch scans a fiber's searchable metadata fields directly
// in mmapped Section 1 bytes with zero heap allocations.
func metaRecordMatchesSearch(rec []byte, id string, m *FoldMatcher, hasSpecialFold bool) bool {
	if m.MatchString(id) {
		return true
	}
	match := m.MatchBytesASCII
	if hasSpecialFold {
		match = m.MatchBytes
	}
	r := byteReader{b: rec}
	uid, err := r.readSlice()
	if err != nil {
		return false
	}
	name, err := r.readSlice()
	if err != nil {
		return false
	}
	// Skip Status (not searched by plain query).
	if _, err := r.readSlice(); err != nil {
		return false
	}
	outcome, err := r.readSlice()
	if err != nil {
		return false
	}
	desc, err := r.readSlice()
	if err != nil {
		return false
	}
	role, err := r.readSlice()
	if err != nil {
		return false
	}
	extraYAML, err := r.readSlice()
	if err != nil {
		return false
	}
	return (len(name) > 0 && match(name)) ||
		(len(uid) > 0 && match(uid)) ||
		(len(outcome) > 0 && match(outcome)) ||
		(len(desc) > 0 && match(desc)) ||
		(len(role) > 0 && match(role)) ||
		(len(extraYAML) > 0 && match(extraYAML))
}

// --- Full FELTIDX2 file encoder & Section 0 decoder ---

// encodeTierIndexFile builds a complete FELTIDX2 file, sourcing each fiber's
// Section 1 and Section 2 bytes from MetaRaw/RefsRaw when present or copying
// untouched blobs from oldSec1/oldSec2.
func encodeTierIndexFile(idx *tierIndex, oldSec1, oldSec2 []byte) ([]byte, []byte, []byte, error) {
	sec1 := make([]byte, 0, len(oldSec1)+len(idx.Fibers)*64)
	sec2 := make([]byte, 0, len(oldSec2)+len(idx.Fibers)*32)

	for i := range idx.Fibers {
		f := &idx.Fibers[i]
		if f.Unparseable {
			f.MetaOff, f.MetaLen = 0, 0
			f.RefsOff, f.RefsLen = 0, 0
			continue
		}
		var metaBytes []byte
		if f.MetaRaw != nil {
			metaBytes = f.MetaRaw
		} else if uint64(f.MetaOff)+uint64(f.MetaLen) <= uint64(len(oldSec1)) {
			metaBytes = oldSec1[f.MetaOff : f.MetaOff+f.MetaLen]
		} else {
			return nil, nil, nil, errCorruptIndex
		}
		f.MetaOff = uint32(len(sec1))
		f.MetaLen = uint32(len(metaBytes))
		sec1 = append(sec1, metaBytes...)

		var refsBytes []byte
		if f.RefsRaw != nil {
			refsBytes = f.RefsRaw
		} else if uint64(f.RefsOff)+uint64(f.RefsLen) <= uint64(len(oldSec2)) {
			refsBytes = oldSec2[f.RefsOff : f.RefsOff+f.RefsLen]
		} else {
			return nil, nil, nil, errCorruptIndex
		}
		f.RefsOff = uint32(len(sec2))
		f.RefsLen = uint32(len(refsBytes))
		sec2 = append(sec2, refsBytes...)
	}

	sec0 := encodeSection0(idx)

	total := tierHeaderSize + len(sec0) + len(sec1) + len(sec2)
	out := make([]byte, total)
	copy(out[0:8], tierIndexMagic)
	binary.LittleEndian.PutUint64(out[8:16], idx.BodyPackID)
	binary.LittleEndian.PutUint64(out[16:24], uint64(idx.SnapshotTime.Unix()))
	binary.LittleEndian.PutUint32(out[24:28], uint32(idx.SnapshotTime.Nanosecond()))
	binary.LittleEndian.PutUint32(out[28:32], 0)
	binary.LittleEndian.PutUint32(out[32:36], uint32(len(sec0)))
	binary.LittleEndian.PutUint32(out[36:40], crc32.Checksum(sec0, crc32cTable))
	binary.LittleEndian.PutUint32(out[40:44], uint32(len(sec1)))
	binary.LittleEndian.PutUint32(out[44:48], crc32.Checksum(sec1, crc32cTable))
	binary.LittleEndian.PutUint32(out[48:52], uint32(len(sec2)))
	binary.LittleEndian.PutUint32(out[52:56], crc32.Checksum(sec2, crc32cTable))
	binary.LittleEndian.PutUint32(out[56:60], 0)
	binary.LittleEndian.PutUint32(out[60:64], crc32.Checksum(out[:60], crc32cTable))

	off := tierHeaderSize
	copy(out[off:], sec0)
	off += len(sec0)
	copy(out[off:], sec1)
	off += len(sec1)
	copy(out[off:], sec2)

	// Clear transient MetaRaw/RefsRaw now that sec1/sec2 hold everything.
	for i := range idx.Fibers {
		idx.Fibers[i].MetaRaw = nil
		idx.Fibers[i].RefsRaw = nil
	}

	s1Start := tierHeaderSize + len(sec0)
	s2Start := s1Start + len(sec1)
	return out, out[s1Start:s2Start], out[s2Start:], nil
}

func encodeSection0(idx *tierIndex) []byte {
	w := idxWriter{buf: make([]byte, 0, len(idx.Dirs)*96+len(idx.Fibers)*160+64)}
	w.writeString(idx.TierRoot)

	w.writeUvarint(uint64(len(idx.Dirs)))
	for i := range idx.Dirs {
		d := &idx.Dirs[i]
		w.writeString(d.Rel)
		w.writeStamp(d.Stamp)
		var flags byte
		if d.PermDenied {
			flags |= 1 << 0
		}
		w.writeByte(flags)
		w.writeString(d.ReportName)
		w.writeUvarint(uint64(len(d.Entries)))
		for _, e := range d.Entries {
			w.writeString(e.Name)
			w.writeByte(e.Kind)
			w.writeU32(uint32(e.TargetIdx))
		}
	}

	w.writeUvarint(uint64(len(idx.Fibers)))
	for i := range idx.Fibers {
		f := &idx.Fibers[i]
		w.writeString(f.InnerID)
		w.writeString(f.RelPath)
		w.writeString(f.ReportName)
		var flags byte
		if f.EntryPoint {
			flags |= 1 << 0
		}
		if f.Unparseable {
			flags |= 1 << 1
		}
		if f.HasLines {
			flags |= 1 << 2
		}
		flags |= (f.StatusCode & 0x07) << 3
		if f.HasSpecialFold {
			flags |= 1 << 6
		}
		w.writeByte(flags)
		w.writeStamp(f.Stamp)
		w.writeU16(f.NativeKeyMask)
		w.writeUvarint(uint64(len(f.ExtraFieldOrder)))
		for _, k := range f.ExtraFieldOrder {
			w.writeString(k)
		}
		w.writeU64(f.BodyOffset)
		w.writeU32(f.BodyLen)
		w.writeU32(f.MetaOff)
		w.writeU32(f.MetaLen)
		w.writeU32(f.RefsOff)
		w.writeU32(f.RefsLen)
	}
	return w.buf
}

func decodeTierHeader(raw []byte) (tierIndexHeader, error) {
	if len(raw) < tierHeaderSize {
		return tierIndexHeader{}, errCorruptIndex
	}
	if string(raw[0:8]) != tierIndexMagic {
		return tierIndexHeader{}, errCorruptIndex
	}
	wantHdrCRC := binary.LittleEndian.Uint32(raw[60:64])
	if crc32.Checksum(raw[:60], crc32cTable) != wantHdrCRC {
		return tierIndexHeader{}, errCorruptIndex
	}
	h := tierIndexHeader{
		BodyPackID:   binary.LittleEndian.Uint64(raw[8:16]),
		SnapshotTime: time.Unix(int64(binary.LittleEndian.Uint64(raw[16:24])), int64(binary.LittleEndian.Uint32(raw[24:28]))),
		Sec0Len:      binary.LittleEndian.Uint32(raw[32:36]),
		Sec0CRC:      binary.LittleEndian.Uint32(raw[36:40]),
		Sec1Len:      binary.LittleEndian.Uint32(raw[40:44]),
		Sec1CRC:      binary.LittleEndian.Uint32(raw[44:48]),
		Sec2Len:      binary.LittleEndian.Uint32(raw[48:52]),
		Sec2CRC:      binary.LittleEndian.Uint32(raw[52:56]),
	}
	total := uint64(tierHeaderSize) + uint64(h.Sec0Len) + uint64(h.Sec1Len) + uint64(h.Sec2Len)
	if total != uint64(len(raw)) {
		return tierIndexHeader{}, errCorruptIndex
	}
	return h, nil
}

func decodeTierSection0(raw []byte, h tierIndexHeader) (*tierIndex, error) {
	sec0 := raw[tierHeaderSize : tierHeaderSize+h.Sec0Len]
	if crc32.Checksum(sec0, crc32cTable) != h.Sec0CRC {
		return nil, errCorruptIndex
	}
	// Copy only Section 0 (~2 MB) into an owned string arena so Dir/FiberLoc
	// strings never alias the mmap.
	r := idxReader{s: string(sec0)}

	tierRoot, err := r.readString()
	if err != nil {
		return nil, err
	}
	numDirs, err := r.readCount(52)
	if err != nil {
		return nil, err
	}
	dirs := make([]cachedDir, numDirs)
	for i := range dirs {
		d := &dirs[i]
		if d.Rel, err = r.readString(); err != nil {
			return nil, err
		}
		if d.Stamp, err = r.readStamp(); err != nil {
			return nil, err
		}
		flags, err := r.readByte()
		if err != nil {
			return nil, err
		}
		d.PermDenied = flags&(1<<0) != 0
		if d.ReportName, err = r.readString(); err != nil {
			return nil, err
		}
		numEntries, err := r.readCount(6)
		if err != nil {
			return nil, err
		}
		if numEntries > 0 {
			d.Entries = make([]cachedDirEntry, numEntries)
			for j := range d.Entries {
				if d.Entries[j].Name, err = r.readString(); err != nil {
					return nil, err
				}
				if d.Entries[j].Kind, err = r.readByte(); err != nil {
					return nil, err
				}
				tidx, err := r.readU32()
				if err != nil {
					return nil, err
				}
				d.Entries[j].TargetIdx = int32(tidx)
			}
		}
	}

	numFibers, err := r.readCount(80)
	if err != nil {
		return nil, err
	}
	fibers := make([]cachedFiber, numFibers)
	for i := range fibers {
		f := &fibers[i]
		if f.InnerID, err = r.readString(); err != nil {
			return nil, err
		}
		if f.RelPath, err = r.readString(); err != nil {
			return nil, err
		}
		if f.ReportName, err = r.readString(); err != nil {
			return nil, err
		}
		flags, err := r.readByte()
		if err != nil {
			return nil, err
		}
		f.EntryPoint = flags&(1<<0) != 0
		f.Unparseable = flags&(1<<1) != 0
		f.HasLines = flags&(1<<2) != 0
		f.StatusCode = (flags >> 3) & 0x07
		f.HasSpecialFold = flags&(1<<6) != 0
		if f.Stamp, err = r.readStamp(); err != nil {
			return nil, err
		}
		if f.NativeKeyMask, err = r.readU16(); err != nil {
			return nil, err
		}
		numExtraKeys, err := r.readCount(1)
		if err != nil {
			return nil, err
		}
		if numExtraKeys > 0 {
			f.ExtraFieldOrder = make([]string, numExtraKeys)
			for j := range f.ExtraFieldOrder {
				if f.ExtraFieldOrder[j], err = r.readString(); err != nil {
					return nil, err
				}
			}
		}
		if f.BodyOffset, err = r.readU64(); err != nil {
			return nil, err
		}
		if f.BodyLen, err = r.readU32(); err != nil {
			return nil, err
		}
		if f.MetaOff, err = r.readU32(); err != nil {
			return nil, err
		}
		if f.MetaLen, err = r.readU32(); err != nil {
			return nil, err
		}
		if f.RefsOff, err = r.readU32(); err != nil {
			return nil, err
		}
		if f.RefsLen, err = r.readU32(); err != nil {
			return nil, err
		}
		if !f.Unparseable {
			if uint64(f.MetaOff)+uint64(f.MetaLen) > uint64(h.Sec1Len) ||
				uint64(f.RefsOff)+uint64(f.RefsLen) > uint64(h.Sec2Len) {
				return nil, errCorruptIndex
			}
		}
	}

	if r.rem() != 0 || len(dirs) == 0 {
		return nil, errCorruptIndex
	}
	for i := range dirs {
		for _, e := range dirs[i].Entries {
			switch e.Kind {
			case entryKindSubdir:
				if e.TargetIdx < 0 || int(e.TargetIdx) >= len(dirs) {
					return nil, errCorruptIndex
				}
			case entryKindFiber:
				if e.TargetIdx < 0 || int(e.TargetIdx) >= len(fibers) {
					return nil, errCorruptIndex
				}
			case entryKindSymlink, entryKindLoose:
			default:
				return nil, errCorruptIndex
			}
		}
	}

	return &tierIndex{
		TierRoot:     tierRoot,
		SnapshotTime: h.SnapshotTime,
		BodyPackID:   h.BodyPackID,
		Dirs:         dirs,
		Fibers:       fibers,
	}, nil
}

// --- Compact binary codec for ExtraFields (map[string]*yaml.Node) ---

var commonYAMLTags = [...]string{
	"", // 0 = custom tag string follows
	"!!str",
	"!!map",
	"!!seq",
	"!!int",
	"!!bool",
	"!!float",
	"!!null",
}

func yamlTagCode(tag string) byte {
	for i := 1; i < len(commonYAMLTags); i++ {
		if commonYAMLTags[i] == tag {
			return byte(i)
		}
	}
	return 0
}

func yamlKindCode(kind yaml.Kind) byte {
	switch kind {
	case yaml.DocumentNode:
		return 1
	case yaml.SequenceNode:
		return 2
	case yaml.MappingNode:
		return 3
	case yaml.ScalarNode:
		return 4
	case yaml.AliasNode:
		return 5
	default:
		return 0
	}
}

func yamlKindFromCode(code byte) (yaml.Kind, bool) {
	switch code {
	case 0:
		return 0, true
	case 1:
		return yaml.DocumentNode, true
	case 2:
		return yaml.SequenceNode, true
	case 3:
		return yaml.MappingNode, true
	case 4:
		return yaml.ScalarNode, true
	case 5:
		return yaml.AliasNode, true
	default:
		return 0, false
	}
}

func nodeHasAnchorOrAlias(n *yaml.Node) bool {
	if n == nil {
		return false
	}
	if n.Anchor != "" || n.Kind == yaml.AliasNode || n.Alias != nil {
		return true
	}
	for _, child := range n.Content {
		if nodeHasAnchorOrAlias(child) {
			return true
		}
	}
	return false
}

func countYAMLNodes(n *yaml.Node) (nodes, ptrs int) {
	if n == nil {
		return 0, 0
	}
	nodes = 1
	ptrs = len(n.Content)
	for _, child := range n.Content {
		cn, cp := countYAMLNodes(child)
		nodes += cn
		ptrs += cp
	}
	return nodes, ptrs
}

func encodeExtraFields(f *Felt) (string, error) {
	if len(f.ExtraFields) == 0 {
		return "", nil
	}
	keys := f.orderedExtraKeys()
	useRawYAML := false
	totalNodes, totalPtrs := 0, 0
	for _, k := range keys {
		n := f.ExtraFields[k]
		if n == nil {
			continue
		}
		if nodeHasAnchorOrAlias(n) {
			useRawYAML = true
			break
		}
		cn, cp := countYAMLNodes(n)
		totalNodes += cn
		totalPtrs += cp
	}
	if useRawYAML {
		mapping := &yaml.Node{Kind: yaml.MappingNode}
		for _, k := range keys {
			v := f.ExtraFields[k]
			if v == nil {
				continue
			}
			mapping.Content = append(mapping.Content,
				&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: k},
				v,
			)
		}
		raw, err := yaml.Marshal(mapping)
		if err != nil {
			return "", fmt.Errorf("marshaling extra fields with anchors: %w", err)
		}
		buf := make([]byte, 1+len(raw))
		buf[0] = 1
		copy(buf[1:], raw)
		return string(buf), nil
	}

	w := idxWriter{buf: make([]byte, 0, totalNodes*16+16)}
	w.writeByte(0)
	w.writeUvarint(uint64(totalNodes))
	w.writeUvarint(uint64(totalPtrs))
	nonNilKeys := 0
	for _, k := range keys {
		if f.ExtraFields[k] != nil {
			nonNilKeys++
		}
	}
	w.writeUvarint(uint64(nonNilKeys))
	for _, k := range keys {
		v := f.ExtraFields[k]
		if v == nil {
			continue
		}
		w.writeString(k)
		encodeYAMLNode(&w, v)
	}
	return string(w.buf), nil
}

func encodeYAMLNode(w *idxWriter, n *yaml.Node) {
	tagCode := yamlTagCode(n.Tag)
	hdr := yamlKindCode(n.Kind) | (tagCode << 3)
	hasStyle := n.Style != 0
	if hasStyle {
		hdr |= 1 << 6
	}
	hasComments := n.HeadComment != "" || n.LineComment != "" || n.FootComment != ""
	if hasComments {
		hdr |= 1 << 7
	}
	w.writeByte(hdr)
	if hasStyle {
		w.writeUvarint(uint64(n.Style))
	}
	if tagCode == 0 {
		w.writeString(n.Tag)
	}
	if hasComments {
		w.writeString(n.HeadComment)
		w.writeString(n.LineComment)
		w.writeString(n.FootComment)
	}
	if n.Kind == yaml.ScalarNode {
		w.writeString(n.Value)
		return
	}
	w.writeUvarint(uint64(len(n.Content)))
	for _, child := range n.Content {
		encodeYAMLNode(w, child)
	}
}

func decodeExtraFields(encoded string) (map[string]*yaml.Node, error) {
	if len(encoded) == 0 {
		return nil, nil
	}
	if encoded[0] == 1 {
		doc, err := frontmatterDocument([]byte(encoded[1:]))
		if err != nil {
			return nil, err
		}
		mapping, err := documentMapping(doc)
		if err != nil || mapping == nil {
			return nil, err
		}
		extra := make(map[string]*yaml.Node, len(mapping.Content)/2)
		for i := 0; i+1 < len(mapping.Content); i += 2 {
			extra[mapping.Content[i].Value] = mapping.Content[i+1]
		}
		return extra, nil
	}
	if encoded[0] != 0 {
		return nil, errCorruptIndex
	}

	r := idxReader{s: encoded, pos: 1}
	totalNodes, err := r.readCount(1)
	if err != nil {
		return nil, err
	}
	totalPtrs, err := r.readCount(1)
	if err != nil {
		return nil, err
	}
	numKeys, err := r.readCount(2)
	if err != nil {
		return nil, err
	}

	nodes := make([]yaml.Node, totalNodes)
	ptrs := make([]*yaml.Node, totalPtrs)
	nodeCursor := 0
	ptrCursor := 0

	var decodeNode func() (*yaml.Node, error)
	decodeNode = func() (*yaml.Node, error) {
		if nodeCursor >= len(nodes) {
			return nil, errCorruptIndex
		}
		hdr, err := r.readByte()
		if err != nil {
			return nil, err
		}
		kind, ok := yamlKindFromCode(hdr & 0x07)
		if !ok {
			return nil, errCorruptIndex
		}
		tagCode := (hdr >> 3) & 0x07
		hasStyle := hdr&(1<<6) != 0
		hasComments := hdr&(1<<7) != 0

		n := &nodes[nodeCursor]
		nodeCursor++
		n.Kind = kind

		if hasStyle {
			st, err := r.readUvarint()
			if err != nil {
				return nil, err
			}
			n.Style = yaml.Style(st)
		}
		if tagCode == 0 {
			if n.Tag, err = r.readString(); err != nil {
				return nil, err
			}
		} else {
			n.Tag = commonYAMLTags[tagCode]
		}
		if hasComments {
			if n.HeadComment, err = r.readString(); err != nil {
				return nil, err
			}
			if n.LineComment, err = r.readString(); err != nil {
				return nil, err
			}
			if n.FootComment, err = r.readString(); err != nil {
				return nil, err
			}
		}
		if kind == yaml.ScalarNode {
			if n.Value, err = r.readString(); err != nil {
				return nil, err
			}
			return n, nil
		}
		childCount, err := r.readUvarint()
		if err != nil || childCount > uint64(len(ptrs)-ptrCursor) {
			return nil, errCorruptIndex
		}
		if childCount > 0 {
			children := ptrs[ptrCursor : ptrCursor+int(childCount) : ptrCursor+int(childCount)]
			ptrCursor += int(childCount)
			for i := range children {
				child, err := decodeNode()
				if err != nil {
					return nil, err
				}
				children[i] = child
			}
			n.Content = children
		}
		return n, nil
	}

	extra := make(map[string]*yaml.Node, numKeys)
	for range numKeys {
		key, err := r.readString()
		if err != nil {
			return nil, err
		}
		val, err := decodeNode()
		if err != nil {
			return nil, err
		}
		extra[key] = val
	}
	if r.rem() != 0 {
		return nil, errCorruptIndex
	}
	return extra, nil
}

// couldResolveToBytes is a zero-allocation byte prefilter matching
// couldResolveTo for scanning mmapped Section 2 records.
func couldResolveToBytes(rawTarget []byte, targetID, targetBase string, external *ExternalRefs) bool {
	if len(rawTarget) == 0 {
		return false
	}
	// Fast path for clean targets (no whitespace, colon, dot-segments, or double slashes).
	if rawTarget[0] > ' ' && rawTarget[len(rawTarget)-1] > ' ' &&
		bytes.IndexByte(rawTarget, ':') < 0 &&
		bytes.IndexByte(rawTarget, '.') < 0 {
		slash := bytes.LastIndexByte(rawTarget, '/')
		if slash < 0 {
			// Single-segment target: exact basename or prefix of targetBase.
			if string(rawTarget) == targetBase {
				return true
			}
			return len(rawTarget) <= len(targetBase) && string(rawTarget) == targetBase[:len(rawTarget)]
		}
		base := rawTarget[slash+1:]
		if string(base) == targetBase {
			return true
		}
		if bytes.Contains([]byte(targetID), rawTarget) {
			return true
		}
		if external != nil {
			if local, ok := external.Localize(string(rawTarget)); ok {
				if !strings.Contains(local, "/") {
					return strings.HasPrefix(targetBase, local)
				}
				return strings.Contains(targetID, local)
			}
		}
		return false
	}
	return couldResolveTo(string(rawTarget), targetID, targetBase, external)
}
