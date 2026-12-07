param(
    [ValidateRange(1, 65535)][int]$Port = 8765,
    [switch]$OpenBrowser
)

$ErrorActionPreference = 'Stop'

function Find-SupportedPython {
    $candidates = @(
        @{ Name = 'py'; Prefix = @('-3') },
        @{ Name = 'python'; Prefix = @() }
    )
    foreach ($candidate in $candidates) {
        $command = Get-Command $candidate.Name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $command) { continue }
        $prefix = @($candidate.Prefix)
        try {
            $version = @(& $command.Source @prefix -c "import sys; print('.'.join(map(str, sys.version_info[:3]))); sys.exit(0 if sys.version_info >= (3, 9) else 1)" 2>$null)
            if ($LASTEXITCODE -eq 0) {
                return @{ Path = $command.Source; Prefix = $prefix; Version = ($version -join '') }
            }
        } catch {
            # Try the next interpreter when a launcher is installed without Python.
        }
    }
    return $null
}

$exitCode = 0
Push-Location -LiteralPath $PSScriptRoot
try {
    $python = Find-SupportedPython
    if (-not $python) {
        throw 'Python 3.9 or newer was not found. Install Python from https://www.python.org/downloads/ and select "Add python.exe to PATH", then reopen this launcher. PyTorch, a GPU and npm are not required.'
    }
    foreach ($relativePath in @('server.py', 'dist/index.html', 'data/meta.json', 'data/snapshot.sqlite')) {
        if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot $relativePath) -PathType Leaf)) {
            throw "Missing file: $relativePath. Extract the entire ZIP into a folder before starting the app."
        }
    }
    $launchArgs = @($python.Prefix) + @('server.py', '--host', '127.0.0.1', '--port', "$Port")
    if ($OpenBrowser) { $launchArgs += '--open' }
    Write-Host "Python $($python.Version): $($python.Path)"
    Write-Host "Opening local workspace: http://127.0.0.1:$Port"
    Write-Host 'Keep this window open. Press Ctrl+C to stop.'
    # Windows PowerShell 5 treats native stderr as error records. Allow Python
    # to finish reporting the actual failure before displaying launcher help.
    $ErrorActionPreference = 'Continue'
    & $python.Path @launchArgs
    $exitCode = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    if ($exitCode -in @(130, -1073741510)) { $exitCode = 0 }
    if ($exitCode -ne 0) {
        Write-Host 'The server could not run. Check the message above.' -ForegroundColor Red
        Write-Host 'If the port is in use, run: powershell -NoProfile -ExecutionPolicy Bypass -File .\start.ps1 -Port 8766 -OpenBrowser'
        Write-Host 'For missing data, extract the entire package again. See docs for platform instructions.'
    }
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    $exitCode = 1
} finally {
    Pop-Location
}
exit $exitCode
