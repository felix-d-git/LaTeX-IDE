# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 felix-d-git and LaTeX-IDE contributors
#Requires -Version 5.1
<#
  Baut die Desktop-Release fuer LaTeX-IDE:
   1. Staging-Ordner installer\out\staging zusammenstellen (Client ohne dist,
      Server, package.json/-lock, build.js, LICENSE, THIRD_PARTY_NOTICES.md,
      Windows-Starter, install-texlive.ps1; LICENSES-INSTALLER*.txt aus der
      Vorlage mit Quell-Link .../tree/v<version>) und dort npm ci /
      node build.js / npm prune --omit=dev --omit=optional ausfuehren,
      danach ungenutzte pdfjs-dist-Teile loeschen.
   2. Offizielles Node 26 win-x64 ZIP laden (SHA256 gegen SHASUMS256.txt
      pruefen) und nach staging\node entpacken (inkl. LICENSE, sonst Abbruch).
   3. Windows-Installer per Inno Setup 6/7 (ISCC.exe) bauen, falls vorhanden.
   4. Zusaetzlich installer\out\LatexIDE-macOS.zip erzeugen (Staging ohne
      Windows-Node und Windows-Dateien, dafuer mit installer\macos\install.command).

  Nutzung:
    powershell -File installer\build-release.ps1              # voller Build
    powershell -File installer\build-release.ps1 -StagingOnly # nur Schritt 1 (kein npm ci noetig - siehe -WhatIf)
    powershell -File installer\build-release.ps1 -WhatIf      # nur anzeigen, was kopiert wuerde
    ... -MacStagingOut <ordner>  # macOS-Paket nur als Ordner ablegen, kein ZIP
                                 # (CI: das ZIP baut ein Linux-Job mit chmod +x)
#>

param(
    [switch]$StagingOnly,
    [switch]$WhatIf,
    [string]$MacStagingOut,
    [string]$NodeVersion = "26.15.1"
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue' # PS 5.1: Fortschrittsbalken bremst Downloads stark aus

$RepoRoot = Split-Path -Parent $PSScriptRoot
$InstallerDir = $PSScriptRoot
$OutDir = Join-Path $InstallerDir 'out'
$StagingDir = Join-Path $OutDir 'staging'
$AppVersion = (Get-Content (Join-Path $RepoRoot 'package.json') -Raw | ConvertFrom-Json).version
# {{REPO}} in den Lizenzhinweisen: Actions-Repo (Fork), sonst repository.url aus package.json.
$AppRepo = $env:GITHUB_REPOSITORY
if (-not $AppRepo) {
    $AppRepo = ((Get-Content (Join-Path $RepoRoot 'package.json') -Raw | ConvertFrom-Json).repository.url -replace '^git\+', '' -replace '^https?://github\.com/', '' -replace '\.git$', '')
}

function Write-Step($msg) {
    Write-Host "=== $msg ===" -ForegroundColor Cyan
}

# --- 1. Staging zusammenstellen -------------------------------------------

Write-Step "Staging-Ordner vorbereiten: $StagingDir"

if ($WhatIf) {
    Write-Host "[WhatIf] Wuerde loeschen und neu anlegen: $StagingDir"
} else {
    if (Test-Path $StagingDir) {
        Remove-Item -Path $StagingDir -Recurse -Force
    }
    New-Item -ItemType Directory -Force -Path $StagingDir | Out-Null
}

function Copy-ToStaging($relSource, $relDest, [string[]]$excludeDirs = @()) {
    $src = Join-Path $RepoRoot $relSource
    $dst = Join-Path $StagingDir $relDest
    if ($WhatIf) {
        Write-Host "[WhatIf] Kopiere $relSource -> installer\out\staging\$relDest (exclude: $($excludeDirs -join ', '))"
        return
    }
    if (Test-Path $src -PathType Container) {
        New-Item -ItemType Directory -Force -Path $dst | Out-Null
        Get-ChildItem -Path $src -Force | ForEach-Object {
            if ($excludeDirs -contains $_.Name) { return }
            $itemDst = Join-Path $dst $_.Name
            if ($_.PSIsContainer) {
                Copy-Item -Path $_.FullName -Destination $itemDst -Recurse -Force
            } else {
                Copy-Item -Path $_.FullName -Destination $itemDst -Force
            }
        }
    } else {
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dst) | Out-Null
        Copy-Item -Path $src -Destination $dst -Force
    }
}

# Lizenzhinweise aus der Vorlage: {{TAG}} -> v<version>, damit der Quell-Link auf genau diesen Stand zeigt.
function Write-LicenseNotice($relSource, $relDest) {
    $src = Join-Path $RepoRoot $relSource
    $dst = Join-Path $StagingDir $relDest
    if ($WhatIf) {
        Write-Host "[WhatIf] Erzeuge $relSource -> installer\out\staging\$relDest ({{TAG}} = v$AppVersion)"
        return
    }
    $text = [IO.File]::ReadAllText($src)
    if (-not $text.Contains('{{TAG}}')) { throw "$relSource enthaelt keinen Platzhalter {{TAG}}." }
    [IO.File]::WriteAllText($dst, $text.Replace('{{TAG}}', "v$AppVersion").Replace('{{REPO}}', $AppRepo), [Text.UTF8Encoding]::new($false))
}

Copy-ToStaging 'client' 'client' -excludeDirs @('dist')
Copy-ToStaging 'server' 'server'
Copy-ToStaging 'desktop' 'desktop'
Copy-ToStaging 'package.json' 'package.json'
Copy-ToStaging 'package-lock.json' 'package-lock.json'
Copy-ToStaging 'build.js' 'build.js'
Copy-ToStaging 'LICENSE' 'LICENSE'
Copy-ToStaging 'LICENSES' 'LICENSES'
Copy-ToStaging 'THIRD_PARTY_NOTICES.md' 'THIRD_PARTY_NOTICES.md'
Copy-ToStaging 'AUTHORS' 'AUTHORS'
Write-LicenseNotice (Join-Path 'installer' 'LICENSES-INSTALLER.txt') 'LICENSES-INSTALLER.txt'
Write-LicenseNotice (Join-Path 'installer\windows' 'LICENSES-INSTALLER-en.txt') 'LICENSES-INSTALLER-en.txt'
Copy-ToStaging (Join-Path 'installer\windows' 'install-texlive.ps1') 'install-texlive.ps1'
Copy-ToStaging (Join-Path 'installer\windows' 'LatexIDE.cmd') 'LatexIDE.cmd'
Copy-ToStaging (Join-Path 'installer\windows' 'LatexIDE-Server.cmd') 'LatexIDE-Server.cmd'
Copy-ToStaging (Join-Path 'installer\windows' 'LatexIDE-Lokal.vbs') 'LatexIDE-Lokal.vbs'

if ($WhatIf) {
    Write-Host "[WhatIf] Trockenlauf beendet - kein npm ci / build / prune ausgefuehrt."
    return
}

if ($StagingOnly) {
    Write-Host "Nur Staging-Kopie ausgefuehrt (-StagingOnly). npm ci / build.js / prune uebersprungen."
    exit 0
}

# --- 2. npm ci / build / prune im Staging ----------------------------------

Write-Step "npm ci in staging"
Push-Location $StagingDir
try {
    # Keine Lifecycle-Scripts fremder Pakete (#177); nur esbuild braucht seins.
    npm ci --ignore-scripts
    if ($LASTEXITCODE -ne 0) { throw "npm ci fehlgeschlagen (Exit $LASTEXITCODE)" }
    npm rebuild esbuild
    if ($LASTEXITCODE -ne 0) { throw "npm rebuild esbuild fehlgeschlagen (Exit $LASTEXITCODE)" }

    Write-Step "node build.js (Client-Bundle bauen)"
    node build.js
    if ($LASTEXITCODE -ne 0) { throw "node build.js fehlgeschlagen (Exit $LASTEXITCODE)" }

    # optional raus: @napi-rs/canvas braucht nur pdf.js unter Node, die App nutzt pdf.js im Browser.
    Write-Step "npm prune --omit=dev --omit=optional"
    npm prune --omit=dev --omit=optional
    if ($LASTEXITCODE -ne 0) { throw "npm prune fehlgeschlagen (Exit $LASTEXITCODE)" }
    # prune laesst den leeren Scope-Ordner stehen.
    $NapiDir = Join-Path $StagingDir 'node_modules\@napi-rs'
    if ((Test-Path $NapiDir) -and -not (Get-ChildItem $NapiDir -Force)) { Remove-Item $NapiDir }

    # pdf.js ist in bundle.js gebuendelt, Worker und wasm-Dateien kopiert build.js nach client\dist; der Server laedt pdfjs-dist nicht.
    # Ungenutzte Teile raus, u. a. pdf.sandbox* mit QuickJS (MIT, ohne Lizenztext im Paket). LICENSE bleibt.
    Write-Step "Ungenutzte pdfjs-dist-Dateien entfernen"
    $PdfjsDir = Join-Path $StagingDir 'node_modules\pdfjs-dist'
    $PdfjsUnused = @('cmaps', 'standard_fonts', 'legacy', 'image_decoders', 'web', 'types', 'wasm', 'iccs', 'build\pdf.sandbox*') |
        ForEach-Object { Join-Path $PdfjsDir $_ }
    Get-Item -Path $PdfjsUnused -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force
    # Eigene Lizenzen (Adobe-cmaps, Foxit/Liberation-Fonts, ICC-Profile, QuickJS) deckt THIRD_PARTY_NOTICES nicht ab.
    $PdfjsLeft = Get-Item -Path $PdfjsUnused -ErrorAction SilentlyContinue
    if ($PdfjsLeft) { throw "pdfjs-dist-Teile ohne Lizenzhinweis im Staging: $($PdfjsLeft.FullName -join ', ')" }

    # KaTeX: das Bundle nutzt dist\katex.mjs, /katex liefert dist\ aus. src\ (eigene Lizenzen, u. a.
    # AMS-METAFONT-Quelle, MathJax-Dateien) und die CLI braucht die App nicht.
    Write-Step "Ungenutzte katex-Dateien entfernen"
    $KatexDir = Join-Path $StagingDir 'node_modules\katex'
    $KatexUnused = @('src', 'cli.js') |
        ForEach-Object { Join-Path $KatexDir $_ }
    Get-Item -Path $KatexUnused -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force
    $KatexLeft = Get-Item -Path $KatexUnused -ErrorAction SilentlyContinue
    if ($KatexLeft) { throw "katex-Teile ohne Lizenzhinweis im Staging: $($KatexLeft.FullName -join ', ')" }
} finally {
    Pop-Location
}

# --- 3. Node 26 win-x64 laden und pruefen ------------------------------

Write-Step "Node.js $NodeVersion (win-x64) laden"

$NodeDistBase = "https://nodejs.org/dist/v$NodeVersion"
$NodeZipName = "node-v$NodeVersion-win-x64.zip"
$TmpDir = Join-Path $env:LOCALAPPDATA "Temp\latex-installer-test"
New-Item -ItemType Directory -Force -Path $TmpDir | Out-Null
$NodeZipPath = Join-Path $TmpDir $NodeZipName
$ShaSumsPath = Join-Path $TmpDir 'SHASUMS256.txt'

Invoke-WebRequest -Uri "$NodeDistBase/$NodeZipName" -OutFile $NodeZipPath -UseBasicParsing
Invoke-WebRequest -Uri "$NodeDistBase/SHASUMS256.txt" -OutFile $ShaSumsPath -UseBasicParsing

$expectedLine = Select-String -Path $ShaSumsPath -Pattern ([regex]::Escape($NodeZipName)) | Select-Object -First 1
if (-not $expectedLine) {
    throw "Konnte $NodeZipName nicht in SHASUMS256.txt finden."
}
$expectedHash = ($expectedLine.Line -split '\s+')[0].ToLower()
$actualHash = (Get-FileHash -Path $NodeZipPath -Algorithm SHA256).Hash.ToLower()

if ($expectedHash -ne $actualHash) {
    throw "SHA256-Mismatch fuer $NodeZipName!`nErwartet: $expectedHash`nErhalten: $actualHash"
}
Write-Host "SHA256 OK: $NodeZipName"

$NodeExtractDir = Join-Path $TmpDir 'node-extract'
if (Test-Path $NodeExtractDir) { Remove-Item -Path $NodeExtractDir -Recurse -Force }
Expand-Archive -Path $NodeZipPath -DestinationPath $NodeExtractDir -Force

$NodeSrcDir = Get-ChildItem -Path $NodeExtractDir -Directory | Select-Object -First 1
$NodeDestDir = Join-Path $StagingDir 'node'
if (Test-Path $NodeDestDir) { Remove-Item -Path $NodeDestDir -Recurse -Force }
Copy-Item -Path $NodeSrcDir.FullName -Destination $NodeDestDir -Recurse -Force

if (-not (Test-Path (Join-Path $NodeDestDir 'LICENSE'))) {
    throw "LICENSE-Datei nicht im Node-ZIP gefunden - ohne sie darf Node.js nicht mitgeliefert werden."
}
if (-not (Test-Path (Join-Path $NodeDestDir 'node.exe'))) {
    throw "node.exe nicht im entpackten Node-Ordner gefunden."
}
Write-Host "Node.js nach $NodeDestDir kopiert."

# --- 3b. Electron win32-x64 laden und pruefen (#212) ------------------------
# npm prune entfernt die devDependency, deshalb kommt die Laufzeit als eigener Ordner electron-runtime.

$ElectronVersion = ((Get-Content (Join-Path $RepoRoot 'package.json') -Raw | ConvertFrom-Json).devDependencies.electron) -replace '^[^0-9]*', ''
if (-not $ElectronVersion) { throw "electron fehlt in den devDependencies von package.json." }
Write-Step "Electron $ElectronVersion (win32-x64) laden"
$ElBase = "https://github.com/electron/electron/releases/download/v$ElectronVersion"
$ElSumsPath = Join-Path $TmpDir 'electron-SHASUMS256.txt'
Invoke-WebRequest -Uri "$ElBase/SHASUMS256.txt" -OutFile $ElSumsPath -UseBasicParsing
function Expand-ElectronAsset($name, $dest) {
    $zip = Join-Path $TmpDir $name
    Invoke-WebRequest -Uri "$ElBase/$name" -OutFile $zip -UseBasicParsing
    $line = Select-String -Path $ElSumsPath -Pattern ('[ *]' + [regex]::Escape($name) + '$') | Select-Object -First 1
    if (-not $line) { throw "Konnte $name nicht in SHASUMS256.txt finden." }
    if ((($line.Line -split '\s+')[0].ToLower()) -ne (Get-FileHash -Path $zip -Algorithm SHA256).Hash.ToLower()) {
        throw "SHA256-Mismatch fuer $name"
    }
    Write-Host "SHA256 OK: $name"
    Expand-Archive -Path $zip -DestinationPath $dest -Force
}
$ElDest = Join-Path $StagingDir 'electron-runtime'
if (Test-Path $ElDest) { Remove-Item -Path $ElDest -Recurse -Force }
Expand-ElectronAsset "electron-v$ElectronVersion-win32-x64.zip" $ElDest
# ffmpeg.dll ohne proprietaere Codecs (H.264/AAC), LGPL-2.1-or-later (#242)
$FfDir = Join-Path $TmpDir 'ffmpeg-extract'
if (Test-Path $FfDir) { Remove-Item -Path $FfDir -Recurse -Force }
Expand-ElectronAsset "ffmpeg-v$ElectronVersion-win32-x64.zip" $FfDir
Copy-Item -Path (Join-Path $FfDir 'ffmpeg.dll') -Destination (Join-Path $ElDest 'ffmpeg.dll') -Force
foreach ($f in @('electron.exe', 'ffmpeg.dll', 'LICENSE', 'LICENSES.chromium.html')) {
    if (-not (Test-Path (Join-Path $ElDest $f))) { throw "$f fehlt im Electron-ZIP - ohne Lizenztexte darf Electron nicht mitgeliefert werden." }
}
Write-Host "Electron nach $ElDest kopiert."

# Versionen in die Lizenzhinweise eintragen (auch fuers macOS-Paket, das aus dem Staging entsteht).
$env:ELECTRON_RUN_AS_NODE = '1'
try { $ChromiumVersion = (& (Join-Path $ElDest 'electron.exe') -p process.versions.chrome | Out-String).Trim() }
finally { Remove-Item Env:ELECTRON_RUN_AS_NODE }
if ($ChromiumVersion -notmatch '^\d+(\.\d+){3}$') { throw "Chromium-Version nicht lesbar: '$ChromiumVersion'" }
foreach ($f in @('LICENSES-INSTALLER.txt', 'LICENSES-INSTALLER-en.txt')) {
    $p = Join-Path $StagingDir $f
    $text = [IO.File]::ReadAllText($p).Replace('{{NODE}}', $NodeVersion).Replace('{{ELECTRON}}', $ElectronVersion).Replace('{{CHROMIUM}}', $ChromiumVersion)
    if ($text.Contains('{{')) { throw "$f enthaelt noch einen Platzhalter." }
    [IO.File]::WriteAllText($p, $text, [Text.UTF8Encoding]::new($false))
}

# --- 4. Inno Setup Compiler aufrufen (falls vorhanden) ---------------------

Write-Step "Windows-Installer bauen (Inno Setup)"

$IsccCandidates = @(
    $env:ISCC,
    "${env:ProgramFiles(x86)}\Inno Setup 7\ISCC.exe",
    "$env:ProgramFiles\Inno Setup 7\ISCC.exe",
    "$env:LOCALAPPDATA\Programs\Inno Setup 7\ISCC.exe",
    "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe",
    "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe"
)
$Iscc = $IsccCandidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1

if ($Iscc) {
    & $Iscc "/DMyAppVersion=$AppVersion" (Join-Path $InstallerDir 'windows\LatexIDE.iss')
    if ($LASTEXITCODE -ne 0) { throw "ISCC.exe fehlgeschlagen (Exit $LASTEXITCODE)" }
    Write-Host "Installer erzeugt unter installer\out\LatexIDE-Setup.exe"
} else {
    Write-Warning "Inno Setup 6/7 (ISCC.exe) nicht gefunden. Bitte installieren:"
    Write-Warning "  https://jrsoftware.org/isdl.php"
    Write-Warning "Gesucht: Umgebungsvariable ISCC, sonst $($IsccCandidates[1..($IsccCandidates.Count - 1)] -join ', ')"
    Write-Warning "Staging-Ordner ist fertig unter: $StagingDir - Installer-Build wird uebersprungen."
}

# --- 5. macOS-ZIP zusammenstellen ------------------------------------------

Write-Step "macOS-Paket erzeugen: installer\out\LatexIDE-macOS.zip"

# Temp statt out/: Nextcloud/AV sperrt sonst Dateien waehrend Compress-Archive
$MacStagingDir = if ($MacStagingOut) { $MacStagingOut } else { Join-Path $env:TEMP 'latexide-staging-macos' }
if (Test-Path $MacStagingDir) { Remove-Item -Path $MacStagingDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path $MacStagingDir | Out-Null

Get-ChildItem -Path $StagingDir -Force | ForEach-Object {
    if ($_.Name -in @('node', 'electron-runtime', 'install-texlive.ps1', 'LatexIDE.cmd', 'LatexIDE-Server.cmd', 'LatexIDE-Lokal.vbs', 'LICENSES-INSTALLER-en.txt')) { return }
    $dst = Join-Path $MacStagingDir $_.Name
    if ($_.PSIsContainer) {
        Copy-Item -Path $_.FullName -Destination $dst -Recurse -Force
    } else {
        Copy-Item -Path $_.FullName -Destination $dst -Force
    }
}
Copy-Item -Path (Join-Path $InstallerDir 'macos\install.command') -Destination (Join-Path $MacStagingDir 'install.command') -Force

if ($MacStagingOut) {
    Write-Host "macOS-Staging liegt unter $MacStagingOut (ZIP baut der Release-Workflow)."
    Write-Step "Fertig."
    return
}
# Compress-Archive speichert keine Unix-Rechte: install.command ist in diesem
# lokalen ZIP nicht ausfuehrbar (Mac: 'bash install.command'). Das Release-ZIP
# baut .github/workflows/release.yml auf Linux mit chmod +x.
Write-Warning "Lokales macOS-ZIP ohne Ausfuehrungsrecht fuer install.command - nur zum Testen."
$MacZipPath = Join-Path $OutDir 'LatexIDE-macOS.zip'
if (Test-Path $MacZipPath) { Remove-Item -Path $MacZipPath -Force }
Compress-Archive -Path (Join-Path $MacStagingDir '*') -DestinationPath $MacZipPath -Force
Remove-Item -Path $MacStagingDir -Recurse -Force

Write-Host "macOS-Paket erzeugt: $MacZipPath"
Write-Step "Fertig."
