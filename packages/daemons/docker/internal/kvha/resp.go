package kvha

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
	"time"
)

// conn is a minimal RESP2 client: commands as arrays of bulk strings,
// replies as simple strings, errors, integers, bulk strings and arrays.
type conn struct {
	net.Conn
	r *bufio.Reader
}

func newConn(c net.Conn, timeout time.Duration) *conn {
	_ = c.SetDeadline(time.Now().Add(timeout))
	return &conn{Conn: c, r: bufio.NewReader(c)}
}

// errorReply is an error the server answered.
type errorReply string

func (e errorReply) Error() string { return string(e) }

func (c *conn) do(args ...string) (any, error) {
	var b strings.Builder
	b.WriteString("*" + strconv.Itoa(len(args)) + "\r\n")
	for _, arg := range args {
		b.WriteString("$" + strconv.Itoa(len(arg)) + "\r\n" + arg + "\r\n")
	}
	if _, err := io.WriteString(c.Conn, b.String()); err != nil {
		return nil, err
	}
	return c.read()
}

// Bounds on one reply. The replies this client reads (INFO sections, ROLE, ACL LIST) stay far below them; a peer that
// sends more is not a key-value server this engine manages, and its reply is refused before anything is allocated
// for it.
const (
	maxReplyLine     = 64 << 10 // a status, error or integer line, or a length header
	maxReplyBulk     = 32 << 20 // one bulk string
	maxReplyElements = 1 << 20  // the elements of one array
	maxReplyDepth    = 8        // arrays inside arrays
	maxReplyBytes    = 64 << 20 // everything one reply carries

	replyElementCost = 16 // what an array element counts against maxReplyBytes besides its own bytes
)

var errReplyTooLarge = errors.New("reply exceeds the size this client reads")

func (c *conn) read() (any, error) {
	budget := maxReplyBytes
	return c.readValue(0, &budget)
}

// readLine reads one CRLF-terminated line of at most maxReplyLine bytes.
func (c *conn) readLine(budget *int) (string, error) {
	var line []byte
	for {
		chunk, err := c.r.ReadSlice('\n')
		if len(line)+len(chunk) > maxReplyLine {
			return "", errReplyTooLarge
		}
		line = append(line, chunk...)
		if err == nil {
			break
		}
		if !errors.Is(err, bufio.ErrBufferFull) {
			return "", err
		}
	}
	if *budget -= len(line); *budget < 0 {
		return "", errReplyTooLarge
	}
	return strings.TrimRight(string(line), "\r\n"), nil
}

// replyLength parses the length of a bulk string or an array: -1 (a null reply) or 0 to limit.
func replyLength(text string, limit int) (int, error) {
	n, err := strconv.ParseInt(text, 10, 64)
	if err != nil {
		return 0, err
	}
	if n < -1 {
		return 0, fmt.Errorf("invalid reply length %d", n)
	}
	if n > int64(limit) {
		return 0, errReplyTooLarge
	}
	return int(n), nil
}

func (c *conn) readValue(depth int, budget *int) (any, error) {
	line, err := c.readLine(budget)
	if err != nil {
		return nil, err
	}
	if line == "" {
		return nil, errors.New("empty reply")
	}
	switch line[0] {
	case '+':
		return line[1:], nil
	case '-':
		return nil, errorReply(line[1:])
	case ':':
		return strconv.ParseInt(line[1:], 10, 64)
	case '$':
		n, err := replyLength(line[1:], maxReplyBulk)
		if err != nil {
			return nil, err
		}
		if n < 0 {
			return nil, nil
		}
		if *budget -= n + 2; *budget < 0 {
			return nil, errReplyTooLarge
		}
		buf := make([]byte, n+2)
		if _, err := io.ReadFull(c.r, buf); err != nil {
			return nil, err
		}
		if buf[n] != '\r' || buf[n+1] != '\n' {
			return nil, errors.New("bulk reply without its CRLF")
		}
		return string(buf[:n]), nil
	case '*':
		n, err := replyLength(line[1:], maxReplyElements)
		if err != nil {
			return nil, err
		}
		if n < 0 {
			return nil, nil
		}
		if depth >= maxReplyDepth {
			return nil, errReplyTooLarge
		}
		// Each element costs the reader its slot as well as its bytes.
		if *budget -= n * replyElementCost; *budget < 0 {
			return nil, errReplyTooLarge
		}
		out := make([]any, 0, min(n, 1024))
		for range n {
			item, err := c.readValue(depth+1, budget)
			if err != nil {
				return nil, err
			}
			out = append(out, item)
		}
		return out, nil
	}
	return nil, fmt.Errorf("unexpected reply %q", line)
}

func (c *conn) str(args ...string) (string, error) {
	reply, err := c.do(args...)
	if err != nil {
		return "", err
	}
	s, ok := reply.(string)
	if !ok {
		return "", fmt.Errorf("unexpected reply to %s", args[0])
	}
	return s, nil
}

func (c *conn) strings(args ...string) ([]string, error) {
	reply, err := c.do(args...)
	if err != nil {
		return nil, err
	}
	items, ok := reply.([]any)
	if !ok {
		return nil, fmt.Errorf("unexpected reply to %s", args[0])
	}
	out := make([]string, 0, len(items))
	for _, item := range items {
		s, _ := item.(string)
		out = append(out, s)
	}
	return out, nil
}

// parseInfo reads an INFO section into key/value pairs.
func parseInfo(text string) map[string]string {
	out := map[string]string{}
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || line[0] == '#' {
			continue
		}
		key, value, ok := strings.Cut(line, ":")
		if ok {
			out[key] = value
		}
	}
	return out
}

// replicaInfo is one "slaveN:ip=...,port=...,state=...,offset=...,lag=..." line.
type replicaInfo struct {
	IP     string
	State  string
	Offset int64
	Lag    int64
}

func parseReplicas(info map[string]string) []replicaInfo {
	var out []replicaInfo
	for key, value := range info {
		if !strings.HasPrefix(key, "slave") {
			continue
		}
		if _, err := strconv.Atoi(strings.TrimPrefix(key, "slave")); err != nil {
			continue
		}
		replica := replicaInfo{}
		for _, field := range strings.Split(value, ",") {
			k, v, _ := strings.Cut(field, "=")
			switch k {
			case "ip":
				replica.IP = v
			case "state":
				replica.State = v
			case "offset":
				replica.Offset, _ = strconv.ParseInt(v, 10, 64)
			case "lag":
				replica.Lag, _ = strconv.ParseInt(v, 10, 64)
			}
		}
		out = append(out, replica)
	}
	return out
}
