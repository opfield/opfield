#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd "$(dirname "$0")/.." && pwd)
# No host networking, service directories or daemon state are mounted. All
# service lifecycle changes happen inside this disposable Alpine container.
docker run --rm \
  --mount "type=bind,source=${repo_root},target=/workspace,readonly" \
  --workdir /workspace/packages/daemons \
  --env OPFIELD_OPENRC_CONTAINER_TEST=1 \
  --env CGO_ENABLED=0 \
  golang:1.26.12-alpine3.24@sha256:331a6c8bb44067c328e5bf9b1dece056b1583432ece8f14fd160166c12fc98ef sh -ec '
    apk add --no-cache nginx openrc bash >/dev/null
    mkdir -p /run/openrc
    touch /run/openrc/softlevel
    printf "%s\n" "server { listen 18080; location / { return 200 \"openrc-ok\\n\"; } }" > /etc/nginx/http.d/opfield-compat-test.conf
    go test -mod=readonly -count=1 ./nginx/...
    go vet ./nginx/...
  '
