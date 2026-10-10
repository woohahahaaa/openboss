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
(cd center && go build ./...)        && ok "center compiles"   || fail "center build failed"
EYE_OPENCODE="EYE/opencode/OpenCode 2.x"
(cd "$EYE_OPENCODE" && bun run typecheck) && ok "opencode EYE typechecks" || fail "opencode EYE typecheck failed"
(cd EYE/openclaw && npm run typecheck) && ok "openclaw EYE typechecks"  || fail "openclaw EYE typecheck failed"

hdr "Repository layout"
for d in center EYE shared; do
  [[ -d "$d" ]] && ok "$d/" || fail "$d missing"
done
for d in "$EYE_OPENCODE" EYE/openclaw; do
  [[ -d "$d" ]] && ok "$d/" || fail "$d missing"
done
for d in "$EYE_OPENCODE/plugin" EYE/openclaw/plugin; do
  [[ -d "$d" ]] && ok "$d/" || fail "$d missing"
done
[[ -f "$EYE_OPENCODE/manifest.json" ]] && ok "$EYE_OPENCODE/manifest.json" || fail "opencode manifest missing"
[[ -f EYE/opencode/versions.json ]] && ok "EYE/opencode/versions.json" || fail "opencode versions.json missing"
[[ -f EYE/openclaw/manifest.json ]] && ok "EYE/openclaw/manifest.json" || fail "openclaw manifest missing"

hdr "Design doc presence"
[[ -d "_Design Doc" ]] && ok "_Design Doc/ present" || fail "_Design Doc missing"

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
