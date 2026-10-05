SHELL := /bin/bash

.PHONY: help build center shared test check install-eye install-boss dev clean

help:
	@echo "OpenBoss targets:"
	@echo "  build          - build center Go binary"
	@echo "  center        - build center Go binary"
	@echo "  shared         - regenerate shared protocol types"
	@echo "  dev            - run center with auto-reload"
	@echo "  install-eye    - install the openboss-EYE plugins"
	@echo "  check          - run verification checklist"
	@echo "  test           - run unit tests"
	@echo "  clean          - remove build artifacts"

build: center

center:
	cd EYE/_compatible && bun run validate.mjs
	cp EYE/_compatible/compatible.json center/internal/pluginpolicy/compatible.json
	bun run scripts/bump-center-version.mjs
	cd center && go build -o ../bin/boss.new . && mv -f ../bin/boss.new ../bin/boss

shared:
	@echo "shared types live in center/internal/protocol and the EYE packages"

dev:
	cd center && go run . --dev

install-eye:
	cd center && go run ./cmd/install-eye

install-boss: build
	cp bin/boss /usr/local/bin/boss
	@echo "OpenBoss installed to /usr/local/bin/boss — run \`boss\` from any terminal"

test:
	cd center && go test ./...

check:
	@echo "Running verification checklist..."
	@bash scripts/check.sh

clean:
	rm -rf bin
	rm -rf center/dist
