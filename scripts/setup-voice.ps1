param(
    [string]$Archive = "",
    [string]$RootDir = ""
)

$ErrorActionPreference = "Stop"
if (-not $RootDir) {
    $RootDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
}

$VoiceDir = Join-Path $RootDir "data\voice"
$ModelName = "sherpa-onnx-paraformer-zh-small-2024-03-09"
$ExpectedSha256 = "DA92B3DB5218C5BE53AAD53E57D1B6E63E7FC98A0E054FBDD6DBE18E9C6B1450"

New-Item -ItemType Directory -Force -Path $VoiceDir | Out-Null

if (-not $Archive) {
    $Archive = Join-Path $VoiceDir "model.tar.bz2"
    if (-not (Test-Path -LiteralPath $Archive)) {
        $Url = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/$ModelName.tar.bz2"
        Write-Host "[VOICE] Downloading $ModelName (~78MB) from GitHub Releases..."
        Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $Archive
    }
}

Write-Host "[VOICE] Verifying SHA-256 checksum..."
$ActualHash = (Get-FileHash -LiteralPath $Archive -Algorithm SHA256).Hash
if ($ActualHash -ne $ExpectedSha256) {
    throw "Voice model archive SHA-256 mismatch! Expected $ExpectedSha256, got $ActualHash"
}

$PkgJson = Join-Path $VoiceDir "package.json"
if (-not (Test-Path -LiteralPath $PkgJson)) {
    Set-Content -LiteralPath $PkgJson -Value '{"name":"qq-cortex-local-voice","private":true}' -Encoding UTF8
}

$PortableNpm = Join-Path $RootDir "runtime\node\npm.cmd"
$NpmCmd = if (Test-Path -LiteralPath $PortableNpm) { $PortableNpm } else { "npm.cmd" }
if (Test-Path -LiteralPath (Join-Path $RootDir "runtime\node")) {
    $env:Path = (Join-Path $RootDir "runtime\node") + ";" + $env:Path
}

Write-Host "[VOICE] Installing silk-wasm@3.7.1 and sherpa-onnx-node@2.0.4 into data\voice..."
& $NpmCmd install --prefix $VoiceDir --ignore-scripts --no-audit --no-fund --save-exact silk-wasm@3.7.1 sherpa-onnx-node@2.0.4
if ($LASTEXITCODE -ne 0) {
    throw "npm install for local voice dependencies failed ($LASTEXITCODE)"
}

Write-Host "[VOICE] Extracting model.int8.onnx and tokens.txt..."
& tar.exe -xf $Archive -C $VoiceDir --strip-components 1 "$ModelName/model.int8.onnx" "$ModelName/tokens.txt"
if ($LASTEXITCODE -ne 0) {
    throw "Extracting Paraformer ONNX files failed ($LASTEXITCODE)"
}

Write-Host "[OK] Local offline Chinese voice recognizer installed in $VoiceDir"
