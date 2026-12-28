# Installs the built package on this Windows machine, uses it, upgrades it while an agent has
# it open, and removes it. Run by CI in Windows PowerShell 5.1, which every Windows has.
param([string]$Dist = (Join-Path $PSScriptRoot '..\dist'))
$ErrorActionPreference = 'Stop'
$script:count = 0
function Check($what, $ok) { if (-not $ok) { throw "FAILED: $what" }; $script:count++; Write-Host "ok  $what" }

$work = Join-Path $env:TEMP ('try structchart ' + [Guid]::NewGuid().ToString('N').Substring(0, 6))   # a space, as in many user names
New-Item -ItemType Directory $work | Out-Null
$root = Join-Path $work 'Programs\structchart'
$data = Join-Path $work 'data'
$charts = Join-Path $work 'my charts'
$today = Get-Date -Format 'yyyy-MM-dd'
$installer = Join-Path $Dist 'install.ps1'
$zip = Join-Path $Dist 'structchart-windows.zip'
$offline = Join-Path $Dist 'structchart-windows-offline.zip'
$cmd = Join-Path $root 'structchart.cmd'
function Install([string[]]$more) { & powershell -NoProfile -ExecutionPolicy Bypass -File $installer @more; if ($LASTEXITCODE) { throw "the installer failed with $LASTEXITCODE" } }

# First without Node on the computer: the small package fetches it, the other one has it inside.
$path = $env:PATH
$env:PATH = "$env:SystemRoot\System32;$env:SystemRoot;$env:SystemRoot\System32\WindowsPowerShell\v1.0"
foreach ($p in @($offline, $zip)) {
  $watch = [Diagnostics.Stopwatch]::StartNew()
  Install @('-From', $p, '-InstallDir', $root, '-DataDir', $data, '-NoOpen')
  $says = & $cmd help
  Check "installs without Node on the computer, from $(Split-Path $p -Leaf) of $([math]::Round((Get-Item $p).Length / 1MB, 1)) MB, in $([math]::Round($watch.Elapsed.TotalSeconds)) s" ($says -match '^structchart ')
  Check 'charts go to Documents unless told otherwise' ((& $cmd status | ConvertFrom-Json).charts -eq (Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Org Charts'))
  & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'install.ps1') -Uninstall
}
$env:PATH = $path
Install @('-From', $zip, '-InstallDir', $root, '-DataDir', $data, '-ChartsDir', $charts, '-NoOpen')
Check 'the program is in place' ((Test-Path $cmd) -and (Test-Path (Join-Path $root 'current\node.exe')))
$lnk = Join-Path ([Environment]::GetFolderPath('Programs')) 'structchart.lnk'
Check 'the Start menu has it' (Test-Path $lnk)
$s = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
Check 'the shortcut goes through current' ($s.TargetPath -like '*\current\node.exe')
$reg = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\structchart'
Check 'it is in the list of installed apps' ((Get-ItemProperty $reg).DisplayName -eq 'structchart')

$watch = [Diagnostics.Stopwatch]::StartNew()
$url = & $cmd start
Write-Host "started in $($watch.ElapsedMilliseconds) ms at $url"
$key = (Get-Content (Join-Path $data 'access-key') -Raw).Trim()
$refused = $false
try { Invoke-WebRequest "${url}api/bootstrap" -UseBasicParsing | Out-Null } catch { $refused = $_.Exception.Response.StatusCode.value__ -eq 401 }
Check 'nobody gets in without the key' $refused
$session = $null
$page = Invoke-WebRequest "${url}?key=$key" -UseBasicParsing -SessionVariable session
Check 'the key opens it' ($page.StatusCode -eq 200 -and $page.Content -match 'structchart')
$body = @{ title = 'Kept chart'; text = "diagram: { title: Kept chart }`nentities:`n  - { id: a, name: Alder Limited }`n  - { id: b, name: Birch Limited }`nholdings:`n  - { parent: a, child: b, pct: 75 }" } | ConvertTo-Json
$made = Invoke-RestMethod "${url}api/create" -Method Post -Body $body -ContentType 'application/json' -WebSession $session
Check 'a chart can be made' ($made.ok)
$rev = $made.rev
$edit = @{ path = $made.path; rev = $rev; patch = @{ holdings = @(@{ parent = 'a'; child = 'b'; pct = 80 }) } } | ConvertTo-Json -Depth 6
$edited = Invoke-RestMethod "${url}api/edit" -Method Post -Body $edit -ContentType 'application/json' -WebSession $session
Check 'and edited' ($edited.ok -and $edited.rev -ne $rev)

# An agent holds the program open. Windows will not delete a running file, so upgrading must cope.
$info = New-Object Diagnostics.ProcessStartInfo (Join-Path $root 'current\node.exe'), ('"' + (Join-Path $root 'current\desktop\desktop.mjs') + '" mcp')
$info.UseShellExecute = $false; $info.RedirectStandardInput = $true; $info.RedirectStandardOutput = $true; $info.WorkingDirectory = $work
$agent = [Diagnostics.Process]::Start($info)
function Ask($line) { $agent.StandardInput.WriteLine($line); $agent.StandardOutput.ReadLine() | ConvertFrom-Json }
$r = Ask '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_app_charts","arguments":{}}}'
Check 'an agent sees the chart' ($r.result.structuredContent.charts[0].title -eq 'Kept chart')
$r = Ask ('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"render","arguments":{"path":"app:' + $today + '/Kept chart.yaml"}}}')
Check 'and gets a picture of it' ($r.result.content[1].type -eq 'image' -and $r.result.content[1].data.Length -gt 5000)
$r = Ask ('{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"export","arguments":{"path":"app:' + $today + '/Kept chart.yaml"}}}')
Check 'and a deck that agrees with the data, beside the chart' ($r.result.structuredContent.verified.ok -and (Test-Path (Join-Path $charts "$today\Kept chart.pptx")))

$old = (Get-ChildItem $root -Filter 'app-*' -Directory).FullName
Start-Sleep -Seconds 1
Install @('-From', $zip, '-InstallDir', $root, '-NoOpen')
Check 'upgrading while an agent runs works' ((Get-Item (Join-Path $root 'current')).Target -ne $old)
$status = & $cmd status | ConvertFrom-Json
# Windows PowerShell spells out short names such as RUNNER~1, so compare like with like.
$wanted = [IO.Path]::GetFullPath($charts)
Write-Host "charts: $($status.charts)  wanted: $wanted"
Check 'charts stay where they were put' ($status.charts -eq $wanted)
Check 'the old server was stopped' (-not $status.running)
$url = & $cmd start
$list = Invoke-RestMethod "${url}api/bootstrap" -WebSession $session
Check 'the chart survived the upgrade, and so did the sign-in' ($list.charts[0].title -eq 'Kept chart')
$agent.StandardInput.Close(); $agent.WaitForExit(5000) | Out-Null

& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'install.ps1') -Uninstall
Check 'uninstalling removes the program' (-not (Test-Path $root))
Check 'and the shortcut and the entry' (-not (Test-Path $lnk) -and -not (Test-Path $reg))
Check 'but not the charts' (Test-Path (Join-Path $charts "$today\Kept chart.yaml"))
Write-Host "$script:count checks passed"
