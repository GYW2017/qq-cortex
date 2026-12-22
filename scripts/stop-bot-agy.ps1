param(
    [switch]$DisableTasks,
    [int]$WaitIdleSec = 0,
    [string]$RootDir = ""
)

$ErrorActionPreference = "Continue"
if (-not $RootDir) {
    $RootDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
}
$StateDir = Join-Path $RootDir "data\state"
$RunnerPath = Join-Path $RootDir "scripts\run-service.ps1"

if ($WaitIdleSec -gt 0) {
    $deadline = (Get-Date).AddSeconds($WaitIdleSec)
    while ((Get-Date) -lt $deadline) {
        try {
            $h = Invoke-RestMethod -Uri "http://127.0.0.1:18790/health" -TimeoutSec 2 -ErrorAction Stop
            $activeScopes = [int]($h.queue.activeScopes)
            $pendingCb = if ($null -ne $h.queue.pendingCallbacks) { [int]($h.queue.pendingCallbacks) } else { 0 }
            $heavyCnt = if ($null -ne $h.heavyTasks) { @($h.heavyTasks).Count } else { 0 }
            $bgActive = [bool]($h.browserGame.active)
            if ($activeScopes -eq 0 -and $pendingCb -eq 0 -and $heavyCnt -eq 0 -and (-not $bgActive)) {
                Write-Host "[IDLE] Daemon confirmed idle (activeScopes=0, pendingCallbacks=0, heavyTasks=0)."
                break
            }
            Write-Host "[WAIT] Daemon busy (activeScopes=$activeScopes, pendingCallbacks=$pendingCb, heavyTasks=$heavyCnt, browserGame=$bgActive); waiting..."
        } catch {
            break
        }
        Start-Sleep -Seconds 2
    }
}

function Stop-ProcessTreeByPid([int]$TargetPid, [string]$Label) {
    if ($TargetPid -le 0) { return }
    $p = Get-Process -Id $TargetPid -ErrorAction SilentlyContinue
    if ($p) {
        Write-Host "[STOP] Killing process tree $Label (PID=$TargetPid, Name=$($p.ProcessName))"
        & taskkill.exe /PID $TargetPid /T /F 2>&1 | Out-Null
    }
}

# 1. 先停计划任务（必要时禁用自启，防止刚杀掉又被计划任务拉起）
foreach ($taskName in @("BotAgy_Daemon", "BotAgy_Gate4B")) {
    $t = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($t) {
        if ($DisableTasks) {
            Disable-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue | Out-Null
            Write-Host "[DISABLE] Scheduled task $taskName disabled."
        }
        if ($t.State -eq "Running") {
            Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
            Write-Host "[STOP] Stopped scheduled task $taskName."
        }
    }
}

# 2. 终止 run-service.ps1 包装父进程树（排除当前调用进程自身）
$wrappers = Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like "*$RunnerPath*" }
foreach ($w in $wrappers) {
    Stop-ProcessTreeByPid -TargetPid ([int]$w.ProcessId) -Label "qq-cortex run-service wrapper"
}

# 3. 终止 PID 文件记录的子进程树
foreach ($pair in @(@{ Name = "daemon"; File = "daemon.pid" }, @{ Name = "gate4b"; File = "gate4b.pid" })) {
    $pf = Join-Path $StateDir $pair.File
    if (Test-Path $pf) {
        $rawPid = (Get-Content -Path $pf -ErrorAction SilentlyContinue | Select-Object -First 1)
        if ($rawPid -match '^\d+$') {
            Stop-ProcessTreeByPid -TargetPid ([int]$rawPid) -Label $pair.Name
        }
        Remove-Item -Path $pf -Force -ErrorAction SilentlyContinue
    }
}

# 4. 兜底清理仍占用 :18790 / :18791 的当前项目进程树
foreach ($port in @(18790, 18791)) {
    $conns = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue
    foreach ($c in $conns) {
        $proc = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue
        if ($proc -and $proc.Path -like "$RootDir\*") {
            Stop-ProcessTreeByPid -TargetPid ([int]$proc.Id) -Label "port :$port listener"
        }
    }
}

$lockFile = Join-Path $StateDir "daemon.lock"
if (Test-Path $lockFile) {
    Remove-Item -Path $lockFile -Force -ErrorAction SilentlyContinue
}

Start-Sleep -Milliseconds 600
foreach ($port in @(18790, 18791)) {
    $stillUp = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue
    if ($stillUp) {
        Write-Warning "Port :$port is still occupied!"
    } else {
        Write-Host "[OK] Port :$port confirmed free."
    }
}
