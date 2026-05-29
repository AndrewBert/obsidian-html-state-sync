#!/usr/bin/env bash
# macOS dev loop: symlink main.js + manifest.json into the Obsidian vault
# plugin folder so edits in this repo go live (no copy step, no watcher).
#
# Pairs with the Hot Reload plugin (PJ Eby): once the symlinks + .hotreload
# marker are in place, saving main.js here reloads the plugin in Obsidian.
# Run this once after cloning; the links persist across edits.
#
# Usage:
#   scripts/link-mac.sh
#
# Override the target vault plugin dir (e.g. a different vault):
#   VAULT_PLUGIN_DIR="/path/to/Vault/.obsidian/plugins/obsidian-html-state-sync" \
#     scripts/link-mac.sh
#
# macOS counterpart to deploy.ps1/watch.ps1 (Windows). Symlinks mean there is no
# watcher to keep running — the vault always points at the repo's current files.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
default_target="$HOME/ObsidianVault/My awesome vault/.obsidian/plugins/obsidian-html-state-sync"
target="${VAULT_PLUGIN_DIR:-$default_target}"

mkdir -p "$target"

for f in main.js manifest.json; do
    src="$repo_root/$f"
    dst="$target/$f"
    if [ ! -f "$src" ]; then
        echo "Source missing: $src" >&2
        exit 1
    fi
    # -f replaces any existing file or stale link (e.g. an older deployed copy,
    # or a CRLF copy left by a Windows deploy); -n avoids dereferencing a link.
    ln -sfn "$src" "$dst"
    echo "  linked $f -> $src"
done

# Touch a .hotreload marker so the Hot Reload plugin watches this plugin.
marker="$target/.hotreload"
if [ ! -e "$marker" ]; then
    : > "$marker"
    echo "  created .hotreload marker"
fi

echo "Linked into: $target"
