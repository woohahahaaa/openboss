SHELL := /bin/bash

.PHONY: help build central bridge shared test check install-bridge install-boss dev clean

help:
	@echo "OpenBoss targets:"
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
	cd EYE/_compatible && bun run validate.mjs
	cp EYE/_compatible/compatible.json central/internal/pluginpolicy/compatible.json
	cd central && go build -o ../bin/boss .

bridge:
	cd bridge/opencode && bun run build
	cd bridge/openclaw && npm run build
	cd bridge/chatgpt && bun run build
	node bridge/scripts/sync-version.mjs

shared:
	@echo "shared types live in central/internal/protocol and bridge/*/src/protocol"

dev:
	cd central && go run . --dev

install-bridge:
	cd central && go run ./cmd/install-bridge

install-boss: build
	cp bin/boss /usr/local/bin/boss
	rm -rf /usr/local/bin/bridge
	mkdir -p /usr/local/bin/bridge
	cp -R bridge/opencode bridge/openclaw /usr/local/bin/bridge/
	rm -rf /usr/local/bin/bridge/opencode/node_modules /usr/local/bin/bridge/openclaw/node_modules
	@echo "OpenBoss installed to /usr/local/bin/boss — run \`boss\` from any terminal"
	@echo "bridge plugin sources installed to /usr/local/bin/bridge (used by the UI install button)"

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
