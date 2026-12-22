$Url = "http://127.0.0.1:18790/"
try {
    $h = Invoke-RestMethod -Uri "http://127.0.0.1:18790/health" -TimeoutSec 3
    $botLabel = if ($h.bot) { $h.bot } else { "qq-cortex" }
    Write-Host ("[OK] " + $botLabel + " 守护进程在线 (model=" + $h.activeChatModel + "), 正在打开本地 WebUI: " + $Url)
} catch {
    Write-Warning "BotAgy_Daemon (:18790) 尚未启动，正在先拉起服务..."
    & "$PSScriptRoot\start-bot-agy.ps1"
}
Start-Process $Url
