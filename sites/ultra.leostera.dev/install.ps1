#Requires -Version 5.1
<#
.SYNOPSIS
  UltraLang installer for Windows (x86_64 / arm64) — installs the compiler-only `ultra.exe`
  binary and runs `ultra setup` to fetch the hash-pinned `std` package (RFD0039 §3.7).
.EXAMPLE
  irm https://ultra.leostera.dev/install.ps1 | iex
.EXAMPLE
  & ([scriptblock]::Create((irm https://ultra.leostera.dev/install.ps1))) -Version v0.89
.EXAMPLE
  .\install.ps1 -Version v0.89 -Prefix "$HOME\.local" -NoStd
.PARAMETER Version
  Release tag, e.g. v0.89 or 0.89 (default: latest).
.PARAMETER Prefix
  Install prefix (<Prefix>\bin).
.PARAMETER InstallDir
  Destination bin directory (default: $HOME\.local\bin).
.PARAMETER Repo
  GitHub repository (default: leostera/ultralang).
.PARAMETER Archive
  Install from a local .tar.gz or .zip archive instead of downloading.
.PARAMETER NoStd
  Skip running `ultra setup` to fetch the pinned std package.
.PARAMETER Offline
  Do not access network (skips `ultra setup` unless -StdArchive is provided).
.PARAMETER StdArchive
  Local std package .tar.gz passed to `ultra setup --archive`.
.PARAMETER CacheDir
  Package cache directory passed to `ultra setup --cache-dir`.
.PARAMETER Proxy
  Package proxy URL passed to `ultra setup --proxy`.
.PARAMETER NoModifyPath
  Skip adding InstallDir to User PATH.
#>
[CmdletBinding()]
param(
  [string]$Version = "",
  [string]$Prefix = "",
  [string]$InstallDir = "",
  [string]$Repo = "",
  [string]$Archive = "",
  [switch]$NoStd,
  [switch]$Offline,
  [string]$StdArchive = "",
  [string]$CacheDir = "",
  [string]$Proxy = "",
  [switch]$NoModifyPath
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

# Flags win over legacy ULTRA_* env vars (kept only as silent back-compat).
$Repo = if ($PSBoundParameters.ContainsKey("Repo") -and $Repo) { $Repo } elseif ($env:ULTRA_REPO) { $env:ULTRA_REPO } else { "leostera/ultralang" }
$Version = if ($PSBoundParameters.ContainsKey("Version") -and $Version) { $Version } elseif ($env:ULTRA_VERSION) { $env:ULTRA_VERSION } else { "latest" }
$HasPrefix = $PSBoundParameters.ContainsKey("Prefix") -and $Prefix
$InstallDir = if ($PSBoundParameters.ContainsKey("InstallDir") -and $InstallDir) {
  $InstallDir
} elseif ($HasPrefix) {
  Join-Path ($Prefix.TrimEnd('\', '/')) "bin"
} elseif ($env:ULTRA_INSTALL_DIR) {
  $env:ULTRA_INSTALL_DIR
} else {
  Join-Path $HOME ".local\bin"
}
$LocalArchive = if ($PSBoundParameters.ContainsKey("Archive") -and $Archive) { $Archive } else { $env:ULTRA_ARCHIVE }
$SkipModifyPath = $NoModifyPath.IsPresent -or ($env:ULTRA_NO_MODIFY_PATH -eq "1")

function Write-Info([string]$Message) {
  Write-Host $Message
}

function Fail([string]$Message) {
  Write-Error $Message
  exit 1
}

function Get-Arch {
  $arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
  switch ($arch.ToUpperInvariant()) {
    "X64" { return "x86_64" }
    "AMD64" { return "x86_64" }
    "ARM64" { return "arm64" }
    default {
      Fail "Unsupported Windows architecture: $arch (UltraLang Windows binaries target x86_64 and arm64)."
    }
  }
}

function Get-ReleaseBaseUrl {
  if ($Version -eq "latest") {
    return "https://github.com/$Repo/releases/latest/download"
  }
  $tag = if ($Version.StartsWith("v")) { $Version } else { "v$Version" }
  # Accept two-part (v0.89) and legacy three-part (v0.88.2) version tags.
  if ($tag -notmatch '^v[0-9]+\.[0-9]+(\.[0-9]+)?$') {
    Fail "Invalid -Version='$Version' (expected 'latest', 'vMAJOR.MINOR' such as v0.89, or legacy 'vMAJOR.MINOR.PATCH')."
  }
  return "https://github.com/$Repo/releases/download/$tag"
}

function Parse-Checksums([string]$Path) {
  $map = @{}
  foreach ($rawLine in (Get-Content -Path $Path -Encoding UTF8)) {
    $line = $rawLine.Trim()
    if (-not $line) { continue }
    $parts = $line -split '\s+', 2
    if ($parts.Length -eq 2) {
      $hash = $parts[0].Trim().ToLowerInvariant()
      $name = $parts[1].Trim().TrimStart('*')
      $map[$name] = $hash
    }
  }
  return $map
}

function Select-Archive([hashtable]$Checksums, [string]$Arch) {
  $patterns = @(
    "ultralang-windows-$Arch.zip",
    "ultralang-windows-$Arch.tar.gz",
    "ultralang-*-$Arch-pc-windows-msvc.zip",
    "ultralang-*-$Arch-pc-windows-gnu.zip"
  )
  foreach ($pattern in $patterns) {
    foreach ($name in ($Checksums.Keys | Sort-Object)) {
      if ($name -like $pattern) {
        return $name
      }
    }
  }
  return $null
}

$Arch = Get-Arch
$BaseUrl = Get-ReleaseBaseUrl
$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("ultralang-install-" + [System.Guid]::NewGuid().ToString("N"))

try {
  New-Item -ItemType Directory -Path $TempDir -Force | Out-Null

  Write-Info "UltraLang installer (compiler-only release)"
  Write-Info "  platform:    windows/$Arch"
  if ($LocalArchive) {
    if (-not (Test-Path $LocalArchive)) { Fail "Local archive not found: $LocalArchive" }
    $ArchiveName = Split-Path -Leaf $LocalArchive
    $ArchivePath = $LocalArchive
    Write-Info "  archive:     $ArchivePath"
    Write-Info "  destination: $InstallDir"
  } else {
    if ($Offline.IsPresent) {
      Fail "-Offline requires -Archive <path> (cannot download from GitHub Releases)."
    }
    Write-Info "  release:     $BaseUrl"
    Write-Info "  destination: $InstallDir"

    $SumsPath = Join-Path $TempDir "SHA256SUMS.txt"
    Write-Info "Fetching SHA256SUMS.txt..."
    Invoke-WebRequest -UseBasicParsing -Uri "$BaseUrl/SHA256SUMS.txt" -OutFile $SumsPath

    $Checksums = Parse-Checksums -Path $SumsPath
    $ArchiveName = Select-Archive -Checksums $Checksums -Arch $Arch
    if (-not $ArchiveName) {
      Fail "No Windows $Arch archive found in SHA256SUMS.txt."
    }

    $ExpectedHash = $Checksums[$ArchiveName]
    $ArchiveUrl = "$BaseUrl/$ArchiveName"
    $ArchivePath = Join-Path $TempDir $ArchiveName

    Write-Info "Downloading $ArchiveName..."
    Invoke-WebRequest -UseBasicParsing -Uri $ArchiveUrl -OutFile $ArchivePath

    $ActualHash = (Get-FileHash -Path $ArchivePath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($ActualHash -ne $ExpectedHash) {
      Fail "SHA-256 verification failed for $ArchiveName!`n  expected: $ExpectedHash`n  actual:   $ActualHash"
    }
    Write-Info "Verified SHA-256: $ActualHash"
  }

  $ExtractDir = Join-Path $TempDir "extract"
  New-Item -ItemType Directory -Path $ExtractDir -Force | Out-Null

  if ($ArchiveName.EndsWith(".zip")) {
    Expand-Archive -Path $ArchivePath -DestinationPath $ExtractDir -Force
  } elseif ($ArchiveName.EndsWith(".tar.gz")) {
    & tar.exe -xzf $ArchivePath -C $ExtractDir
    if ($LASTEXITCODE -ne 0) { Fail "Failed to extract $ArchiveName using tar.exe." }
  } else {
    Fail "Unsupported archive format: $ArchiveName"
  }

  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null

  $Installed = @()
  foreach ($bin in @("ultra.exe", "ultrac.exe")) {
    $found = Get-ChildItem -Path $ExtractDir -Recurse -File -Filter $bin | Select-Object -First 1
    if ($null -ne $found) {
      $dest = Join-Path $InstallDir $bin
      Copy-Item -Path $found.FullName -Destination $dest -Force
      # Clean up any legacy .cmd wrapper from <= v0.89 installs on upgrade.
      $stem = [IO.Path]::GetFileNameWithoutExtension($bin)
      $legacyCmd = Join-Path $InstallDir "$stem.cmd"
      if (Test-Path $legacyCmd) {
        Remove-Item -Path $legacyCmd -Force
      }
      $Installed += $bin
    }
  }

  if ($Installed.Count -eq 0) {
    Fail "Archive $ArchiveName did not contain 'ultra.exe' or 'ultrac.exe'."
  }

  Write-Info ""
  Write-Info ("Installed: " + ($Installed -join ", ") + " -> $InstallDir")

  $hasUltra = $Installed -contains "ultra.exe"
  $hasUltrac = $Installed -contains "ultrac.exe"

  if ($hasUltra) {
    $ultraExe = Join-Path $InstallDir "ultra.exe"
    if ($NoStd.IsPresent) {
      Write-Info "Stdlib:    skipped (-NoStd); run 'ultra setup' later to fetch the pinned std package."
    } elseif ($Offline.IsPresent -and (-not $StdArchive)) {
      Write-Info "Stdlib:    skipped (-Offline); run 'ultra setup' (or 'ultra setup --archive <std.tar.gz>') later."
    } else {
      if ($StdArchive -and (-not (Test-Path $StdArchive))) {
        Fail "-StdArchive not found: $StdArchive"
      }
      & $ultraExe setup --help *>$null
      if ($LASTEXITCODE -eq 0) {
        $setupArgs = @("setup")
        if ($StdArchive) { $setupArgs += @("--archive", $StdArchive) }
        if ($CacheDir) { $setupArgs += @("--cache-dir", $CacheDir) }
        if ($Proxy) { $setupArgs += @("--proxy", $Proxy) }
        if ($Offline.IsPresent) { $setupArgs += "--offline" }
        Write-Info "Bootstrapping pinned std package via 'ultra setup'..."
        & $ultraExe @setupArgs
        if ($LASTEXITCODE -ne 0) { Fail "'ultra setup' failed (exit $LASTEXITCODE); re-run 'ultra setup' or pass -NoStd." }
        Write-Info "Stdlib:    pinned std package ready in package cache"
      } else {
        Write-Info "Stdlib:    note: installed ultra does not support 'ultra setup' yet; use workspace ./lib or --lib-dir <dir>."
      }
    }
  }

  if (-not $SkipModifyPath) {
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $segments = @()
    if ($userPath) {
      $segments = $userPath -split ';' | Where-Object { $_ -and $_.Trim() -ne "" }
    }
    $alreadyInPath = $false
    foreach ($seg in $segments) {
      if ($seg.TrimEnd('\').Equals($InstallDir.TrimEnd('\'), [System.StringComparison]::OrdinalIgnoreCase)) {
        $alreadyInPath = $true
        break
      }
    }
    if (-not $alreadyInPath) {
      $newPath = if ($userPath) { "$userPath;$InstallDir" } else { $InstallDir }
      [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
      if ($env:Path -notlike "*$InstallDir*") {
        $env:Path = "$InstallDir;$env:Path"
      }
      Write-Info "Added $InstallDir to your User PATH (restart new terminals to pick it up)."
    }
  }

  $readyCmd = if ($hasUltra -and $hasUltrac) { "'ultra --help' or 'ultrac --help'" }
    elseif ($hasUltra) { "'ultra --help'" }
    else { "'ultrac --help'" }

  Write-Info ""
  Write-Info "Ready! Run $readyCmd to get started."
} finally {
  if (Test-Path $TempDir) {
    Remove-Item -Path $TempDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
