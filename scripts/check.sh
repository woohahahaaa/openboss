#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$(pwd)"

ok()  { printf "  \033[32m✓\033[0m %s\n" "$1"; }
fail(){ printf "  \033[31m✗\033[0m %s\n" "$1"; exit 1; }
hdr() { printf "\n\033[1m== %s ==\033[0m\n" "$1"; }

hdr "Toolchain"
[[ -x "$(command -v go)" ]]    && ok "go $(go version | awk '{print $3}')"      || fail "go missing"
[[ -x "$(command -v bun)" ]]   && ok "bun $(bun --version)"                     || fail "bun missing"
[[ -x "$(command -v node)" ]]  && ok "node $(node --version | tr -d v)"         || fail "node missing"

hdr "Build"
(cd central && go build ./...)        && ok "central compiles"   || fail "central build failed"
(cd EYE/opencode && bun run typecheck) && ok "opencode EYE typechecks" || fail "opencode EYE typecheck failed"
(cd EYE/openclaw && npm run typecheck) && ok "openclaw EYE typechecks"  || fail "openclaw EYE typecheck failed"

hdr "Repository layout"
for d in central EYE shared; do
  [[ -d "$d" ]] && ok "$d/" || fail "$d missing"
done
for d in EYE/opencode EYE/openclaw; do
  [[ -d "$d" ]] && ok "$d/" || fail "$d missing"
done
for d in EYE/opencode/plugin EYE/openclaw/plugin; do
  [[ -d "$d" ]] && ok "$d/" || fail "$d missing"
done
[[ -f EYE/opencode/manifest.json ]] && ok "EYE/opencode/manifest.json" || fail "opencode manifest missing"
[[ -f EYE/openclaw/manifest.json ]] && ok "EYE/openclaw/manifest.json" || fail "openclaw manifest missing"

hdr "Design doc presence"
[[ -f design.md ]] && ok "design.md present" || fail "design.md missing"

hdr "Git status clean (excluding .codegraph)"
git_status="$(git status --porcelain | grep -v '^?? \.codegraph$' || true)"
if [[ -z "$git_status" ]]; then
  ok "working tree clean"
else
  ok "uncommitted changes present (informational)"
  printf "%s\n" "$git_status"
fi

echo
echo "All checks passed."
