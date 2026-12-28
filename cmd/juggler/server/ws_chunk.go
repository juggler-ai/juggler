//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

package server

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/buger/jsonparser"
	"github.com/gorilla/websocket"
)

// A WebSocket message has no size limit on the wire, but every client library
// imposes one on what it will accept, and the server has no way to discover it.
// Node's built-in WebSocket (undici, which is what the headless engine host
// runs on) defaults to 128 MiB and answers anything larger with a close 1009
// before it has read a single byte of the payload. Nothing recovers from that
// on its own: the client reconnects, the server re-sends the same message, and
// the conversation is unusable for as long as it stays that size.
//
// So a message that is too big for any plausible client is split here, and the
// client puts it back together. The frames are binary because the payload being
// carried is UTF-8 text: slicing text into JSON string fields would mean
// respecting rune boundaries and re-escaping every slice — a second full pass
// over a payload whose size is the entire problem — where raw bytes need
// neither, and the client decodes UTF-8 once at the end.
//
//	magic   4 bytes   "JGC1"
//	kind    1 byte    what the reassembled bytes are (see wsChunkKind*)
//	id      8 bytes   uint64 BE, unique per connection
//	index   4 bytes   uint32 BE
//	total   4 bytes   uint32 BE
//	data    remainder
//
// Concatenating every frame's data in index order reproduces the original
// payload byte for byte.
const (
	wsChunkHeaderSize = 21

	// wsChunkKindText marks reassembled bytes that are a UTF-8 text message —
	// what an unchunked send would have written as websocket.TextMessage.
	wsChunkKindText byte = 0

	// wsChunkKindBinary marks reassembled bytes that are themselves a binary
	// message and must not be decoded as text.
	wsChunkKindBinary byte = 1

	// wsChunkThreshold is the largest message written whole. Above it the
	// message is split into pieces of this size.
	//
	// Ordinary traffic is nowhere near it — sync deltas, status, tool output
	// chunks are kilobytes — so nothing on the hot path pays for this at all.
	// What it has to clear is the full-state resync of a large conversation,
	// which runs to megabytes and has no upper bound but the document's size.
	//
	// 8 MiB is chosen from both ends: far enough above ordinary traffic that
	// chunking stays an exceptional path worth logging when it happens, and far
	// enough below the smallest client ceiling known (undici's 128 MiB) that a
	// client with a stricter limit still has an order of magnitude of headroom.
	// It also keeps the frame count sane — a 100 MB document is 13 frames, not
	// the thousands a 16 KiB chunker would produce. That is the trade a
	// connection that compresses makes regardless (wsDeflatedChunkSize), where
	// a frame's size is bounded by what WebKit accepts, not by count.
	wsChunkThreshold = 8 * 1024 * 1024

	// wsDeflatedChunkSize is the chunk size on a connection that compresses
	// (WSClient.deflates), and the largest binary message it writes whole.
	//
	// WebKit — every Juggler window — fails a permessage-deflate connection
	// (close 1002) on a compressed binary message split across frames, once
	// any compressed text message has come before it: it delivers the first
	// 64 KiB and drops the link. gorilla splits a compressed message as soon as
	// it outgrows the write buffer (wsWriteBufferSize), and there is no asking it
	// not to. So on such a connection no binary message may outgrow that buffer
	// even incompressible, and a larger one goes as chunks of this size, each
	// compressed on its own and each one frame. Text is not affected, and is
	// still written whole up to wsChunkThreshold.
	wsDeflatedChunkSize = 16 * 1024
)

var wsChunkMagic = [4]byte{'J', 'G', 'C', '1'}

// wsChunkHeader is the fixed part of a chunk frame.
type wsChunkHeader struct {
	kind  byte
	id    uint64
	index uint32
	total uint32
}

// encodeWSChunkHeader writes h into dst, which must be at least
// wsChunkHeaderSize long.
func encodeWSChunkHeader(dst []byte, h wsChunkHeader) {
	copy(dst[0:4], wsChunkMagic[:])
	dst[4] = h.kind
	binary.BigEndian.PutUint64(dst[5:13], h.id)
	binary.BigEndian.PutUint32(dst[13:17], h.index)
	binary.BigEndian.PutUint32(dst[17:21], h.total)
}

// wsChunkCount is how many frames a payload of this size splits into, at
// chunkSize bytes a frame.
func wsChunkCount(payloadLen, chunkSize int) int {
	if payloadLen <= 0 {
		return 1
	}
	return (payloadLen + chunkSize - 1) / chunkSize
}

// chunkSize is how much of a payload one chunk frame carries on this
// connection.
func (c *WSClient) chunkSize() int {
	if c.deflates {
		return wsDeflatedChunkSize
	}
	return wsChunkThreshold
}

// offersDeflate reports whether an upgrade request offers permessage-deflate,
// which is when gorilla agrees it for an upgrader that allows compression: the
// connection compresses only then, whatever the peer is.
func offersDeflate(r *http.Request) bool {
	for _, line := range r.Header.Values("Sec-WebSocket-Extensions") {
		for _, ext := range strings.Split(line, ",") {
			name, _, _ := strings.Cut(ext, ";")
			if strings.EqualFold(strings.TrimSpace(name), "permessage-deflate") {
				return true
			}
		}
	}
	return false
}

// writesWhole reports whether a message of this size and type goes as one
// message on this connection, rather than as chunks.
func (c *WSClient) writesWhole(size int, binary bool) bool {
	if binary && c.deflates {
		return size <= wsDeflatedChunkSize
	}
	return size <= wsChunkThreshold
}

// writeChunked writes one oversized payload as a run of chunk frames. orderKey
// is the payload's wsOrderKey: what may overtake the run between its frames
// (letOvertake).
//
// Only writePump calls it (through writeOne), so the one-writer-per-connection
// rule gorilla requires still holds. The frames of one run go in index order,
// but they need not be contiguous: whole messages that may overtake the run are
// written between them, and the client places each frame by its run's id and
// index, so nothing between two frames disturbs the run.
//
// Each frame is written through NextWriter and two Writes — the header, then a
// slice of the caller's payload — so nothing the size of the payload is copied
// or allocated on the way out. The write deadline is armed per frame rather
// than once for the whole run: a run is exactly as many independent writes as
// it has frames, and holding one deadline across all of them would give a large
// document less time per byte the larger it got.
func (c *WSClient) writeChunked(payload []byte, kind byte, orderKey string) error {
	c.chunkSeq++
	id := c.chunkSeq
	size := c.chunkSize()
	total := wsChunkCount(len(payload), size)

	var header [wsChunkHeaderSize]byte
	for index := 0; index < total; index++ {
		start := index * size
		end := start + size
		if end > len(payload) {
			end = len(payload)
		}
		encodeWSChunkHeader(header[:], wsChunkHeader{
			kind:  kind,
			id:    id,
			index: uint32(index),
			total: uint32(total),
		})

		_ = c.conn.SetWriteDeadline(time.Now().Add(wsWriteTimeout))
		w, err := c.conn.NextWriter(websocket.BinaryMessage)
		if err != nil {
			return err
		}
		if _, err = w.Write(header[:]); err != nil {
			_ = w.Close()
			return err
		}
		if _, err = w.Write(payload[start:end]); err != nil {
			_ = w.Close()
			return err
		}
		if err = w.Close(); err != nil {
			return err
		}
		if index < total-1 && !c.letOvertake(orderKey) {
			return errOvertakeFailed
		}
	}
	return nil
}

// errOvertakeFailed ends a chunk run whose connection failed while writing a
// message that overtook it. writeOne has already reported that failure, and the
// connection can carry nothing more, so the run ends without a second report.
var errOvertakeFailed = errors.New("a message overtaking a chunk run failed to write")

// On a slow link a chunk run takes minutes — a full-state sync of a large
// conversation to a phone, say. Were everything queued behind it to wait for
// all of it — the server's heartbeat, which the viewer's stall watchdog judges
// the link by, and every other conversation's traffic — one large transfer
// would freeze the whole link, and the watchdog could take a live link for a
// dead one.
//
// So between a run's frames the writer takes what is queued and writes at once
// whatever may safely overtake the run. The rest is held, in order, and written
// as soon as the run is done, before anything more is taken from the queue
// (writeHeld). What may overtake:
//
//   - control traffic that nothing builds on and that builds on nothing — the
//     heartbeat — always;
//   - a small message for another conversation, unless a held message may
//     concern that conversation too.
//
// Anything for the run's own conversation keeps its place behind it: a delta
// applied before the state it builds on is parked in Yjs as pending, and a
// ready overtaking the initial sync would let the loader go on early. So does
// anything that names no conversation (it may concern any of them), anything
// too big to write whole (a run of its own nested inside this one), and
// anything behind a held message that may concern it. Conversations' streams
// are independent of one another, which is the whole of what makes overtaking
// safe; within each stream and for everything unlabelled, the order is the
// order the queue delivered.

// heldWrite is a message a chunk run's drain took from the queue that could not
// overtake the run, with its wsOrderKey.
type heldWrite struct {
	msg      wsMessage
	orderKey string
}

// wsOrderKey reads which ordering stream a payload belongs to: its
// conversation, or "" for one that names none and so may concern any. control
// is true for a message with no place in any stream (the heartbeat).
//
// It reads only what is cheap to reach: a Yjs frame's header, or the top-level
// type and conversationId a JSON message carries near its front (every producer
// emits them before any bulk, as describeWSMessage relies on too).
func wsOrderKey(payload []byte, binary bool) (key string, control bool) {
	if binary {
		if f, err := parseYjsFrame(payload); err == nil {
			return f.convID, false
		}
		return "", false
	}
	if msgType, err := jsonparser.GetString(payload, "type"); err == nil && msgType == string(frameHeartbeat) {
		return "", true
	}
	if conv, err := jsonparser.GetString(payload, "conversationId"); err == nil {
		return conv, false
	}
	return "", false
}

// letOvertake takes what is queued without waiting, writes each message that
// may overtake the run whose wsOrderKey is runKey, and holds the rest for
// writeHeld. It reports whether the connection can still be written.
//
// It takes no more once cap(send) messages are held, so a run holds at most
// one queue's worth beyond the queue itself, and a producer that outpaces the
// link still meets backpressure: the queue fills and its sends block.
func (c *WSClient) letOvertake(runKey string) bool {
	for len(c.held) < cap(c.send) {
		var msg wsMessage
		select {
		case msg = <-c.send:
		default:
			return true
		}
		if msg.raw == nil {
			payload, err := json.Marshal(msg.json)
			if err != nil {
				// Held as it is; writeOne reports the failure when it comes round.
				c.hold(msg, "")
				continue
			}
			msg = wsMessage{raw: payload}
		}
		key, control := wsOrderKey(msg.raw, msg.binary)
		overtakes := control || (key != "" && key != runKey &&
			c.heldKeys[key] == 0 && c.heldKeys[""] == 0 &&
			c.writesWhole(len(msg.raw), msg.binary))
		if !overtakes {
			c.hold(msg, key)
			continue
		}
		if !c.writeOne(msg) {
			return false
		}
	}
	return true
}

// hold queues msg behind the current chunk run.
func (c *WSClient) hold(msg wsMessage, orderKey string) {
	if c.heldKeys == nil {
		c.heldKeys = make(map[string]int)
	}
	c.held = append(c.held, heldWrite{msg: msg, orderKey: orderKey})
	c.heldKeys[orderKey]++
}

// writeHeld writes, in order, every message held behind a chunk run, reporting
// whether the pump may continue. A held message may itself be chunked, holding
// more behind it; those join the end of the line.
func (c *WSClient) writeHeld() bool {
	for len(c.held) > 0 {
		next := c.held[0]
		c.held[0] = heldWrite{}
		c.held = c.held[1:]
		if c.heldKeys[next.orderKey]--; c.heldKeys[next.orderKey] == 0 {
			delete(c.heldKeys, next.orderKey)
		}
		if !c.writeOne(next.msg) {
			return false
		}
	}
	c.held = nil
	return true
}
