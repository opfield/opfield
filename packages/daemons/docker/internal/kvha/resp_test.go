package kvha

import (
	"bufio"
	"bytes"
	"errors"
	"reflect"
	"strings"
	"testing"
)

func readReply(data string) (any, error) {
	c := &conn{r: bufio.NewReader(strings.NewReader(data))}
	return c.read()
}

func TestReadsTheRepliesTheEngineUses(t *testing.T) {
	cases := map[string]any{
		"+OK\r\n":                     "OK",
		":42\r\n":                     int64(42),
		"$5\r\nhello\r\n":             "hello",
		"$0\r\n\r\n":                  "",
		"$-1\r\n":                     nil,
		"*-1\r\n":                     nil,
		"*0\r\n":                      []any{},
		"*2\r\n$4\r\nuser\r\n+on\r\n": []any{"user", "on"},
		// ROLE of a primary: its offset and one replica.
		"*3\r\n$6\r\nmaster\r\n:3129659\r\n*1\r\n*3\r\n$9\r\n127.0.0.1\r\n$4\r\n9001\r\n$7\r\n3129242\r\n": []any{
			"master", int64(3129659), []any{[]any{"127.0.0.1", "9001", "3129242"}},
		},
	}
	for data, want := range cases {
		got, err := readReply(data)
		if err != nil {
			t.Fatalf("%q: %v", data, err)
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("%q: got %#v, want %#v", data, got, want)
		}
	}
	if _, err := readReply("-ERR wrong\r\n"); err == nil || err.Error() != "ERR wrong" {
		t.Fatalf("error reply: %v", err)
	}
}

func TestRefusesALengthBeyondWhatItReads(t *testing.T) {
	for _, data := range []string{
		"*1125899906842624\r\n",
		"$70368744177664\r\n",
		"$9223372036854775807\r\n",
		"*9223372036854775807\r\n",
		"$99999999999999999999\r\n",
		"$33554433\r\n",
		"*1048577\r\n",
	} {
		if _, err := readReply(data); err == nil {
			t.Fatalf("%q was read", data)
		}
	}
	for _, data := range []string{"$-2\r\n", "*-5\r\n", "$abc\r\n"} {
		if _, err := readReply(data); err == nil {
			t.Fatalf("%q was read", data)
		}
	}
}

func TestRefusesArraysNestedTooDeep(t *testing.T) {
	data := strings.Repeat("*1\r\n", maxReplyDepth+1) + "+OK\r\n"
	if _, err := readReply(data); !errors.Is(err, errReplyTooLarge) {
		t.Fatalf("nested %d deep: %v", maxReplyDepth+1, err)
	}
	if _, err := readReply(strings.Repeat("*1\r\n", maxReplyDepth) + "+OK\r\n"); err != nil {
		t.Fatalf("nested %d deep: %v", maxReplyDepth, err)
	}
}

func TestRefusesALineLongerThanItReads(t *testing.T) {
	if _, err := readReply("+" + strings.Repeat("a", maxReplyLine) + "\r\n"); !errors.Is(err, errReplyTooLarge) {
		t.Fatalf("long line: %v", err)
	}
	if got, err := readReply("+" + strings.Repeat("a", 8192) + "\r\n"); err != nil || len(got.(string)) != 8192 {
		t.Fatalf("a line longer than the read buffer: %v", err)
	}
}

func TestRefusesAReplyLargerThanItsBudget(t *testing.T) {
	// Arrays of the largest allowed length, nested, would cost more than one reply may.
	if _, err := readReply(strings.Repeat("*1048576\r\n", 4)); !errors.Is(err, errReplyTooLarge) {
		t.Fatalf("nested large arrays: %v", err)
	}
	// Two bulk strings of the largest allowed size fit in no reply: the second is refused before it is read.
	var b bytes.Buffer
	b.WriteString("*2\r\n$33554432\r\n")
	b.Write(bytes.Repeat([]byte("a"), 33554432))
	b.WriteString("\r\n$33554432\r\n")
	if _, err := readReply(b.String()); !errors.Is(err, errReplyTooLarge) {
		t.Fatalf("two largest bulk strings: %v", err)
	}
}

func TestRefusesABulkStringWithoutItsTerminator(t *testing.T) {
	if _, err := readReply("$3\r\nabcde"); err == nil {
		t.Fatal("a bulk string without CRLF was read")
	}
}

func FuzzReadReply(f *testing.F) {
	for _, seed := range []string{
		"*1125899906842624\r\n",
		"$70368744177664\r\n",
		"+OK\r\n",
		":1\r\n",
		"$5\r\nhello\r\n",
		"*2\r\n$1\r\na\r\n*1\r\n:2\r\n",
		"*-1\r\n",
		"$-1\r\n",
		"-ERR x\r\n",
		strings.Repeat("*1\r\n", 20),
	} {
		f.Add([]byte(seed))
	}
	f.Fuzz(func(t *testing.T, data []byte) {
		got, err := readReply(string(data))
		if err == nil && len(data) == 0 {
			t.Fatalf("empty input read as %#v", got)
		}
	})
}

// The two lengths a peer could send to make the reader allocate without bound are refused without a panic.
func TestHugeLengthsAreErrorsNotPanics(t *testing.T) {
	for _, data := range []string{"*1125899906842624\r\n", "$70368744177664\r\n"} {
		func() {
			defer func() {
				if recovered := recover(); recovered != nil {
					t.Fatalf("%q panicked: %v", data, recovered)
				}
			}()
			if _, err := readReply(data); err == nil {
				t.Fatalf("%q was read", data)
			}
		}()
	}
}
