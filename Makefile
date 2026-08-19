SHELL := /bin/bash

.PHONY: help build central bridge shared test check install-bridge install-wogo dev clean

help:
	@echo "WOGO targets:"
	@echo "  build          - build central and bridge"
	@echo "  central        - build central Go binary"
	@echo "  bridge         - build bridge TypeScript bundle"
	@echo "  shared         - regenerate shared protocol types"
	@echo "  dev            - run central with auto-reload"
	@echo "  install-bridge - install OpenCode bridge plugin"
	@echo "  check          - run verification checklist"
	@echo "  test           - run unit tests"
	@echo "  clean          - remove build artifacts"

build: central bridge

central:
	cd central && go build -o ../bin/wogo .

bridge:
	cd bridge/opencode && bun run build
	cd bridge/openclaw && npm run build

shared:
	@echo "shared types live in central/internal/protocol and bridge/*/src/protocol"

dev:
	cd central && go run . --dev

install-bridge:
	cd central && go run ./cmd/install-bridge

install-wogo: build
	cp bin/wogo /usr/local/bin/wogo
	@echo "wogo installed to /usr/local/bin/wogo — run \`wogo\` from any terminal"

test:
	cd central && go test ./...
	cd bridge/opencode && bun test
	cd bridge/openclaw && npm test

check:
	@echo "Running verification checklist..."
	@bash scripts/check.sh

clean:
	rm -rf bin
	rm -rf central/dist bridge/opencode/plugin bridge/openclaw/plugin bridge/opencode/node_modules bridge/openclaw/node_modules