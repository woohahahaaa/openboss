SHELL := /bin/bash

.PHONY: help build central shared test check install-eye install-boss dev clean

help:
	@echo "OpenBoss targets:"
	@echo "  build          - build central Go binary"
	@echo "  central        - build central Go binary"
	@echo "  shared         - regenerate shared protocol types"
	@echo "  dev            - run central with auto-reload"
	@echo "  install-eye    - install the openboss-EYE plugins"
	@echo "  check          - run verification checklist"
	@echo "  test           - run unit tests"
	@echo "  clean          - remove build artifacts"

build: central

central:
	cd EYE/_compatible && bun run validate.mjs
	cp EYE/_compatible/compatible.json central/internal/pluginpolicy/compatible.json
	bun run scripts/bump-central-version.mjs
	cd central && go build -o ../bin/boss .

shared:
	@echo "shared types live in central/internal/protocol and the EYE packages"

dev:
	cd central && go run . --dev

install-eye:
	cd central && go run ./cmd/install-eye

install-boss: build
	cp bin/boss /usr/local/bin/boss
	@echo "OpenBoss installed to /usr/local/bin/boss — run \`boss\` from any terminal"

test:
	cd central && go test ./...

check:
	@echo "Running verification checklist..."
	@bash scripts/check.sh

clean:
	rm -rf bin
	rm -rf central/dist
