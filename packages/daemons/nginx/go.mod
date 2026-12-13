module github.com/opfield/opfield/nginx-daemon

go 1.26.0

replace github.com/opfield/opfield/daemon-shared => ../shared

require (
	github.com/opfield/opfield/daemon-shared v0.0.0
	golang.org/x/crypto v0.61.0
	golang.org/x/sys v0.51.0
	google.golang.org/grpc v1.83.2
	google.golang.org/protobuf v1.36.11
	gopkg.in/yaml.v3 v3.0.1
)

require (
	github.com/creack/pty v1.1.24 // indirect
	github.com/google/uuid v1.6.0 // indirect
	golang.org/x/net v0.65.0 // indirect
	golang.org/x/text v0.45.0 // indirect
	google.golang.org/genproto/googleapis/rpc v0.0.0-20260526163538-3dc84a4a5aaa // indirect
)
