$RootDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$BaseUrl = "http://127.0.0.1:18790"
$CsrfFile = Join-Path $RootDir "data\state\webui_csrf.token"
$AccessKeyFile = Join-Path $RootDir "data\state\webui_access.key"

function Get-LocalWebUiHeaders {
    $hdrs = @{}
    if (Test-Path $CsrfFile) {
        $tok = (Get-Content $CsrfFile -Raw -ErrorAction SilentlyContinue).Trim()
        if ($tok) { $hdrs["X-BotAgy-Token"] = $tok }
    } elseif (Test-Path $AccessKeyFile) {
        $k = (Get-Content $AccessKeyFile -Raw -ErrorAction SilentlyContinue).Trim()
        if ($k) { $hdrs["X-BotAgy-Access-Key"] = $k }
    }
    return $hdrs
}

try {
    $hdrs = Get-LocalWebUiHeaders
    $h = Invoke-RestMethod -Uri "$BaseUrl/health" -Headers $hdrs -TimeoutSec 3
    $botLabel = if ($h.bot) { $h.bot } else { "qq-cortex" }
    $modelLabel = if ($h.activeChatModel) { " (model=$($h.activeChatModel))" } else { "" }
    Write-Host ("[OK] " + $botLabel + " 守护进程在线" + $modelLabel + "，正在打开本地 WebUI...")
} catch {
    Write-Warning "BotAgy_Daemon (:18790) 尚未启动，正在先拉起服务..."
    & "$PSScriptRoot\start-bot-agy.ps1"
}

$openUrl = "$BaseUrl/"
try {
    $hdrs = Get-LocalWebUiHeaders
    if ($hdrs.Count -gt 0) {
        $tRes = Invoke-RestMethod -Method Post -Uri "$BaseUrl/auth/webui-ticket" -Headers $hdrs -TimeoutSec 3
        if ($tRes.ok -and $tRes.ticket) {
            $openUrl = "$BaseUrl/?ticket=$($tRes.ticket)"
        }
    }
} catch {
    # 若配置了自定义 webui_password 且未命中默认本地密钥，自动回退打开登录页手动输入口令
}
Start-Process $openUrl
