param(
    [switch]$SkipTunnel,
    [string]$RootDir = ""
)

$ErrorActionPreference = "Stop"
if (-not $RootDir) {
    $RootDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
}

function Test-LocalPort([int]$Port) {
    $c = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue
    return [bool]$c
}

function Wait-LocalPort([int]$Port, [int]$TimeoutSec = 25) {
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ((Get-Date) -lt $deadline) {
        if (Test-LocalPort $Port) { return $true }
        Start-Sleep -Milliseconds 500
    }
    return $false
}

# 0. 硬互斥防双开检查：避免同机器另一套机器人实例同时连接同一 OneBot 端口
if (Test-LocalPort 8001) {
    throw "Another bot service is still listening on :8001! Stop the conflicting bot process before starting BotAgy_Daemon."
}

# 1. 若本机注册了配套 OneBot / 可选桥接计划任务，按配置按需确保在线（纯本机早报模式不再自动拉起旧版 :8766 桥接与公网隧道）
$cfgTomlPath = Join-Path $RootDir "config\config.toml"
$cfgRaw = if (Test-Path $cfgTomlPath) { Get-Content -Path $cfgTomlPath -Raw -ErrorAction SilentlyContinue } else { "" }
if ($cfgRaw -match '(?m)^\s*proxy_url\s*=\s*"https?://(?:127\.0\.0\.1|localhost):(\d+)') {
    $cfgProxyPort = [int]$Matches[1]
    if (-not (Test-LocalPort $cfgProxyPort)) {
        Write-Warning "Configured local proxy port :$cfgProxyPort is NOT listening. If your agent CLI requires a proxy, make sure it is up."
    }
}
$useLegacyBridge = $cfgRaw -match '(?m)^\s*bridge_health_url\s*=\s*"https?://[^"]*:8766'
$useLegacyTunnel = (-not $SkipTunnel) -and ($cfgRaw -match '(?m)^\s*tunnel_log_path\s*=\s*"[^"]+"')

$infraList = @(
    @{ Task = "MaiBot_SnowLuma"; Port = 3003; Timeout = 25 }
)
if ($useLegacyBridge) {
    $infraList += @{ Task = "MaiBot_GrokBridge"; Port = 8766; Timeout = 15 }
}

foreach ($infra in $infraList) {
    if (-not (Test-LocalPort $infra.Port)) {
        $t = Get-ScheduledTask -TaskName $infra.Task -ErrorAction SilentlyContinue
        if ($t) {
            if (-not $t.Settings.Enabled) {
                Enable-ScheduledTask -TaskName $infra.Task | Out-Null
            }
            Start-ScheduledTask -TaskName $infra.Task
            Write-Host "[INFRA] Starting $($infra.Task)..."
            if (-not (Wait-LocalPort -Port $infra.Port -TimeoutSec $infra.Timeout)) {
                Write-Warning "$($infra.Task) did not open :$($infra.Port) within $($infra.Timeout)s."
            } else {
                Write-Host "[OK]    $($infra.Task) listening on :$($infra.Port)"
            }
        }
    } else {
        Write-Host "[OK]    $($infra.Task) already listening on :$($infra.Port)"
    }
}

if ($useLegacyTunnel) {
    $tunTask = Get-ScheduledTask -TaskName "MaiBot_GrokTunnel" -ErrorAction SilentlyContinue
    if ($tunTask -and $tunTask.State -ne "Running") {
        $cfProc = Get-Process -Name "cloudflared" -ErrorAction SilentlyContinue
        if (-not $cfProc) {
            if (-not $tunTask.Settings.Enabled) {
                Enable-ScheduledTask -TaskName "MaiBot_GrokTunnel" | Out-Null
            }
            Start-ScheduledTask -TaskName "MaiBot_GrokTunnel"
            Write-Host "[INFRA] Started MaiBot_GrokTunnel (Cloudflare Quick Tunnel)."
            if ($env:QQ_CORTEX_TUNNEL_SYNC_SCRIPT -and (Test-Path $env:QQ_CORTEX_TUNNEL_SYNC_SCRIPT)) {
                Start-Process -FilePath "powershell.exe" `
                    -ArgumentList "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$($env:QQ_CORTEX_TUNNEL_SYNC_SCRIPT)`" -NoBrowser" `
                    -WindowStyle Hidden | Out-Null
            }
        }
    }
}

# 2. 注册并启用 BotAgy_Gate4B 与 BotAgy_Daemon
if (-not (Get-ScheduledTask -TaskName "BotAgy_Daemon" -ErrorAction SilentlyContinue)) {
    & "$RootDir\scripts\register-tasks.ps1" -RootDir $RootDir
}

foreach ($tn in @("BotAgy_Gate4B", "BotAgy_Daemon")) {
    $t = Get-ScheduledTask -TaskName $tn -ErrorAction Stop
    if (-not $t.Settings.Enabled) {
        Enable-ScheduledTask -TaskName $tn | Out-Null
    }
}

# 3. 启动本地 4B 注意力门控 (:18791) 并校验 /health
if (-not (Test-LocalPort 18791)) {
    Start-ScheduledTask -TaskName "BotAgy_Gate4B"
    Write-Host "[START] Triggered BotAgy_Gate4B (:18791)..."
}
if (-not (Wait-LocalPort -Port 18791 -TimeoutSec 30)) {
    $gateErrLog = Join-Path $RootDir "logs\gate4b.err.log"
    throw "BotAgy_Gate4B failed to bind :18791 within 30s. Check $gateErrLog"
}
$gateReady = $false
for ($i = 0; $i -lt 30; $i++) {
    try {
        $r = Invoke-RestMethod -Uri "http://127.0.0.1:18791/health" -TimeoutSec 2
        if ($r.status -eq "ok") { $gateReady = $true; break }
    } catch {}
    Start-Sleep -Milliseconds 500
}
if (-not $gateReady) {
    throw "BotAgy_Gate4B /health did not reach ok within 15s."
}
Write-Host "[OK]    BotAgy_Gate4B healthy on http://127.0.0.1:18791/health"

# 4. 启动 BotAgy_Daemon (:18790) 并校验 /health
if (-not (Test-LocalPort 18790)) {
    Start-ScheduledTask -TaskName "BotAgy_Daemon"
    Write-Host "[START] Triggered BotAgy_Daemon (:18790)..."
}
if (-not (Wait-LocalPort -Port 18790 -TimeoutSec 20)) {
    $daemonErrLog = Join-Path $RootDir "logs\daemon.err.log"
    throw "BotAgy_Daemon failed to bind :18790 within 20s. Check $daemonErrLog"
}
$daemonHealth = $null
$csrfFile = Join-Path $RootDir "data\state\webui_csrf.token"
for ($i = 0; $i -lt 20; $i++) {
    try {
        $hdrs = @{}
        if (Test-Path $csrfFile) {
            $tok = (Get-Content $csrfFile -Raw -ErrorAction SilentlyContinue).Trim()
            if ($tok) { $hdrs["X-BotAgy-Token"] = $tok }
        }
        $h = Invoke-RestMethod -Uri "http://127.0.0.1:18790/health" -Headers $hdrs -TimeoutSec 3
        if ($h.ok) {
            $daemonHealth = $h
            if ($h.snowlumaWsConnected) { break }
        }
    } catch {}
    Start-Sleep -Milliseconds 500
}
if (-not $daemonHealth) {
    throw "BotAgy_Daemon /health check failed."
}
Write-Host ("[OK]    BotAgy_Daemon healthy: bot=" + $daemonHealth.bot + " | model=" + $daemonHealth.activeChatModel + " | snowlumaWS=" + $daemonHealth.snowlumaWsConnected)
