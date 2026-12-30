[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet("agy", "codex")]
    [string]$Backend,
    [switch]$CheckOnly
)

$ErrorActionPreference = "Stop"
$Backend = $Backend.ToLowerInvariant()
$RootDir = Split-Path $PSScriptRoot -Parent
$NodeBin = Join-Path $RootDir "runtime\node\node.exe"
$ConfigFile = Join-Path $RootDir "config\config.toml"
$TaskName = "BotAgy_Daemon"
$HealthUrl = "http://127.0.0.1:18790/health"
$Utf8 = [Text.UTF8Encoding]::new($false)

function Get-BotDaemonHealth {
    try {
        $hdrs = @{}
        $csrfFile = Join-Path $RootDir "data\state\webui_csrf.token"
        if (Test-Path $csrfFile) {
            $tok = (Get-Content $csrfFile -Raw -ErrorAction SilentlyContinue).Trim()
            if ($tok) { $hdrs["X-BotAgy-Token"] = $tok }
        }
        return (Invoke-RestMethod -Uri $HealthUrl -Headers $hdrs -TimeoutSec 3 -ErrorAction Stop)
    } catch { return $null }
}

function Set-SelectedBackend([string]$Raw, [string]$Selected) {
    $section = [regex]::Match($Raw, '(?ms)^\[models\][^\r\n]*(\r?\n)(.*?)(?=^\[|\z)')
    if (!$section.Success) { throw "Missing models section" }
    $value = 'backend = "' + $Selected + '"'
    $line = [regex]::Match($section.Groups[2].Value, '(?m)^[ \t]*backend[ \t]*=[^\r\n#]*')
    if ($line.Success) {
        $index = $section.Groups[2].Index + $line.Index
        return $Raw.Remove($index, $line.Length).Insert($index, $value)
    }
    return $Raw.Insert($section.Groups[2].Index, $value + $section.Groups[1].Value)
}

function Write-BotConfig([string]$Raw, [string]$Expected) {
    if ([IO.File]::ReadAllText($ConfigFile) -cne $Expected) {
        throw "Config changed concurrently, refusing to overwrite it"
    }
    if ($Raw -ceq $Expected) { return }
    $tmp = $ConfigFile + "." + [guid]::NewGuid().ToString("N") + ".tmp"
    $backup = Join-Path $RootDir ("data\backups\backend-" + [guid]::NewGuid().ToString("N") + ".toml")
    [IO.Directory]::CreateDirectory((Split-Path $backup -Parent)) | Out-Null
    [IO.File]::WriteAllText($tmp, $Raw, $Utf8)
    [IO.File]::Replace($tmp, $ConfigFile, $backup)
}

function Test-BotQueueBusy($Queue) {
    return ($Queue.pendingScopes -or $Queue.activeScopes -or $Queue.tasks.pending -or $Queue.tasks.running -or $Queue.tasks.delivering)
}

function Stop-BotDaemonTask {
    $running = Get-ScheduledTask -TaskName $TaskName
    if ($running.State -eq "Running") { Stop-ScheduledTask -InputObject $running }
    Start-Sleep -Milliseconds 700
    # On Windows the task scheduler can stop only run-service.ps1. Match the
    # surviving child by pid file, single-instance lock, port, binary and entry.
    $old = Get-BotDaemonHealth
    if ($old) {
        if (Test-BotQueueBusy $old.queue) {
            throw "The remaining daemon became busy. Retry when idle."
        }
        $daemonId = [int](Get-Content -LiteralPath (Join-Path $RootDir 'data\state\daemon.pid') -Raw)
        $lockId = [int](Get-Content -LiteralPath (Join-Path $RootDir 'data\state\daemon.lock') -Raw)
        $listener = @(Get-NetTCPConnection -LocalPort 18790 -State Listen)
        $daemon = Get-CimInstance Win32_Process -Filter "ProcessId=$daemonId"
        $entry = Join-Path $RootDir 'src\index.ts'
        if (!$old.ok -or $daemonId -ne $lockId -or $listener.Count -ne 1 -or
            $listener[0].OwningProcess -ne $daemonId -or $daemon.ExecutablePath -ne $NodeBin -or
            !$daemon.CommandLine.Contains($entry)) {
            throw "Remaining process could not be verified. No other process will be stopped."
        }
        $proc = Get-Process -Id $daemonId
        $now = Get-BotDaemonHealth
        if (!$now.ok -or (Test-BotQueueBusy $now.queue) -or $proc.Path -ne $NodeBin) {
            throw "Daemon changed or became busy. No other process will be stopped."
        }
        Stop-Process -InputObject $proc -Force
    }
    for ($i = 0; $i -lt 8; $i++) {
        Start-Sleep -Milliseconds 400
        if ((Get-ScheduledTask -TaskName $TaskName).State -ne "Running" -and !(Get-BotDaemonHealth)) { return }
    }
    throw "Daemon task did not exit, refusing to start a duplicate"
}

function Start-CheckedDaemon([string]$Selected) {
    Start-ScheduledTask -TaskName $TaskName
    for ($i = 0; $i -lt 45; $i++) {
        Start-Sleep -Seconds 1
        $h = Get-BotDaemonHealth
        if (!$h.ok -or !$h.snowlumaWsConnected -or $h.backend -ne $Selected) { continue }
        if ($Selected -eq "codex" -and ($h.codex.login -ne "chatgpt" -or !$h.codex.available)) { continue }
        Write-Host ("[OK] backend={0} model={1} QQ={2} outbound={3}" -f $h.backend, $h.activeChatModel, $h.snowlumaWsConnected, $h.outboundEnabled)
        return
    }
    throw "Health check failed for $Selected"
}

$task = Get-ScheduledTask -TaskName $TaskName
if ($task.State -notin @("Running", "Ready") -or $task.Actions.Count -ne 1 -or
    !$task.Actions[0].Arguments.Contains((Join-Path $PSScriptRoot "run-service.ps1")) -or
    $task.Actions[0].Arguments -notmatch '-Service\s+daemon\b') {
    throw "Expected the BotAgy_Daemon task for this installation"
}
if ($Backend -eq "codex") {
    & $NodeBin (Join-Path $PSScriptRoot "codex-account.ts")
    if ($LASTEXITCODE -ne 0) { throw "Codex ChatGPT subscription unavailable. No restart." }
}
$before = Get-BotDaemonHealth
if (!$before.ok) { throw "Cannot confirm current backend. No restart." }
$oldBackend = if ($before.backend -eq "codex") { "codex" } else { "agy" }
$original = [IO.File]::ReadAllText($ConfigFile)
$updated = Set-SelectedBackend $original $Backend
$rollback = if ($before.configuredBackend -and $before.configuredBackend -ne $oldBackend) {
    Set-SelectedBackend $original $oldBackend
} else { $original }
if (Test-BotQueueBusy $before.queue) {
    throw "Daemon is handling messages. Retry when the queue is idle."
}
Write-Host "[CHECK] $oldBackend -> $Backend. Only the daemon task will restart."
if ($CheckOnly) { return }
Stop-BotDaemonTask
try {
    Write-BotConfig $updated $original
    Start-CheckedDaemon $Backend
} catch {
    $failed = $_
    Write-Warning "Switch failed. Restoring $oldBackend."
    Stop-BotDaemonTask
    if ([IO.File]::ReadAllText($ConfigFile) -ceq $updated) {
        Write-BotConfig $rollback $updated
    }
    Start-CheckedDaemon $oldBackend
    throw $failed
}
