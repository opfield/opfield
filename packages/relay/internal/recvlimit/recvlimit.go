// Package recvlimit changes the receive limit of one server stream.
//
// gRPC bounds the messages a server reads with one limit for every method,
// checked on a message's declared length before it is buffered. The relay
// port needs a large limit for one stream of a daemon (the command stream,
// whose results carry file reads) and a small one for every other stream and
// for the first message of every stream. grpc-go keeps the limit per stream in
// an unexported field and offers no option to set it per method, so Set writes
// that field. It reports false when the stream is not grpc-go's server stream
// or the field changed shape; the caller then keeps the server's limit, and
// the tests of this package fail on such a grpc-go upgrade.
//
// Set must be called from the goroutine that calls RecvMsg on the stream, or
// before that goroutine starts: the field is read by RecvMsg without a lock.
package recvlimit

import (
	"reflect"
	"unsafe"

	"google.golang.org/grpc"
)

const fieldName = "maxReceiveMessageSize"

// Set sets the most a single message received on stream may declare.
func Set(stream grpc.ServerStream, limit int) bool {
	field, ok := limitField(stream)
	if !ok {
		return false
	}
	*(*int)(unsafe.Pointer(field.UnsafeAddr())) = limit
	return true
}

// Get reports the stream's current receive limit.
func Get(stream grpc.ServerStream) (int, bool) {
	field, ok := limitField(stream)
	if !ok {
		return 0, false
	}
	return *(*int)(unsafe.Pointer(field.UnsafeAddr())), true
}

func limitField(stream grpc.ServerStream) (reflect.Value, bool) {
	if stream == nil {
		return reflect.Value{}, false
	}
	value := reflect.ValueOf(stream)
	if value.Kind() != reflect.Pointer || value.IsNil() || value.Elem().Kind() != reflect.Struct {
		return reflect.Value{}, false
	}
	if value.Elem().Type().PkgPath() != "google.golang.org/grpc" {
		return reflect.Value{}, false
	}
	field := value.Elem().FieldByName(fieldName)
	if !field.IsValid() || field.Kind() != reflect.Int || !field.CanAddr() {
		return reflect.Value{}, false
	}
	return field, true
}
