module github.com/opfield/opfield/relay

go 1.26.0

replace github.com/opfield/opfield/daemon-shared => ../daemons/shared

require (
	github.com/opfield/opfield/daemon-shared v0.0.0
	go.etcd.io/bbolt v1.4.3
	google.golang.org/grpc v1.83.2
	google.golang.org/protobuf v1.36.11
)

require (
	golang.org/x/net v0.65.0 // indirect
	golang.org/x/sys v0.51.0 // indirect
	golang.org/x/text v0.45.0 // indirect
	google.golang.org/genproto/googleapis/rpc v0.0.0-20260526163538-3dc84a4a5aaa // indirect
)
