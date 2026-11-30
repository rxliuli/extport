# Standalone Windows installer for @extport/cli (https://extport.dev)
# Usage:
#   irm https://extport.dev/install.ps1 | iex
#
# Environment variables:
#   EXTPORT_HOME              - Install root (default: %USERPROFILE%\.extport)
#   EXTPORT_VERSION           - CLI version or dist-tag to install (default: latest)
#   EXTPORT_NODE_DIST_BASE    - Custom Node.js dist mirror (default: https://nodejs.org/dist)
#   EXTPORT_NPM_REGISTRY      - Custom npm registry URL (falls back to NPM_CONFIG_REGISTRY)
#   EXTPORT_TARBALL_URL       - Direct @extport/cli tarball URL (for testing)
#   EXTPORT_TARBALL_INTEGRITY - Expected SRI integrity for EXTPORT_TARBALL_URL
#   EXTPORT_NO_MODIFY_PATH    - Set to "1" to skip updating User PATH
#   EXTPORT_UPGRADE           - Set to "1" when invoked by `extport upgrade`

$script:InstallStopSignal = 'EXTPORT_INSTALL_STOP'

# Keep Node 24 LTS aligned with install.sh
$script:NodeVersion = 'v24.22.3'
$script:NodeSha256WinX64 = 'e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f'
$script:NodeSha256WinArm64 = 'b3cc74a295b39d4f273271e96f58c06dd2b35757ca12abec64c7d0598b434f14'

function Write-Say {
    param([string]$Message = '')
    Write-Host $Message
}

function Test-IsInstallStopException {
    param([System.Management.Automation.ErrorRecord]$ErrorRecord)
    return $null -ne $ErrorRecord -and $null -ne $ErrorRecord.Exception -and $ErrorRecord.Exception.Message -eq $script:InstallStopSignal
}

function Test-ShouldKeepShellOpenAfterFailure {
    # Only `irm ... | iex` typed in an already-open interactive shell should keep
    # the window alive. CI, script files, and `powershell -Command "..."` must exit non-zero.
    if ($env:CI -eq 'true' -or $env:CI -eq '1') {
        return $false
    }
    if ($PSCommandPath) {
        return $false
    }
    if (-not [Environment]::UserInteractive) {
        return $false
    }
    try {
        $commandLine = (Get-CimInstance Win32_Process -Filter "ProcessId=$PID" -ErrorAction Stop).CommandLine
        if ($commandLine -match '(^|\s)-(Command|File|EncodedCommand)(\s|$)') {
            return $false
        }
    } catch {
        return $false
    }
    return $true
}

function Exit-Installer {
    param([int]$Code = 1)
    $global:LASTEXITCODE = $Code
    if (-not (Test-ShouldKeepShellOpenAfterFailure)) {
        exit $Code
    }
    throw $script:InstallStopSignal
}

function Fail-Installer {
    param([string]$Message)
    Write-Host ("error: " + $Message) -ForegroundColor Red
    Exit-Installer -Code 1
}

function Get-UserHomeDir {
    if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
        return $env:USERPROFILE
    }
    if (-not [string]::IsNullOrWhiteSpace($env:HOME)) {
        return $env:HOME
    }
    return [Environment]::GetFolderPath('UserProfile')
}

function Get-NodeArch {
    if (-not [Environment]::Is64BitOperatingSystem) {
        Write-Say "extport's standalone Windows installer requires 64-bit Windows (x64 or arm64)."
        Write-Say "On other platforms, run it with Node.js (v20.12+):"
        Write-Say "  npx @extport/cli"
        Exit-Installer -Code 1
    }

    try {
        $osArch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToUpperInvariant()
        if ($osArch -eq 'ARM64') {
            return 'arm64'
        }
        if ($osArch -eq 'X64') {
            return 'x64'
        }
    } catch {
        # Older .NET Framework versions may not expose RuntimeInformation.OSArchitecture
    }

    $archEnv = if (-not [string]::IsNullOrWhiteSpace($env:PROCESSOR_ARCHITEW6432)) {
        $env:PROCESSOR_ARCHITEW6432
    } else {
        $env:PROCESSOR_ARCHITECTURE
    }
    if ($archEnv -and $archEnv.ToUpperInvariant() -eq 'ARM64') {
        return 'arm64'
    }
    return 'x64'
}

function Get-TarExe {
    if ($env:SystemRoot) {
        $sysTar = Join-Path $env:SystemRoot 'System32\tar.exe'
        if (Test-Path -LiteralPath $sysTar -PathType Leaf) {
            return $sysTar
        }
    }
    $cmd = Get-Command tar.exe -ErrorAction SilentlyContinue
    if ($cmd) {
        return $cmd.Source
    }
    return $null
}

function Invoke-DownloadWithRetry {
    param(
        [string]$Uri,
        [string]$OutFile,
        [int]$MaxAttempts = 3
    )

    $lastError = $null
    for ($attempt = 1; $attempt -le $MaxAttempts; $attempt++) {
        try {
            Invoke-WebRequest -Uri $Uri -OutFile $OutFile -UseBasicParsing -ErrorAction Stop
            return
        } catch {
            $lastError = $_
            if ($attempt -lt $MaxAttempts) {
                Start-Sleep -Seconds $attempt
            }
        }
    }

    Fail-Installer ("Failed to download " + $Uri + "`n  " + $lastError.Exception.Message)
}

function Read-PackageVersion {
    param([string]$PackageJsonPath)
    if (-not (Test-Path -LiteralPath $PackageJsonPath -PathType Leaf)) {
        return ''
    }
    try {
        $pkg = Get-Content -LiteralPath $PackageJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($null -ne $pkg -and $pkg.PSObject.Properties['version'] -and $pkg.version -is [string]) {
            return $pkg.version
        }
    } catch {
        return ''
    }
    return ''
}

function Normalize-PathEntry {
    param([string]$Entry)
    if ([string]::IsNullOrWhiteSpace($Entry)) {
        return ''
    }
    return $Entry.Trim().TrimEnd('\', '/')
}

function Test-PathListContains {
    param(
        [string]$PathList,
        [string]$TargetDir
    )
    if ([string]::IsNullOrWhiteSpace($PathList)) {
        return $false
    }
    $needle = Normalize-PathEntry $TargetDir
    foreach ($entry in ($PathList -split ';')) {
        if ((Normalize-PathEntry $entry) -ieq $needle) {
            return $true
        }
    }
    return $false
}

function Add-UserPathEntry {
    param([string]$BinDir)

    $currentUserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    if (-not (Test-PathListContains -PathList $currentUserPath -TargetDir $BinDir)) {
        $updated = if ([string]::IsNullOrWhiteSpace($currentUserPath)) {
            $BinDir
        } else {
            $currentUserPath.TrimEnd(';') + ';' + $BinDir
        }
        [Environment]::SetEnvironmentVariable('Path', $updated, 'User')
    }

    if (-not (Test-PathListContains -PathList $env:Path -TargetDir $BinDir)) {
        $env:Path = if ([string]::IsNullOrWhiteSpace($env:Path)) {
            $BinDir
        } else {
            $BinDir + ';' + $env:Path
        }
        return $true
    }
    return $false
}

function Remove-StaleSwapDirs {
    param([string]$ExtportHome)
    foreach ($pattern in @('.node-old.*', '.app-old.*')) {
        Get-ChildItem -LiteralPath $ExtportHome -Filter $pattern -Force -ErrorAction SilentlyContinue | ForEach-Object {
            Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

function Invoke-Install {
    # Function-scoped StrictMode keeps installation predictable without affecting
    # the caller's interactive shell when invoked via `irm ... | iex`.
    Set-StrictMode -Version 3.0

    # Ensure TLS 1.2 is enabled on Windows PowerShell 5.1
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    } catch {
        # Ignore on platforms where SecurityProtocol is managed automatically
    }

    $userHome = Get-UserHomeDir
    if ([string]::IsNullOrWhiteSpace($userHome)) {
        Fail-Installer 'Could not determine user home directory.'
    }

    $extportHome = if (-not [string]::IsNullOrWhiteSpace($env:EXTPORT_HOME)) {
        $env:EXTPORT_HOME
    } else {
        Join-Path $userHome '.extport'
    }
    $requestedVersion = if (-not [string]::IsNullOrWhiteSpace($env:EXTPORT_VERSION)) {
        $env:EXTPORT_VERSION
    } else {
        'latest'
    }
    $nodeDistBase = if (-not [string]::IsNullOrWhiteSpace($env:EXTPORT_NODE_DIST_BASE)) {
        $env:EXTPORT_NODE_DIST_BASE.TrimEnd('/')
    } else {
        'https://nodejs.org/dist'
    }
    $npmRegistry = if (-not [string]::IsNullOrWhiteSpace($env:EXTPORT_NPM_REGISTRY)) {
        $env:EXTPORT_NPM_REGISTRY.TrimEnd('/')
    } elseif (-not [string]::IsNullOrWhiteSpace($env:NPM_CONFIG_REGISTRY)) {
        $env:NPM_CONFIG_REGISTRY.TrimEnd('/')
    } else {
        'https://registry.npmjs.org'
    }
    $tarballUrlOverride = if ($null -ne $env:EXTPORT_TARBALL_URL) { $env:EXTPORT_TARBALL_URL } else { '' }
    $tarballIntegrityOverride = if ($null -ne $env:EXTPORT_TARBALL_INTEGRITY) { $env:EXTPORT_TARBALL_INTEGRITY } else { '' }
    $noModifyPath = ($env:EXTPORT_NO_MODIFY_PATH -eq '1')
    $isUpgrade = ($env:EXTPORT_UPGRADE -eq '1')

    $nodeArch = Get-NodeArch
    $expectedNodeSha256 = if ($nodeArch -eq 'arm64') {
        $script:NodeSha256WinArm64
    } else {
        $script:NodeSha256WinX64
    }

    $tarExe = Get-TarExe
    if (-not $tarExe) {
        Fail-Installer "Windows built-in tar.exe was not found. Upgrade to Windows 10 1803+ or run with Node.js 20.12+: npx @extport/cli"
    }

    New-Item -ItemType Directory -Force -Path $extportHome | Out-Null
    Remove-StaleSwapDirs -ExtportHome $extportHome

    $tmpBase = if (-not [string]::IsNullOrWhiteSpace($env:TEMP)) { $env:TEMP } else { [IO.Path]::GetTempPath() }
    $tmpDir = Join-Path $tmpBase ("extport-install-" + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null

    $stageNode = ''
    $stageApp = ''
    $oldNode = ''
    $oldApp = ''

    try {
        $nodeDir = Join-Path $extportHome 'node'
        $appDir = Join-Path $extportHome 'app'
        $binDir = Join-Path $extportHome 'bin'
        $nodeBin = Join-Path $nodeDir 'node.exe'

        # 1. Install or reuse bundled private Node.js runtime
        $currentNodeVersion = ''
        if (Test-Path -LiteralPath $nodeBin -PathType Leaf) {
            try {
                $currentNodeVersion = (& $nodeBin -v 2>$null | Out-String).Trim()
            } catch {
                $currentNodeVersion = ''
            }
        }

        if ($currentNodeVersion -eq $script:NodeVersion) {
            Write-Say ("Using bundled Node.js " + $script:NodeVersion)
        } else {
            $nodeArchive = "node-$($script:NodeVersion)-win-$nodeArch.zip"
            $nodeUrl = "$nodeDistBase/$($script:NodeVersion)/$nodeArchive"
            $nodeArchivePath = Join-Path $tmpDir $nodeArchive

            Write-Say ("Downloading bundled Node.js " + $script:NodeVersion + " (win-" + $nodeArch + ")...")
            Invoke-DownloadWithRetry -Uri $nodeUrl -OutFile $nodeArchivePath

            $actualSha256 = (Get-FileHash -LiteralPath $nodeArchivePath -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
            if ($actualSha256 -ne $expectedNodeSha256) {
                Fail-Installer ("SHA-256 mismatch for " + $nodeArchive + " (expected " + $expectedNodeSha256 + ", got " + $actualSha256 + ")")
            }

            $stageNode = Join-Path $extportHome (".node-stage." + $PID)
            New-Item -ItemType Directory -Force -Path $stageNode | Out-Null

            & $tarExe -xf $nodeArchivePath -C $stageNode --strip-components=1 2>$null
            if ($LASTEXITCODE -ne 0) {
                # Fallback to built-in Expand-Archive if tar.exe does not support .zip (e.g. non-bsdtar)
                $zipExtractDir = Join-Path $tmpDir 'node-zip-extract'
                New-Item -ItemType Directory -Force -Path $zipExtractDir | Out-Null
                Expand-Archive -LiteralPath $nodeArchivePath -DestinationPath $zipExtractDir -Force
                $innerRoot = Get-ChildItem -LiteralPath $zipExtractDir -Directory | Select-Object -First 1
                if (-not $innerRoot) {
                    Fail-Installer ("Failed to extract " + $nodeArchive)
                }
                Get-ChildItem -LiteralPath $innerRoot.FullName -Force | ForEach-Object {
                    Move-Item -LiteralPath $_.FullName -Destination $stageNode -Force
                }
            }

            $stageNodeBin = Join-Path $stageNode 'node.exe'
            if (-not (Test-Path -LiteralPath $stageNodeBin -PathType Leaf)) {
                Fail-Installer 'Extracted Node.js archive is missing node.exe'
            }
            Unblock-File -LiteralPath $stageNodeBin -ErrorAction SilentlyContinue

            $verifiedVer = (& $stageNodeBin -v 2>$null | Out-String).Trim()
            if ($LASTEXITCODE -ne 0 -or -not $verifiedVer) {
                Fail-Installer ("Bundled Node.js " + $script:NodeVersion + " failed to execute.")
            }

            if (Test-Path -LiteralPath $nodeDir) {
                $oldNode = Join-Path $extportHome (".node-old." + $PID)
                Move-Item -LiteralPath $nodeDir -Destination $oldNode -Force
            }
            Move-Item -LiteralPath $stageNode -Destination $nodeDir -Force
            $stageNode = ''

            if ($oldNode) {
                # If invoked via `extport upgrade`, the parent node.exe may still lock the old folder;
                # ignore cleanup errors here and let Remove-StaleSwapDirs remove it on the next run.
                Remove-Item -LiteralPath $oldNode -Recurse -Force -ErrorAction SilentlyContinue
                $oldNode = ''
            }
        }

        # Read previous CLI version (if upgrading)
        $prevVersion = Read-PackageVersion -PackageJsonPath (Join-Path $appDir 'package.json')

        # 2. Fetch and verify @extport/cli tarball using the bundled Node.js runtime
        Write-Say 'Downloading @extport/cli...'
        $fetchScriptPath = Join-Path $tmpDir 'fetch-cli.cjs'
        $fetchScriptContent = @'
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

function verifyIntegrity(buf, integrity, shasum) {
  if (integrity) {
    const idx = integrity.indexOf("-");
    if (idx <= 0) throw new Error(`Unsupported integrity format: ${integrity}`);
    const algo = integrity.slice(0, idx);
    const expected = integrity.slice(idx + 1);
    const actual = crypto.createHash(algo).update(buf).digest("base64");
    if (actual !== expected) {
      throw new Error(`Integrity mismatch for @extport/cli tarball (expected ${integrity}, got ${algo}-${actual})`);
    }
    return;
  }
  if (shasum) {
    const actual = crypto.createHash("sha1").update(buf).digest("hex");
    if (actual !== shasum) {
      throw new Error(`SHA-1 mismatch for @extport/cli tarball (expected ${shasum}, got ${actual})`);
    }
  }
}

(async () => {
  const tmpDir = process.env.EXTPORT_TMP_DIR;
  const registry = (process.env.EXTPORT_NPM_REGISTRY || "https://registry.npmjs.org").replace(/\/+$/, "");
  const requestedVersion = process.env.EXTPORT_VERSION || "latest";
  let tarballUrl = process.env.EXTPORT_TARBALL_URL || "";
  let integrity = process.env.EXTPORT_TARBALL_INTEGRITY || "";
  let shasum = "";
  let version = "";

  if (!tarballUrl) {
    const metaRes = await fetch(`${registry}/@extport/cli/${encodeURIComponent(requestedVersion)}`, {
      headers: { accept: "application/json" },
    });
    if (!metaRes.ok) {
      throw new Error(`Failed to fetch @extport/cli@${requestedVersion} metadata from npm (HTTP ${metaRes.status})`);
    }
    const meta = await metaRes.json();
    tarballUrl = meta?.dist?.tarball || "";
    integrity = meta?.dist?.integrity || "";
    shasum = meta?.dist?.shasum || "";
    version = meta?.version || "";
    if (!tarballUrl) {
      throw new Error("npm registry response did not include a tarball URL");
    }
  }

  const tarRes = await fetch(tarballUrl);
  if (!tarRes.ok) {
    throw new Error(`Failed to download @extport/cli tarball (HTTP ${tarRes.status})`);
  }
  const buf = Buffer.from(await tarRes.arrayBuffer());
  verifyIntegrity(buf, integrity, shasum);
  fs.writeFileSync(path.join(tmpDir, "cli.tgz"), buf);
  if (version) {
    fs.writeFileSync(path.join(tmpDir, "cli-version.txt"), version);
  }
})().catch((err) => {
  console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
'@
        [IO.File]::WriteAllText($fetchScriptPath, $fetchScriptContent, [Text.UTF8Encoding]::new($false))

        $prevTmpEnv = $env:EXTPORT_TMP_DIR
        $prevVerEnv = $env:EXTPORT_VERSION
        $prevRegEnv = $env:EXTPORT_NPM_REGISTRY
        $prevUrlEnv = $env:EXTPORT_TARBALL_URL
        $prevIntEnv = $env:EXTPORT_TARBALL_INTEGRITY
        try {
            $env:EXTPORT_TMP_DIR = $tmpDir
            $env:EXTPORT_VERSION = $requestedVersion
            $env:EXTPORT_NPM_REGISTRY = $npmRegistry
            $env:EXTPORT_TARBALL_URL = $tarballUrlOverride
            $env:EXTPORT_TARBALL_INTEGRITY = $tarballIntegrityOverride

            & $nodeBin $fetchScriptPath
            $fetchExit = $LASTEXITCODE
        } finally {
            $env:EXTPORT_TMP_DIR = $prevTmpEnv
            $env:EXTPORT_VERSION = $prevVerEnv
            $env:EXTPORT_NPM_REGISTRY = $prevRegEnv
            $env:EXTPORT_TARBALL_URL = $prevUrlEnv
            $env:EXTPORT_TARBALL_INTEGRITY = $prevIntEnv
        }

        if ($fetchExit -ne 0) {
            Exit-Installer -Code $fetchExit
        }

        $cliTgzPath = Join-Path $tmpDir 'cli.tgz'
        $stageApp = Join-Path $extportHome (".app-stage." + $PID)
        New-Item -ItemType Directory -Force -Path $stageApp | Out-Null

        & $tarExe -xzf $cliTgzPath -C $stageApp --strip-components=1
        if ($LASTEXITCODE -ne 0) {
            Fail-Installer 'Failed to extract @extport/cli archive.'
        }

        $stageEntry = Join-Path $stageApp 'dist\cli.mjs'
        if (-not (Test-Path -LiteralPath $stageEntry -PathType Leaf)) {
            Fail-Installer 'Downloaded @extport/cli archive is missing dist\cli.mjs'
        }

        if (Test-Path -LiteralPath $appDir) {
            $oldApp = Join-Path $extportHome (".app-old." + $PID)
            Move-Item -LiteralPath $appDir -Destination $oldApp -Force
        }
        Move-Item -LiteralPath $stageApp -Destination $appDir -Force
        $stageApp = ''
        if ($oldApp) {
            Remove-Item -LiteralPath $oldApp -Recurse -Force -ErrorAction SilentlyContinue
            $oldApp = ''
        }

        $newVersion = Read-PackageVersion -PackageJsonPath (Join-Path $appDir 'package.json')

        # 3. Write extport.cmd (PowerShell / CMD) and extport (Git Bash / MSYS2) wrappers
        New-Item -ItemType Directory -Force -Path $binDir | Out-Null

        $cmdWrapper = @(
            '@echo off'
            'setlocal'
            'if "%EXTPORT_HOME%"=="" ('
            '  for %%I in ("%~dp0..") do set "EXTPORT_HOME=%%~fI"'
            ')'
            'set "EXTPORT_INSTALL_METHOD=installer"'
            '"%EXTPORT_HOME%\node\node.exe" "%EXTPORT_HOME%\app\dist\cli.mjs" %*'
            'exit /b %ERRORLEVEL%'
        ) -join "`r`n"
        $cmdWrapperPath = Join-Path $binDir 'extport.cmd'
        $cmdWrapperTmp = Join-Path $tmpDir 'extport.cmd'
        [IO.File]::WriteAllText($cmdWrapperTmp, ($cmdWrapper + "`r`n"), [Text.UTF8Encoding]::new($false))
        Move-Item -LiteralPath $cmdWrapperTmp -Destination $cmdWrapperPath -Force

        $shWrapper = @(
            '#!/bin/sh'
            'set -eu'
            'if [ -z "${EXTPORT_HOME:-}" ]; then'
            '  SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"'
            '  EXTPORT_HOME="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"'
            'fi'
            'export EXTPORT_INSTALL_METHOD="installer"'
            'export EXTPORT_HOME'
            'exec "$EXTPORT_HOME/node/node.exe" "$EXTPORT_HOME/app/dist/cli.mjs" "$@"'
        ) -join "`n"
        $shWrapperPath = Join-Path $binDir 'extport'
        $shWrapperTmp = Join-Path $tmpDir 'extport'
        [IO.File]::WriteAllText($shWrapperTmp, ($shWrapper + "`n"), [Text.UTF8Encoding]::new($false))
        Move-Item -LiteralPath $shWrapperTmp -Destination $shWrapperPath -Force

        # Write shell env scripts for dot-sourcing (e.g. `. "$env:USERPROFILE\.extport\env.ps1"`)
        $envPs1Content = @(
            '# extport shell setup'
            '& {'
            '    param([string]$Root)'
            '    $binDir = Join-Path $Root ''bin'''
            '    $needle = $binDir.Trim().TrimEnd(''\'', ''/'')'
            '    $exists = $false'
            '    if (-not [string]::IsNullOrWhiteSpace($env:Path)) {'
            '        foreach ($entry in ($env:Path -split '';'')) {'
            '            if ($entry.Trim().TrimEnd(''\'', ''/'') -ieq $needle) {'
            '                $exists = $true'
            '                break'
            '            }'
            '        }'
            '    }'
            '    if (-not $exists) {'
            '        $env:Path = if ([string]::IsNullOrWhiteSpace($env:Path)) {'
            '            $binDir'
            '        } else {'
            '            $binDir + '';'' + $env:Path'
            '        }'
            '    }'
            '} $PSScriptRoot'
        ) -join "`r`n"
        $envPs1Path = Join-Path $extportHome 'env.ps1'
        $envPs1Tmp = Join-Path $tmpDir 'env.ps1'
        [IO.File]::WriteAllText($envPs1Tmp, ($envPs1Content + "`r`n"), [Text.UTF8Encoding]::new($false))
        Move-Item -LiteralPath $envPs1Tmp -Destination $envPs1Path -Force

        $posixEnvContent = @(
            '#!/bin/sh'
            '# extport shell setup (Git Bash / MSYS2)'
            '_extport_home="${EXTPORT_HOME:-$HOME/.extport}"'
            'case ":${PATH:-}:" in'
            '  *":${_extport_home}/bin:"*) ;;'
            '  *) export PATH="${_extport_home}/bin:${PATH:-}" ;;'
            'esac'
            'unset _extport_home'
        ) -join "`n"
        $posixEnvPath = Join-Path $extportHome 'env'
        $posixEnvTmp = Join-Path $tmpDir 'env'
        [IO.File]::WriteAllText($posixEnvTmp, ($posixEnvContent + "`n"), [Text.UTF8Encoding]::new($false))
        Move-Item -LiteralPath $posixEnvTmp -Destination $posixEnvPath -Force

        # Verify the installed binary works (keep stderr visible for diagnostics)
        & $cmdWrapperPath --version > $null
        if ($LASTEXITCODE -ne 0) {
            Fail-Installer 'Installed extport wrapper failed to execute.'
        }

        # 4. Configure User PATH idempotently and update current PowerShell session
        $addedToSessionPath = $false
        if (-not $noModifyPath) {
            $addedToSessionPath = Add-UserPathEntry -BinDir $binDir
        }

        if ($prevVersion -and $newVersion -and ($prevVersion -ne $newVersion)) {
            Write-Say ("Upgraded extport v" + $prevVersion + " -> v" + $newVersion + " (" + $cmdWrapperPath + ")")
        } elseif ($prevVersion -and ($prevVersion -eq $newVersion)) {
            Write-Say ("extport v" + $newVersion + " is up to date (" + $cmdWrapperPath + ")")
        } else {
            $displayVer = if ($newVersion) { $newVersion } else { 'latest' }
            Write-Say ("Installed extport v" + $displayVer + " (" + $cmdWrapperPath + ")")
        }

        if ($isUpgrade) {
            return
        }

        $defaultExtportHome = Join-Path $userHome '.extport'
        $envPs1Display = if ((Normalize-PathEntry $extportHome) -ieq (Normalize-PathEntry $defaultExtportHome)) {
            '$env:USERPROFILE\.extport\env.ps1'
        } else {
            $envPs1Path
        }

        if ($addedToSessionPath) {
            Write-Say ''
            Write-Say ('Added extport to your User PATH (ready to use in this PowerShell window; in other open shells, run: . "' + $envPs1Display + '").')
        } elseif (-not (Test-PathListContains -PathList $env:Path -TargetDir $binDir)) {
            Write-Say ''
            Write-Say 'To start using extport in this session, run:'
            Write-Say ('  . "' + $envPs1Display + '"')
        }

        Write-Say ''
        Write-Say 'Get started:'
        Write-Say '  extport port firefox <chrome-web-store-url>'
    } finally {
        if ($tmpDir -and (Test-Path -LiteralPath $tmpDir)) {
            Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
        }
        if ($stageNode -and (Test-Path -LiteralPath $stageNode)) {
            Remove-Item -LiteralPath $stageNode -Recurse -Force -ErrorAction SilentlyContinue
        }
        if ($stageApp -and (Test-Path -LiteralPath $stageApp)) {
            Remove-Item -LiteralPath $stageApp -Recurse -Force -ErrorAction SilentlyContinue
        }
        if ($oldNode -and (Test-Path -LiteralPath $oldNode)) {
            Remove-Item -LiteralPath $oldNode -Recurse -Force -ErrorAction SilentlyContinue
        }
        if ($oldApp -and (Test-Path -LiteralPath $oldApp)) {
            Remove-Item -LiteralPath $oldApp -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

$previousErrorActionPreference = $ErrorActionPreference
$previousProgressPreference = $ProgressPreference
try {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    Invoke-Install
} catch {
    if (Test-IsInstallStopException $_) {
        if (Test-ShouldKeepShellOpenAfterFailure) {
            return
        }
        exit $global:LASTEXITCODE
    }
    throw
} finally {
    $ErrorActionPreference = $previousErrorActionPreference
    $ProgressPreference = $previousProgressPreference
}
