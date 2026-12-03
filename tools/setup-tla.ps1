param(
    [switch]$Force
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$ToolsRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$JdkDir = Join-Path $ToolsRoot "jdk"
$TlaDir = Join-Path $ToolsRoot "tla"
$TlaJar = Join-Path $TlaDir "tla2tools.jar"

New-Item -ItemType Directory -Force -Path $JdkDir | Out-Null
New-Item -ItemType Directory -Force -Path $TlaDir | Out-Null

function Download-Fast {
    param([string]$Url, [string]$OutFile)
    $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
    if ($curl) {
        & $curl.Source -fL --retry 3 --connect-timeout 20 -o $OutFile $Url
        if ($LASTEXITCODE -ne 0) {
            throw "curl.exe failed with exit code $LASTEXITCODE for $Url"
        }
    } else {
        Invoke-WebRequest -Uri $Url -OutFile $OutFile -UseBasicParsing
    }
}

function Resolve-JavaExe {
    $localJava = Get-ChildItem -Path $JdkDir -Recurse -Filter "java.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($localJava) { return $localJava.FullName }
    $sysJava = Get-Command java -ErrorAction SilentlyContinue
    if ($sysJava) { return $sysJava.Source }
    return $null
}

$JavaExe = Resolve-JavaExe
if ($Force -or -not $JavaExe) {
    Write-Host "[setup-tla] Downloading portable Eclipse Temurin JDK 21 (Windows x64)..."
    $jdkZip = Join-Path $env:TEMP "temurin-jdk21-win-x64.zip"
    $jdkExtractTmp = Join-Path $env:TEMP "temurin-jdk21-extract"
    if (Test-Path $jdkExtractTmp) { Remove-Item -Recurse -Force $jdkExtractTmp }
    if (Test-Path $jdkZip) { Remove-Item -Force $jdkZip }

    $adoptiumUrl = "https://api.adoptium.net/v3/binary/latest/21/ga/windows/x64/jdk/hotspot/normal/eclipse?project=jdk"
    Download-Fast -Url $adoptiumUrl -OutFile $jdkZip

    Write-Host "[setup-tla] Extracting portable JDK into $JdkDir..."
    Expand-Archive -Path $jdkZip -DestinationPath $jdkExtractTmp -Force
    $innerRoot = Get-ChildItem -Path $jdkExtractTmp -Directory | Select-Object -First 1
    if (-not $innerRoot) {
        throw "Extracted JDK archive had no top-level directory."
    }
    if (Test-Path $JdkDir) { Remove-Item -Recurse -Force $JdkDir }
    Move-Item -Path $innerRoot.FullName -Destination $JdkDir
    Remove-Item -Force $jdkZip -ErrorAction SilentlyContinue
    Remove-Item -Recurse -Force $jdkExtractTmp -ErrorAction SilentlyContinue
    $JavaExe = Resolve-JavaExe
}

if (-not $JavaExe) {
    throw "Failed to locate java.exe after setup."
}
Write-Host "[setup-tla] Using Java: $JavaExe"
& $JavaExe -version

if ($Force -or -not (Test-Path $TlaJar)) {
    Write-Host "[setup-tla] Downloading tla2tools.jar from tlaplus/tlaplus releases..."
    $tlaUrl = "https://github.com/tlaplus/tlaplus/releases/latest/download/tla2tools.jar"
    Download-Fast -Url $tlaUrl -OutFile $TlaJar
}

if (-not (Test-Path $TlaJar)) {
    throw "Failed to download tla2tools.jar to $TlaJar"
}

Write-Host "[setup-tla] Verifying TLC tool invocation..."
$tlcHelp = & $JavaExe -cp $TlaJar tlc2.TLC -h 2>&1
if ($LASTEXITCODE -ne 0 -and -not ($tlcHelp -match "TLC")) {
    throw "TLC invocation failed: $tlcHelp"
}
Write-Host "[setup-tla] TLA+ / TLC toolchain ready at $TlaJar"
