param(
    [string]$RootDir = "",
    [string]$ProxyUrl = ""
)

$ErrorActionPreference = "Stop"
if (-not $RootDir) {
    $RootDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
}

$ToolsDir = Join-Path $RootDir "data\tools"
New-Item -ItemType Directory -Force -Path $ToolsDir | Out-Null
$OutExe = Join-Path $ToolsDir "yt-dlp.exe"

if (-not $ProxyUrl) {
    $CfgPath = Join-Path $RootDir "config\config.toml"
    if (Test-Path -LiteralPath $CfgPath) {
        $Match = Select-String -LiteralPath $CfgPath -Pattern '^\s*proxy_url\s*=\s*"([^"]+)"' | Select-Object -First 1
        if ($Match -and $Match.Matches.Count -gt 0) {
            $ProxyUrl = $Match.Matches[0].Groups[1].Value.Trim()
        }
    }
}

$Url = "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe"
$TmpExe = "$OutExe.tmp"
Write-Host "[YT-DLP] Downloading official standalone yt-dlp.exe from GitHub Releases..."
if ($ProxyUrl) {
    Invoke-WebRequest -UseBasicParsing -Uri $Url -Proxy $ProxyUrl -OutFile $TmpExe
} else {
    Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $TmpExe
}

Move-Item -LiteralPath $TmpExe -Destination $OutExe -Force
$Ver = (& $OutExe --version).Trim()
Write-Host "[OK] yt-dlp $Ver installed in $OutExe"
