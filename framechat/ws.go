package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	wsMagicGUID  = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
	wsMaxPayload = 16 << 20
	wsPingPeriod = 10 * time.Second
	wsPongWait   = 25 * time.Second // if client misses 2 pings (~25s), treat WS as dead and abort upstream
)

type wsConn struct {
	conn net.Conn
	br   *bufio.Reader
	bw   *bufio.Writer
	wmu  sync.Mutex
	dead bool
}

func upgradeWS(w http.ResponseWriter, r *http.Request) (*wsConn, error) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return nil, errors.New("bad method")
	}
	if !headerHasToken(r.Header, "Connection", "upgrade") || !strings.EqualFold(strings.TrimSpace(r.Header.Get("Upgrade")), "websocket") {
		http.Error(w, "upgrade required", http.StatusUpgradeRequired)
		return nil, errors.New("not websocket upgrade")
	}
	key := strings.TrimSpace(r.Header.Get("Sec-WebSocket-Key"))
	if key == "" {
		http.Error(w, "missing Sec-WebSocket-Key", http.StatusBadRequest)
		return nil, errors.New("missing key")
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "hijacking unsupported", http.StatusInternalServerError)
		return nil, errors.New("no hijacker")
	}
	conn, rw, err := hj.Hijack()
	if err != nil {
		return nil, err
	}
	if tc, ok := conn.(*net.TCPConn); ok {
		tc.SetNoDelay(true)
	}
	sum := sha1.Sum([]byte(key + wsMagicGUID))
	accept := base64.StdEncoding.EncodeToString(sum[:])
	resp := "HTTP/1.1 101 Switching Protocols\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Accept: " + accept + "\r\n\r\n"
	if _, err := rw.WriteString(resp); err != nil {
		conn.Close()
		return nil, err
	}
	if err := rw.Flush(); err != nil {
		conn.Close()
		return nil, err
	}
	return &wsConn{conn: conn, br: rw.Reader, bw: rw.Writer}, nil
}

func headerHasToken(h http.Header, name, token string) bool {
	for _, v := range h.Values(name) {
		for _, part := range strings.Split(v, ",") {
			if strings.EqualFold(strings.TrimSpace(part), token) {
				return true
			}
		}
	}
	return false
}

func (c *wsConn) writeFrame(opcode byte, payload []byte) error {
	c.wmu.Lock()
	defer c.wmu.Unlock()
	if c.dead {
		return net.ErrClosed
	}
	c.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	var hdr [10]byte
	hdr[0] = 0x80 | (opcode & 0x0f)
	n := len(payload)
	hl := 2
	switch {
	case n < 126:
		hdr[1] = byte(n)
	case n <= 0xffff:
		hdr[1] = 126
		binary.BigEndian.PutUint16(hdr[2:4], uint16(n))
		hl = 4
	default:
		hdr[1] = 127
		binary.BigEndian.PutUint64(hdr[2:10], uint64(n))
		hl = 10
	}
	if _, err := c.bw.Write(hdr[:hl]); err != nil {
		c.dead = true
		return err
	}
	if n > 0 {
		if _, err := c.bw.Write(payload); err != nil {
			c.dead = true
			return err
		}
	}
	if err := c.bw.Flush(); err != nil {
		c.dead = true
		return err
	}
	return nil
}

func (c *wsConn) sendJSON(v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return c.writeFrame(0x1, b)
}

func (c *wsConn) close() {
	c.wmu.Lock()
	if !c.dead {
		c.dead = true
		c.conn.SetWriteDeadline(time.Now().Add(time.Second))
		c.bw.Write([]byte{0x88, 0x00})
		c.bw.Flush()
	}
	c.wmu.Unlock()
	c.conn.Close()
}

// readMessage reads one complete client message, extending the read deadline on
// any incoming frame (including Pong replies to server keepalive pings).
// If the client dies silently (phone sleep / dropped network), the read deadline
// expires and triggers immediate cancellation of any active upstream generation.
func (c *wsConn) readMessage(pongWait time.Duration) ([]byte, error) {
	var msg []byte
	for {
		c.conn.SetReadDeadline(time.Now().Add(pongWait))
		var h [2]byte
		if _, err := io.ReadFull(c.br, h[:]); err != nil {
			return nil, err
		}
		fin := h[0]&0x80 != 0
		op := h[0] & 0x0f
		masked := h[1]&0x80 != 0
		ln := uint64(h[1] & 0x7f)
		switch ln {
		case 126:
			var ext [2]byte
			if _, err := io.ReadFull(c.br, ext[:]); err != nil {
				return nil, err
			}
			ln = uint64(binary.BigEndian.Uint16(ext[:]))
		case 127:
			var ext [8]byte
			if _, err := io.ReadFull(c.br, ext[:]); err != nil {
				return nil, err
			}
			ln = binary.BigEndian.Uint64(ext[:])
		}
		if ln > wsMaxPayload || uint64(len(msg))+ln > wsMaxPayload {
			return nil, errors.New("frame too large")
		}
		var mask [4]byte
		if masked {
			if _, err := io.ReadFull(c.br, mask[:]); err != nil {
				return nil, err
			}
		}
		buf := make([]byte, ln)
		if ln > 0 {
			if _, err := io.ReadFull(c.br, buf); err != nil {
				return nil, err
			}
			if masked {
				for i := range buf {
					buf[i] ^= mask[i&3]
				}
			}
		}
		switch op {
		case 0x8: // Close
			return nil, io.EOF
		case 0x9: // Ping -> reply Pong
			_ = c.writeFrame(0xA, buf)
			continue
		case 0xA: // Pong -> client is alive
			continue
		case 0x0, 0x1, 0x2:
			msg = append(msg, buf...)
			if fin {
				return msg, nil
			}
		default:
			return nil, fmt.Errorf("unsupported opcode %d", op)
		}
	}
}

type wsChatMsg struct {
	ID     int64           `json:"id"`
	Cancel bool            `json:"cancel"`
	Body   json.RawMessage `json:"body"`
}

// handleWS serves persistent bidirectional chat streaming over /api/ws.
// - Explicit {"id": N, "cancel": true} cancels the in-flight generation immediately.
// - Closing the tab, losing signal, or missing keepalive Pongs aborts the upstream
//   llama-server request immediately so the single GPU slot is never stuck.
// - Starting a new chat also supersedes any previous active generation on the slot.
func (s *server) handleWS(w http.ResponseWriter, r *http.Request) {
	ws, err := upgradeWS(w, r)
	if err != nil {
		return
	}
	defer ws.close()

	pingPeriod := s.wsPingPeriod
	if pingPeriod <= 0 {
		pingPeriod = wsPingPeriod
	}
	pongWait := s.wsPongWait
	if pongWait <= 0 {
		pongWait = wsPongWait
	}

	connCtx, connCancel := context.WithCancel(context.Background())
	defer connCancel()

	// Periodic ping + write-error watchdog: guarantees dead/sleeping clients abort promptly.
	go func() {
		tk := time.NewTicker(pingPeriod)
		defer tk.Stop()
		for {
			select {
			case <-connCtx.Done():
				return
			case <-tk.C:
				if ws.writeFrame(0x9, nil) != nil {
					connCancel()
					ws.conn.Close()
					return
				}
			}
		}
	}()

	var (
		mu       sync.Mutex
		activeID int64
		cancelFn context.CancelFunc
	)
	cancelLocal := func() {
		mu.Lock()
		if cancelFn != nil {
			cancelFn()
			cancelFn = nil
		}
		mu.Unlock()
	}
	defer cancelLocal()

	for {
		raw, err := ws.readMessage(pongWait)
		if err != nil {
			// WS closed or timed out waiting for Pong -> cancel upstream immediately!
			cancelLocal()
			connCancel()
			return
		}
		var m wsChatMsg
		if err := json.Unmarshal(raw, &m); err != nil {
			_ = ws.sendJSON(map[string]any{"error": "bad json"})
			continue
		}
		if m.Cancel {
			mu.Lock()
			if m.ID == 0 || m.ID == activeID {
				if cancelFn != nil {
					cancelFn()
					cancelFn = nil
				}
			}
			mu.Unlock()
			continue
		}
		if len(m.Body) == 0 {
			_ = ws.sendJSON(map[string]any{"id": m.ID, "error": "missing body"})
			continue
		}

		// Cancel any previous generation (both on this connection and globally on the single GPU slot).
		jobCtx, jobCancel := s.claimSlot(connCtx)
		mu.Lock()
		if cancelFn != nil {
			cancelFn()
		}
		activeID = m.ID
		cancelFn = jobCancel
		mu.Unlock()

		reqID := m.ID
		body := append([]byte(nil), m.Body...)
		go func() {
			defer jobCancel()
			s.streamUpstreamWS(jobCtx, body, func(ev map[string]any) bool {
				if jobCtx.Err() != nil {
					return false
				}
				ev["id"] = reqID
				if ws.sendJSON(ev) != nil {
					// Write failed -> client disconnected; abort upstream right now!
					jobCancel()
					connCancel()
					ws.conn.Close()
					return false
				}
				return true
			})
		}()
	}
}

func (s *server) streamUpstreamWS(ctx context.Context, body []byte, emit func(map[string]any) bool) {
	tracker := s.startTurn("ws", body)
	var turnErr string
	defer func() {
		tracker.finish(ctx.Err() != nil, turnErr)
	}()

	upReq, err := http.NewRequestWithContext(ctx, http.MethodPost, s.upstream+"/v1/chat/completions", bytes.NewReader(body))
	if err != nil {
		turnErr = err.Error()
		emit(map[string]any{"error": err.Error()})
		return
	}
	upReq.Header.Set("Content-Type", "application/json")
	upReq.Header.Set("Accept", "text/event-stream")

	resp, err := s.client.Do(upReq)
	if err != nil {
		if ctx.Err() == nil {
			turnErr = "upstream error: " + err.Error()
			emit(map[string]any{"error": turnErr})
		}
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		turnErr = fmt.Sprintf("HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(b)))
		if ctx.Err() == nil {
			emit(map[string]any{"error": turnErr})
		}
		return
	}

	br := bufio.NewReaderSize(resp.Body, 4096)
	for {
		line, rerr := br.ReadBytes('\n')
		if len(line) > 0 {
			trimmed := bytes.TrimSpace(line)
			if bytes.HasPrefix(trimmed, []byte("data:")) {
				payload := bytes.TrimSpace(trimmed[5:])
				if bytes.Equal(payload, []byte("[DONE]")) {
					emit(map[string]any{"done": true})
					return
				}
				if len(payload) > 0 {
					tracker.observeChunk(payload)
					if !emit(map[string]any{"chunk": json.RawMessage(payload)}) {
						return
					}
				}
			}
		}
		if rerr != nil {
			if rerr == io.EOF && ctx.Err() == nil {
				emit(map[string]any{"done": true})
			} else if rerr != io.EOF {
				turnErr = rerr.Error()
			}
			return
		}
	}
}
