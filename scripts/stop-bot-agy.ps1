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
    $confirmedIdle = $false
    $healthReachable = $true
    $csrfFile = Join-Path $StateDir "webui_csrf.token"
    while ((Get-Date) -lt $deadline) {
        try {
            $hdrs = @{}
            if (Test-Path $csrfFile) {
                $tok = (Get-Content $csrfFile -Raw -ErrorAction SilentlyContinue).Trim()
                if ($tok) { $hdrs["X-BotAgy-Token"] = $tok }
            }
            $h = Invoke-RestMethod -Uri "http://127.0.0.1:18790/health" -Headers $hdrs -TimeoutSec 2 -ErrorAction Stop
            if ($null -eq $h.queue) { break }
            $pendingScopes = if ($null -ne $h.queue.pendingScopes) { [int]($h.queue.pendingScopes) } else { 0 }
            $activeScopes = [int]($h.queue.activeScopes)
            $pendingCb = if ($null -ne $h.queue.pendingCallbacks) { [int]($h.queue.pendingCallbacks) } else { 0 }
            $codexTasks = 0
            if ($null -ne $h.queue.tasks) {
                $codexTasks = [int]($h.queue.tasks.pending) + [int]($h.queue.tasks.running) + [int]($h.queue.tasks.delivering)
            }
            $heavyCnt = if ($null -ne $h.heavyTasks) { @($h.heavyTasks).Count } else { 0 }
            $bgActive = [bool]($h.browserGame.active)
            if ($pendingScopes -eq 0 -and $activeScopes -eq 0 -and $pendingCb -eq 0 -and $codexTasks -eq 0 -and $heavyCnt -eq 0 -and (-not $bgActive)) {
                $confirmedIdle = $true
                Write-Host "[IDLE] Daemon confirmed idle (pendingScopes=0, activeScopes=0, pendingCallbacks=0, codexTasks=0, heavyTasks=0)."
                break
            }
            Write-Host "[WAIT] Daemon busy (pendingScopes=$pendingScopes, activeScopes=$activeScopes, pendingCallbacks=$pendingCb, codexTasks=$codexTasks, heavyTasks=$heavyCnt, browserGame=$bgActive); waiting..."
        } catch {
            $healthReachable = $false
            Write-Host "[INFO] Daemon /health unreachable ($($_.Exception.Message)); proceeding to stop."
            break
        }
        Start-Sleep -Seconds 2
    }
    if ($healthReachable -and (-not $confirmedIdle)) {
        Write-Warning "[WARN] WaitIdleSec (${WaitIdleSec}s) elapsed before daemon became completely idle; proceeding with stop."
    }
}

function Test-BotProcessOwnership([int]$TargetPid, [string]$Role) {
    if ($TargetPid -le 0) { return $false }
    $cim = Get-CimInstance Win32_Process -Filter "ProcessId=$TargetPid" -ErrorAction SilentlyContinue
    if (-not $cim) { return $false }
    $exePath = [string]$cim.ExecutablePath
    $cmdLine = [string]$cim.CommandLine
    $procName = [string]$cim.Name
    if ($exePath -and $exePath -like "$RootDir\*") { return $true }
    if ($cmdLine -and $cmdLine -like "*$RootDir*") { return $true }
    if ($Role -eq "daemon") {
        return ($procName -like "node*") -and ($cmdLine -like "*src\index.ts*" -or $cmdLine -like "*src/index.ts*")
    }
    if ($Role -eq "gate4b") {
        return ($procName -like "llama-server*") -or ($cmdLine -like "*llama-server*" -and $cmdLine -like "*18791*")
    }
    return $false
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

# 3. 终止 PID 文件记录的子进程树（先核验进程命令行/路径归属，防止旧 PID 被系统复用误杀无关进程）
foreach ($pair in @(@{ Name = "daemon"; File = "daemon.pid" }, @{ Name = "gate4b"; File = "gate4b.pid" })) {
    $pf = Join-Path $StateDir $pair.File
    if (Test-Path $pf) {
        $rawPid = (Get-Content -Path $pf -ErrorAction SilentlyContinue | Select-Object -First 1)
        if ($rawPid -match '^\d+$') {
            $candidatePid = [int]$rawPid
            $existingProc = Get-Process -Id $candidatePid -ErrorAction SilentlyContinue
            if ($existingProc) {
                if (Test-BotProcessOwnership -TargetPid $candidatePid -Role $pair.Name) {
                    Stop-ProcessTreeByPid -TargetPid $candidatePid -Label $pair.Name
                } else {
                    Write-Warning "[SKIP] Stale $($pair.File) PID=$candidatePid belongs to unrelated process ($($existingProc.ProcessName)); skipping taskkill."
                }
            }
        }
        Remove-Item -Path $pf -Force -ErrorAction SilentlyContinue
    }
}

# 4. 兜底清理仍占用 :18790 / :18791 的当前项目进程树
foreach ($portInfo in @(@{ Port = 18790; Role = "daemon" }, @{ Port = 18791; Role = "gate4b" })) {
    $port = $portInfo.Port
    $conns = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue
    foreach ($c in $conns) {
        $ownerPid = [int]$c.OwningProcess
        if (Test-BotProcessOwnership -TargetPid $ownerPid -Role $portInfo.Role) {
            Stop-ProcessTreeByPid -TargetPid $ownerPid -Label "port :$port listener"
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
