param(
    [bool]$EnableAtLogon = $true,
    [string]$RootDir = ""
)

$ErrorActionPreference = "Stop"
if (-not $RootDir) {
    $RootDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
}
$RunnerScript = Join-Path $RootDir "scripts\run-service.ps1"

$services = @(
    @{
        Task  = "BotAgy_Gate4B"
        Svc   = "gate4b"
        Delay = "PT25S"
        Desc  = "qq-cortex 本地 Qwen3.5-4B 注意力门控服务 (127.0.0.1:18791)"
    },
    @{
        Task  = "BotAgy_Daemon"
        Svc   = "daemon"
        Delay = "PT35S"
        Desc  = "qq-cortex Node 24 核心聊天与受控工具守护进程 (127.0.0.1:18790)"
    }
)

$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 999 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew `
    -StartWhenAvailable

foreach ($item in $services) {
    $args = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$RunnerScript`" -Service $($item.Svc)"
    $action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $args -WorkingDirectory $RootDir
    $regParams = @{
        TaskName    = $item.Task
        Description = $item.Desc
        Action      = $action
        Principal   = $principal
        Settings    = $settings
        Force       = $true
    }
    if ($EnableAtLogon) {
        $trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
        $trigger.Delay = $item.Delay
        $regParams["Trigger"] = $trigger
    }
    Register-ScheduledTask @regParams | Out-Null
    Write-Host "[REGISTERED] $($item.Task) (AtLogon=$EnableAtLogon, Delay=$($item.Delay))"
}
