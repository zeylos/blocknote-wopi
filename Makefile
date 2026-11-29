.PHONY: web-install web-build web-test e2e build go-test test lint dev docker-build helm-lint drive-up drive-test drive-down

web-install:
	cd web && npm ci

web-build: web-install
	cd web && npm run build

web-test: web-install
	cd web && npm test

# The webdist tag embeds web/dist. See web/README.md.
build: web-build
	go build -tags webdist -o bin/blocknote-wopi ./cmd/blocknote-wopi

e2e: web-build
	cd web && npx playwright install chromium firefox
	cd web && npx playwright test

go-test:
	go test ./...

test: go-test web-test

lint: web-install
	go run github.com/golangci/golangci-lint/v2/cmd/golangci-lint@v2.15.0 run
	cd web && npx eslint . && npx tsc --noEmit

dev:
	BLOCKNOTE_WOPI_LISTEN_ADDR=:8080 \
	BLOCKNOTE_WOPI_PUBLIC_URL=http://localhost:8080 \
	go run ./cmd/blocknote-wopi

docker-build:
	docker build -t blocknote-wopi:dev .

helm-lint:
	sh deploy/helm/check.sh

# The stack with a real Drive needs docker. See e2e/README.md.
drive-up:
	e2e/scripts/up.sh

drive-test:
	cd web && npm run e2e:drive

drive-down:
	e2e/scripts/down.sh
