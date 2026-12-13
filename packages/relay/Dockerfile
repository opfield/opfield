FROM docker.io/library/golang:1.26.12@sha256:5f240956f965ebed294243ca174e775f8357e25d3a7bce8923d69c0909b08f7f AS build
ARG RELAY_BUILD_VERSION=dev
WORKDIR /src
COPY packages/daemons/shared ./packages/daemons/shared
COPY packages/relay ./packages/relay
COPY scripts/legacy-compat.sh /tmp/legacy-compat.sh
WORKDIR /src/packages/relay
# legacy-name: the legacy relay entrypoint — remove once every node reports none.
# Compose files written by Opfield 2.12.0 (kept until the app host moves) start the relay and run its healthcheck at
# the legacy path; a symlink keeps them working without a second copy of the binary.
RUN mkdir /out \
  && CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.buildVersion=${RELAY_BUILD_VERSION}" -o /out/opfield-relay ./cmd/opfield-relay \
  && . /tmp/legacy-compat.sh \
  && ln -s /opfield-relay "/out${LEGACY_RELAY_BINARY}"

FROM scratch
# COPY keeps the symlink of the build stage as a symlink.
COPY --from=build /out/ /
ENTRYPOINT ["/opfield-relay"]
