FROM node:24-trixie-slim AS web-build
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
# The postinstall script of npm ci needs this file.
COPY web/scripts/hide-from-go.mjs ./scripts/hide-from-go.mjs
RUN npm ci
COPY web/ ./
# The type check runs in CI. It needs web/tests and web/e2e, which the image context omits.
RUN npx vite build && node scripts/check-dist.mjs

FROM golang:1.27-trixie AS go-build
ARG VERSION=dev
ARG COMMIT=none
ARG DATE=unknown
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
COPY --from=web-build /src/web/dist ./web/dist
RUN CGO_ENABLED=0 go build -tags webdist -trimpath \
    -ldflags "-s -w -X main.version=${VERSION} -X main.commit=${COMMIT} -X main.date=${DATE}" \
    -o /blocknote-wopi ./cmd/blocknote-wopi
# The runtime image has no shell, so this stage makes the data folder.
RUN mkdir -p /rootfs/var/lib/blocknote-wopi

FROM gcr.io/distroless/static-debian13:nonroot
COPY --from=go-build /blocknote-wopi /usr/local/bin/blocknote-wopi
# A new named volume gets the owner of this folder, so user 65532 can write the proof key.
COPY --from=go-build --chown=65532:65532 /rootfs/var/lib/blocknote-wopi /var/lib/blocknote-wopi

EXPOSE 8080
# The exec form is mandatory: the distroless image has no shell.
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD ["/usr/local/bin/blocknote-wopi", "-healthcheck"]
ENTRYPOINT ["/usr/local/bin/blocknote-wopi"]
