package main

import (
	"bufio"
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
	wsMaxPayload = 16 << 20 // 16 MiB (matches HTTP image limit)
	wsPingPeriod = 30 * time.Second
)

// wsConn is a minimal, zero-dependency RFC 6455 WebSocket connection over a
// hijacked net.Conn with serialized frame writes and TCP_NODELAY.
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
	c.conn.SetWriteDeadline(time.Now().Add(15 * time.Second))
	var hdr [10]byte
	hdr[0] = 0x80 | (opcode & 0x0f) // FIN=1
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
		c.bw.Write([]byte{0x88, 0x00}) // Close frame
		c.bw.Flush()
	}
	c.wmu.Unlock()
	c.conn.Close()
}

// readMessage reads one complete text message, answering pings and reassembling fragments.
func (c *wsConn) readMessage() ([]byte, error) {
	var msg []byte
	for {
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
		case 0x9: // Ping -> reply Pong immediately
			_ = c.writeFrame(0xA, buf)
			continue
		case 0xA: // Pong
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

type wsClientMsg struct {
	ID     int64  `json:"id"`
	Cancel bool   `json:"cancel"`
	Warm   bool   `json:"warm"`
	Text   string `json:"text"`
	From   string `json:"from"`
	To     string `json:"to"`
	Style  string `json:"style"`
	Mode   string `json:"mode"`
	Image  string `json:"image"`
}

// wsTranslate serves persistent bidirectional translation streaming over /api/ws.
// Each new request immediately cancels any previous in-flight translation on the
// same connection in a single packet, avoiding per-keystroke HTTP setup and abort latency.
func (g *gateway) wsTranslate(w http.ResponseWriter, r *http.Request) {
	ws, err := upgradeWS(w, r)
	if err != nil {
		return
	}
	defer ws.close()

	connCtx, connCancel := context.WithCancel(context.Background())
	defer connCancel()

	// Keepalive pings prevent Cloudflare/mobile NAT idle timeouts (~100s).
	go func() {
		tk := time.NewTicker(wsPingPeriod)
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
	cancelActive := func() {
		mu.Lock()
		if cancelFn != nil {
			cancelFn()
			cancelFn = nil
		}
		mu.Unlock()
	}
	defer cancelActive()

	for {
		raw, err := ws.readMessage()
		if err != nil {
			return
		}
		var m wsClientMsg
		if err := json.Unmarshal(raw, &m); err != nil {
			_ = ws.sendJSON(map[string]any{"error": "bad json"})
			continue
		}
		if m.Warm {
			go g.warm(false)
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

		// Supersede any in-flight job immediately before starting the new one.
		jobCtx, jobCancel := context.WithCancel(connCtx)
		mu.Lock()
		if cancelFn != nil {
			cancelFn()
		}
		activeID = m.ID
		cancelFn = jobCancel
		mu.Unlock()

		j, err := g.validateJob(apiRequest{
			Text:  m.Text,
			From:  m.From,
			To:    m.To,
			Style: m.Style,
			Mode:  m.Mode,
			Image: m.Image,
		})
		if err != nil {
			jobCancel()
			_ = ws.sendJSON(map[string]any{"id": m.ID, "error": err.Error()})
			continue
		}

		reqID := m.ID
		go func() {
			defer jobCancel()
			g.runJob(jobCtx, j, func(ev map[string]any) {
				if jobCtx.Err() != nil {
					return
				}
				ev["id"] = reqID
				if ws.sendJSON(ev) != nil {
					connCancel()
				}
			})
		}()
	}
}
