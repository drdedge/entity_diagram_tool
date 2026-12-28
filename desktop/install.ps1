<#
.SYNOPSIS
  Installs structchart for the person running it. Needs no administrator rights.

.DESCRIPTION
  From the unzipped package:   powershell -ExecutionPolicy Bypass -File .\install.ps1
  Run it again with a newer package to upgrade. Charts are kept in Documents\Org Charts,
  apart from the program, and neither upgrading nor uninstalling touches them.

  structchart runs on Node.js. If this computer has it (version 22 or later) that copy is
  used; if not, it is fetched from nodejs.org and checked before it is used.
  structchart-windows-offline.zip has it inside, and fetches nothing.

.PARAMETER From
  The package: structchart-windows.zip, or a folder it was unzipped to. Without it, the
  package beside this script is used, and failing that it is downloaded.
.PARAMETER InstallDir
  Where the program goes. Default: %LOCALAPPDATA%\Programs\structchart
.PARAMETER ChartsDir
  Where charts are kept. Default: the folder Org Charts in your Documents
.PARAMETER DataDir
  Where the program keeps earlier versions of charts, deleted charts and its settings.
  Default: %LOCALAPPDATA%\structchart
.PARAMETER Connect
  Also connect Claude Code and Codex, if they are installed.
.PARAMETER NoOpen
  Do not open the app when finished.
.PARAMETER Uninstall
  Remove the program and leave the charts.
#>
param(
  [string]$From,
  [string]$InstallDir,
  [string]$ChartsDir,
  [string]$DataDir,
  [switch]$Connect,
  [switch]$NoOpen,
  [switch]$Uninstall
)

$ReleaseUrl = ''   # these are filled in when a release is built
$NodeVersion = ''
$NodeHash = ''

function Install-Structchart {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'   # drawing the bar makes Windows PowerShell download very slowly
  if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') {
    throw 'This computer limits what PowerShell may do, so the installer cannot run. Ask your IT team to install the package for you.'
  }
  if (-not $env:LOCALAPPDATA) { throw 'This installer is for Windows.' }

  $settings = $null
  $root = $InstallDir
  if (-not $root -and $PSScriptRoot -and (Test-Path (Join-Path $PSScriptRoot 'structchart.cmd'))) { $root = $PSScriptRoot }
  if (-not $root) { $root = Join-Path $env:LOCALAPPDATA 'Programs\structchart' }
  $root = [IO.Path]::GetFullPath($root)
  $current = Join-Path $root 'current'
  $node = Join-Path $current 'node.exe'
  $program = Join-Path $current 'desktop\desktop.mjs'
  $settingsFile = Join-Path $root 'settings.json'
  $shortcut = Join-Path ([Environment]::GetFolderPath('Programs')) 'structchart.lnk'
  $registry = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\structchart'
  if (Test-Path $settingsFile) { $settings = Get-Content $settingsFile -Raw | ConvertFrom-Json }
  $data = $DataDir
  if (-not $data -and $settings) { $data = $settings.dataDir }
  if (-not $data) { $data = Join-Path $env:LOCALAPPDATA 'structchart' }
  $data = [IO.Path]::GetFullPath($data)
  $charts = $ChartsDir
  if (-not $charts -and $settings) { $charts = $settings.chartsDir }
  if (-not $charts) { $charts = Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Org Charts' }
  $charts = [IO.Path]::GetFullPath($charts)

  function Stop-App { if (Test-Path $node) { & $node $program stop | Out-Null } }
  # Remove-Item can follow a junction and empty the folder behind it; this removes the link alone.
  function Remove-Link { if (Test-Path $current) { [IO.Directory]::Delete($current) } }
  function Get-NodeVersion($exe) {
    try { $v = & $exe -p 'process.versions.node' 2>$null; if ($LASTEXITCODE -eq 0) { return [version]"$v" } } catch { }
    return [version]'0.0'
  }
  function Get-File($url, $file) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    [Net.WebRequest]::DefaultWebProxy.Credentials = [Net.CredentialCache]::DefaultNetworkCredentials
    Invoke-WebRequest $url -OutFile $file -UseBasicParsing
  }
  function Expand-Zip($zip, $folder) {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($zip, $folder)
  }
  # Put node.exe at $to, from the first of these places that has a suitable one.
  function Add-Node($package, $to, $temp) {
    $cab = Join-Path $package 'node.cab'
    if (Test-Path $cab) {
      & (Join-Path $env:SystemRoot 'System32\expand.exe') $cab $to | Out-Null
      if (Test-Path $to) { return }
      throw 'The copy of Node.js in the package could not be unpacked.'
    }
    $wanted = [version]$NodeVersion.TrimStart('v')
    if ((Test-Path $node) -and (Get-NodeVersion $node) -ge $wanted) { Copy-Item $node $to; return }   # the one in use
    foreach ($found in @(Get-Command node.exe -CommandType Application -All -ErrorAction SilentlyContinue)) {
      if ((Get-NodeVersion $found.Source).Major -lt 22) { continue }
      # A copy, so that removing or changing that Node later does not break structchart.
      $real = & $found.Source -p 'process.execPath'
      Copy-Item $real $to
      Write-Host "Using the Node.js on this computer ($real)."
      return
    }
    Write-Host 'Fetching Node.js from nodejs.org (33 MB)...'
    $name = "node-$NodeVersion-win-x64"
    $zip = Join-Path $temp 'node.zip'
    try { Get-File "https://nodejs.org/dist/$NodeVersion/$name.zip" $zip }
    catch {
      if ((Test-Path $node) -and (Get-NodeVersion $node).Major -ge 22) { Copy-Item $node $to; return }
      throw "Node.js could not be fetched from nodejs.org ($($_.Exception.Message)). Use structchart-windows-offline.zip, which has it inside."
    }
    if ((Get-FileHash $zip -Algorithm SHA256).Hash -ne $NodeHash) { throw 'The copy of Node.js that was fetched is damaged or has been changed. Nothing was installed.' }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [IO.Compression.ZipFile]::OpenRead($zip)
    try { [IO.Compression.ZipFileExtensions]::ExtractToFile($archive.GetEntry("$name/node.exe"), $to) } finally { $archive.Dispose() }
  }

  if ($Uninstall) {
    if (-not (Test-Path (Join-Path $root 'structchart.cmd'))) { throw "structchart is not installed in $root" }
    Stop-App
    Remove-Link
    if (Test-Path $shortcut) { Remove-Item $shortcut }
    if (Test-Path $registry) { Remove-Item $registry -Recurse }
    # Only what the installer put there, in case the folder holds something else.
    $left = @()
    foreach ($item in @(Get-ChildItem $root -Filter 'app-*' -Directory) + @(Get-ChildItem $root -File | Where-Object { @('structchart.cmd', 'settings.json', 'install.ps1') -contains $_.Name })) {
      try { Remove-Item $item.FullName -Recurse -Force } catch { $left += $item.FullName }
    }
    if (-not (Get-ChildItem $root -Force)) { Remove-Item $root }
    Write-Host 'structchart has been removed.'
    Write-Host "Your charts are still in $charts."
    Write-Host "Their earlier versions, and charts you deleted, are in $data. Delete that folder if you do not need them."
    if ($left) { Write-Warning "Some files are in use, probably by an AI agent. Close it, then delete $root" }
    return
  }

  # 1. Find the package, or fetch it.
  $temp = Join-Path ([IO.Path]::GetTempPath()) ('structchart-' + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory $temp | Out-Null
  try {
    $package = $From
    if (-not $package -and $PSScriptRoot -and (Test-Path (Join-Path $PSScriptRoot 'app\package.json'))) { $package = $PSScriptRoot }
    if (-not $package) {
      if (-not $ReleaseUrl) { throw 'No package was found. Unzip structchart-windows.zip and run the install.ps1 inside it, or give its place with -From.' }
      Write-Host 'Downloading structchart...'
      $package = Join-Path $temp 'structchart-windows.zip'
      Get-File "$ReleaseUrl/structchart-windows.zip" $package
      $sums = Join-Path $temp 'SHA256SUMS'
      Get-File "$ReleaseUrl/SHA256SUMS" $sums
      $expected = (Get-Content $sums | Where-Object { $_ -like '*  structchart-windows.zip' }).Split(' ')[0]
      if ((Get-FileHash $package -Algorithm SHA256).Hash -ne $expected) { throw 'The download is damaged or has been changed. Nothing was installed.' }
    }
    $package = (Resolve-Path $package).ProviderPath
    if (Test-Path $package -PathType Leaf) {
      $unzipped = Join-Path $temp 'package'
      Expand-Zip $package $unzipped
      $package = $unzipped
    }
    $app = Join-Path $package 'app'
    if (-not (Test-Path (Join-Path $app 'package.json'))) { throw "$package is not a structchart package." }
    $version = (Get-Content (Join-Path $app 'package.json') -Raw | ConvertFrom-Json).version

    # 2. Put the new version beside the old one, and check that it runs before switching.
    New-Item -ItemType Directory $root -Force | Out-Null
    $new = Join-Path $root ("app-$version-" + (Get-Date -Format 'yyyyMMddHHmmss'))
    Copy-Item $app $new -Recurse
    if (-not (Test-Path (Join-Path $new 'node.exe'))) {
      try { Add-Node $package (Join-Path $new 'node.exe') $temp } catch { Remove-Item $new -Recurse -Force; throw }
    }
    Get-ChildItem $new -Recurse -File | Unblock-File
    $says = $null
    try { $says = & (Join-Path $new 'node.exe') (Join-Path $new 'src\cli.mjs') help } catch { $says = $null }
    if (-not ($says -match '^structchart ')) {
      Remove-Item $new -Recurse -Force
      throw 'Windows would not run the program, most likely because of a policy on this computer. Ask your IT team to allow node.exe (signed by the OpenJS Foundation) in this folder: ' + $root
    }

    # 3. Switch.
    Stop-App
    Remove-Link
    New-Item -ItemType Junction -Path $current -Value $new | Out-Null
    $json = @{ dataDir = $data; chartsDir = $charts } | ConvertTo-Json
    [IO.File]::WriteAllText($settingsFile, $json)
    [IO.File]::WriteAllText((Join-Path $root 'structchart.cmd'), "@`"%~dp0current\node.exe`" `"%~dp0current\desktop\desktop.mjs`" %*`r`n")
    $self = Join-Path $package 'install.ps1'
    if (Test-Path $self) { Copy-Item $self (Join-Path $root 'install.ps1') -Force; Unblock-File (Join-Path $root 'install.ps1') }
    foreach ($old in Get-ChildItem $root -Filter 'app-*' -Directory | Where-Object { $_.FullName -ne $new }) {
      try { Remove-Item $old.FullName -Recurse -Force } catch { }   # still used by an agent; the next upgrade clears it
    }

    # 4. Start menu, and the list of installed apps.
    $icon = Join-Path $current 'desktop\structchart.ico'
    $link = (New-Object -ComObject WScript.Shell).CreateShortcut($shortcut)
    $link.TargetPath = $node
    $link.Arguments = '"' + $program + '"'
    $link.WorkingDirectory = $root
    $link.IconLocation = $icon
    $link.WindowStyle = 7   # minimised: it is gone again in a moment
    $link.Description = 'Corporate structure charts'
    $link.Save()
    New-Item $registry -Force | Out-Null
    $size = [int]((Get-ChildItem $new -Recurse -File | Measure-Object Length -Sum).Sum / 1KB)
    $remove = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "' + (Join-Path $root 'install.ps1') + '" -Uninstall'
    foreach ($entry in @{ DisplayName = 'structchart'; DisplayVersion = $version; Publisher = 'structchart'; InstallLocation = $root; DisplayIcon = $icon; UninstallString = $remove }.GetEnumerator()) {
      New-ItemProperty $registry -Name $entry.Key -Value $entry.Value -PropertyType String -Force | Out-Null
    }
    foreach ($entry in @{ EstimatedSize = $size; NoModify = 1; NoRepair = 1 }.GetEnumerator()) {
      New-ItemProperty $registry -Name $entry.Key -Value $entry.Value -PropertyType DWord -Force | Out-Null
    }

    Write-Host "structchart $version is installed. Open it from the Start menu."
    Write-Host "Charts are kept in $charts."
    if ($Connect) { & $node $program connect }
    else { Write-Host "To let Claude Code or Codex use it: & '$(Join-Path $root 'structchart.cmd')' connect" }
    if (-not $NoOpen) { & $node $program }
  } finally {
    Remove-Item $temp -Recurse -Force -ErrorAction SilentlyContinue
  }
}

Install-Structchart
