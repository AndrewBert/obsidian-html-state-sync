# Copy main.js + manifest.json into the vault's plugin folder.
# Usage: pwsh scripts/deploy.ps1
#
# Override the target by setting $env:VAULT_PLUGIN_DIR before running.

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$defaultTarget = 'C:\Vaults\My Vault (synced)\.obsidian\plugins\obsidian-html-state-sync'
$target = if ($env:VAULT_PLUGIN_DIR) { $env:VAULT_PLUGIN_DIR } else { $defaultTarget }

if (-not (Test-Path $target)) {
    New-Item -ItemType Directory -Path $target -Force | Out-Null
}

$files = @('main.js', 'manifest.json')
foreach ($f in $files) {
    $src = Join-Path $repoRoot $f
    $dst = Join-Path $target $f
    if (-not (Test-Path $src)) {
        Write-Error "Source missing: $src"
    }
    Copy-Item -Path $src -Destination $dst -Force
    Write-Host "  copied $f -> $dst"
}

# Touch a .hotreload marker so the Hot Reload plugin picks up changes.
$marker = Join-Path $target '.hotreload'
if (-not (Test-Path $marker)) {
    New-Item -ItemType File -Path $marker | Out-Null
    Write-Host "  created .hotreload marker"
}

Write-Host "Deployed to: $target"
