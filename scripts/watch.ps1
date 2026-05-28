# Watch main.js + manifest.json for changes and redeploy on save.
# Usage: pwsh scripts/watch.ps1
# Stop with Ctrl-C.

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$deploy = Join-Path $PSScriptRoot 'deploy.ps1'

$watcher = New-Object System.IO.FileSystemWatcher
$watcher.Path = $repoRoot
$watcher.IncludeSubdirectories = $false
$watcher.Filter = '*'
$watcher.NotifyFilter = [System.IO.NotifyFilters]'LastWrite, FileName'
$watcher.EnableRaisingEvents = $true

$watched = @('main.js', 'manifest.json')
$lastRun = [DateTime]::MinValue
$debounceMs = 300

Write-Host "Watching $repoRoot for changes to: $($watched -join ', ')"
Write-Host "Press Ctrl-C to stop."
Write-Host ""

# Initial deploy so the vault matches dev when watcher starts.
& pwsh -NoProfile -File $deploy

try {
    while ($true) {
        $result = $watcher.WaitForChanged([System.IO.WatcherChangeTypes]::Changed -bor [System.IO.WatcherChangeTypes]::Created, 1000)
        if ($result.TimedOut) { continue }
        $name = $result.Name
        if ($watched -notcontains $name) { continue }

        # Debounce — editors often fire multiple writes per save.
        $now = Get-Date
        if (($now - $lastRun).TotalMilliseconds -lt $debounceMs) { continue }
        $lastRun = $now

        # Brief settle delay so the file is fully written before we copy.
        Start-Sleep -Milliseconds 50
        Write-Host "[$($now.ToString('HH:mm:ss'))] $name changed; deploying..."
        try {
            & pwsh -NoProfile -File $deploy
        } catch {
            Write-Host "deploy failed: $_" -ForegroundColor Red
        }
    }
} finally {
    $watcher.EnableRaisingEvents = $false
    $watcher.Dispose()
}
