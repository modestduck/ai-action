#!/usr/bin/env bash
# Scans the git history of the checked-out commit (HEAD) for secrets with
# gitleaks and .gitleaks.toml:
# gitleaks' default rules plus the platform's own key formats (virtual keys,
# personal API keys, age keys, Anthropic keys). Exits 1 if it finds one.
#
# CI runs it on each PR and each push to main, one step per stage. With no
# argument, it uses gitleaks on PATH (for example on your computer); with none
# on PATH, on Linux it downloads a pinned release and checks its SHA-256.
#
# Before the scan, a self-test plants a new fake vk_ key in a temporary folder
# and expects the virtual key rule to find it. So a broken rule fails CI and
# does not let keys through.
#
# The output is redacted: it never prints a secret that it finds.
#
# Copied from modestduck/ai (scripts/gitleaks.sh).
#
# Usage: scripts/gitleaks.sh [install <folder> | self-test | scan]
#   No argument: all three stages, one after the other.
#   install <folder>: writes <folder>/gitleaks (the pinned release, SHA-256
#     checked). CI then adds the folder to PATH.
#   self-test: the planted-key test only. Uses gitleaks on PATH.
#   scan: the history scan only. Uses gitleaks on PATH.
# CI runs each stage as its own step, so the log shows the time of each.
set -euo pipefail

version=8.30.1

repo=$(git rev-parse --show-toplevel)
config="$repo/.gitleaks.toml"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# Downloads the pinned release into folder $1 and checks its SHA-256.
install() {
  local dest=$1 arch sha256 tarball
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64)
      arch=x64
      sha256=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
      ;;
    Linux-aarch64 | Linux-arm64)
      arch=arm64
      sha256=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080
      ;;
    *)
      echo "No pinned gitleaks for $(uname -sm). Install gitleaks $version, then run this again." >&2
      exit 1
      ;;
  esac
  tarball="gitleaks_${version}_linux_${arch}.tar.gz"
  curl -fsSL --retry 3 -o "$tmp/$tarball" \
    "https://github.com/gitleaks/gitleaks/releases/download/v${version}/${tarball}"
  echo "$sha256  $tmp/$tarball" | sha256sum --check --quiet -
  mkdir -p "$dest"
  tar -xzf "$tmp/$tarball" -C "$dest" gitleaks
  echo "gitleaks $("$dest/gitleaks" version) in $dest"
}

# Sets $gitleaks to gitleaks on PATH. With no PATH copy: exits 1 if
# $1 is "path-only", else installs the pinned release into $tmp/bin.
find_gitleaks() {
  if command -v gitleaks > /dev/null; then
    gitleaks=gitleaks
  elif [ "${1:-}" = path-only ]; then
    echo "gitleaks is not on PATH. Run: scripts/gitleaks.sh install <folder>" >&2
    exit 1
  else
    install "$tmp/bin"
    gitleaks="$tmp/bin/gitleaks"
  fi
  echo "gitleaks $("$gitleaks" version)"
}

# Self-test. The key is new on each run, so this file holds no key.
self_test() {
  local random
  mkdir "$tmp/self-test"
  random=$(head -c 64 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')
  echo "VIRTUAL_KEY=vk_${random:0:43}" > "$tmp/self-test/planted.txt"
  # --log-level error: the self-test always finds its key, so do not print
  # "leaks found" on a green run. Errors still show.
  "$gitleaks" dir --no-banner --redact --exit-code 0 --log-level error --config "$config" \
    --report-format json --report-path "$tmp/self-test.json" "$tmp/self-test"
  if ! grep -q '"RuleID": *"modestduck-virtual-key"' "$tmp/self-test.json"; then
    echo "Self-test failed: gitleaks did not find a planted vk_ key." >&2
    echo "Check the modestduck-virtual-key rule in .gitleaks.toml." >&2
    exit 1
  fi
  echo "Self-test passed: the virtual key rule finds a planted vk_ key."
}

# Every commit that HEAD can reach, not --all (the gitleaks default): CI
# fetches every branch, and a secret on another branch must fail only the PR
# of that branch. The other options are the gitleaks defaults.
scan() {
  "$gitleaks" git --no-banner --redact --verbose --config "$config" \
    --log-opts="--full-history --diff-filter=tuxdb HEAD" "$repo"
}

case "${1:-all}" in
  all)
    find_gitleaks
    self_test
    scan
    ;;
  install)
    if [ "$#" -ne 2 ]; then
      echo "usage: $0 install <folder>" >&2
      exit 2
    fi
    install "$2"
    ;;
  self-test)
    find_gitleaks path-only
    self_test
    ;;
  scan)
    find_gitleaks path-only
    scan
    ;;
  *)
    echo "usage: $0 [install <folder> | self-test | scan]" >&2
    exit 2
    ;;
esac
