#!/bin/sh
#
# oauth-failover installer
# --------------------------
# Installs the pi extension that rotates between multiple accounts on any
# OAuth/subscription provider (Claude Pro/Max, ChatGPT/Codex, xAI, ...).
# Works with pi-black for subscription-mode Claude.
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/ixmxvii-hash/oauth-failover/main/install.sh | sh
#   sh install.sh

set -e

REPO="ixmxvii-hash/oauth-failover"
BRANCH="${OAUTH_FAILOVER_BRANCH:-main}"
DEST_DIR="${OAUTH_FAILOVER_DIR:-$HOME/.pi/agent}"

say() { printf '%s\n' "$*"; }
die() { say "ERROR: $*" >&2; exit 1; }

# 1) Preferred path: pi install (native pi package mechanism).
if command -v pi >/dev/null 2>&1; then
	say "Installing via 'pi install' (native pi package)..."
	pi install "git:github.com/$REPO"
	say ""
	say "Installed. Restart pi or run /reload, then log in each account once:"
	say "  /login anthropic      # main Claude account"
	say "  /login anthropic-2    # second Claude account (Claude Pro/Max)"
	say "  /login openai-codex   # ChatGPT account"
	say "  /login openai-codex-2 # second ChatGPT account"
	say ""
	say "Name your slots:  /failover-name anthropic 2 Work"
	say "Check status:     /failover"
	exit 0
fi

# 2) Fallback: no pi binary on PATH. Clone the package and copy the
#    extension into the auto-discovered extensions directory.
say "pi binary not found; installing as a standalone extension file..."
command -v git >/dev/null 2>&1 || die "git is required for the fallback installer"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT HUP INT TERM
git clone --depth 1 --branch "$BRANCH" "https://github.com/$REPO.git" "$TMP/repo" || die "clone failed"

EXT_DIR="$DEST_DIR/extensions"
mkdir -p "$EXT_DIR"
cp "$TMP/repo/extensions/oauth-failover.ts" "$EXT_DIR/oauth-failover.ts"
chmod 600 "$EXT_DIR/oauth-failover.ts"

say "Copied extension to $EXT_DIR/oauth-failover.ts"
say "Restart pi or run /reload, then log in each account once:"
say "  /login anthropic  /login anthropic-2   (Claude Pro/Max)"
say "  /login openai-codex  /login openai-codex-2   (ChatGPT)"
