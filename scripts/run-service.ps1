param(
    [Parameter(Mandatory = $true)]
    [ValidateSet("gate4b", "daemon")]
    [string]$Service,
    [string]$RootDir = ""
)

$ErrorActionPreference = "Stop"
if (-not $RootDir) {
    $RootDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
}
$LogDir = Join-Path $RootDir "logs"
$StateDir = Join-Path $RootDir "data\state"

New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
New-Item -ItemType Directory -Force -Path $StateDir | Out-Null

switch ($Service) {
    "gate4b" {
        $llamaDir = Join-Path $RootDir "runtime\llama"
        $llamaExe = Join-Path $llamaDir "llama-server.exe"
        $modelPath = Join-Path $RootDir "runtime\models\Qwen3.5-4B-Q4_K_M.gguf"
        $outLog = Join-Path $LogDir "gate4b.log"
        $errLog = Join-Path $LogDir "gate4b.err.log"
        $pidFile = Join-Path $StateDir "gate4b.pid"

        $argList = "-m `"$modelPath`" --host 127.0.0.1 --port 18791 -ngl 99 -c 4096 -np 1 --no-webui --reasoning off"
        $p = Start-Process -FilePath $llamaExe `
            -ArgumentList $argList `
            -WorkingDirectory $llamaDir `
            -NoNewWindow -RedirectStandardOutput $outLog -RedirectStandardError $errLog -PassThru
        Set-Content -Path $pidFile -Value $p.Id -Encoding ASCII
        $p.WaitForExit()
        exit $p.ExitCode
    }
    "daemon" {
        $nodeExe = Join-Path $RootDir "runtime\node\node.exe"
        if (-not (Test-Path $nodeExe)) {
            $nodeExe = "node"
        }
        $entryTs = Join-Path $RootDir "src\index.ts"
        $outLog = Join-Path $LogDir "daemon.log"
        $errLog = Join-Path $LogDir "daemon.err.log"
        $pidFile = Join-Path $StateDir "daemon.pid"

        $cfgFile = Join-Path $RootDir "config\config.toml"
        $cfgProxy = "http://127.0.0.1:7897"
        if (Test-Path $cfgFile) {
            $m = Select-String -Path $cfgFile -Pattern '^\s*proxy_url\s*=\s*"([^"]*)"' | Select-Object -First 1
            if ($m) { $cfgProxy = $m.Matches[0].Groups[1].Value }
        }

        $env:NODE_NO_WARNINGS = "1"
        $nodeArgs = "`"$entryTs`""
        if ($cfgProxy) {
            $env:HTTP_PROXY = $cfgProxy
            $env:HTTPS_PROXY = $cfgProxy
            $env:NO_PROXY = "localhost,127.0.0.1,::1"
            $env:NODE_USE_ENV_PROXY = "1"
            $nodeArgs = "--use-env-proxy `"$entryTs`""
        }
        $restartFlagFile = Join-Path $StateDir "restart.requested"
        $exitCode = 0
        do {
            $restartRequested = $false
            if (Test-Path $restartFlagFile) {
                Remove-Item -Force $restartFlagFile -ErrorAction SilentlyContinue
            }
            $p = Start-Process -FilePath $nodeExe `
                -ArgumentList $nodeArgs `
                -WorkingDirectory $RootDir `
                -NoNewWindow -RedirectStandardOutput $outLog -RedirectStandardError $errLog -PassThru
            Set-Content -Path $pidFile -Value $p.Id -Encoding ASCII
            $p.WaitForExit()
            $exitCode = $p.ExitCode
            if ($exitCode -eq 75 -or (Test-Path $restartFlagFile)) {
                Remove-Item -Force $restartFlagFile -ErrorAction SilentlyContinue
                $restartRequested = $true
                Start-Sleep -Milliseconds 500
            }
        } while ($restartRequested)
        exit $exitCode
    }
}
