# Builds the setup wizard from this folder and opens it. Started by install.cmd.
# Works in Windows PowerShell 5.1. Needs an internet connection, but not Node.js or admin rights.
param([switch]$NoLaunch) # only build the wizard

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue' # the progress bar makes downloads very slow
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$root = Split-Path $PSScriptRoot
$neededNode = 24
# The computer's own type, even when this PowerShell is emulated.
$machine = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Environment').PROCESSOR_ARCHITECTURE
$arch = if ($machine -eq 'ARM64') { 'arm64' } elseif ($machine -eq 'AMD64') { 'x64' } else { throw "Blenderizer needs 64-bit Windows, not $machine." }

function Test-Node([string]$folder) {
  $exe = Join-Path $folder 'node.exe'
  if (-not (Test-Path -LiteralPath $exe) -or -not (Test-Path -LiteralPath (Join-Path $folder 'npm.cmd'))) { return $false }
  $version = & $exe --version
  return ($version -match '^v(\d+)\.') -and ([int]$Matches[1] -ge $neededNode)
}

# Returns the folder of a new enough Node.js. Downloads one into .tools if there is none.
function Get-NodeFolder {
  $command = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  $tools = Join-Path $root '.tools'
  $candidates = @()
  if ($command) { $candidates += Split-Path $command.Source }
  $candidates += Join-Path $env:ProgramFiles 'nodejs'
  $candidates += Join-Path $tools 'node'
  foreach ($folder in $candidates) { if (Test-Node $folder) { return $folder } }

  Write-Host "Downloading Node.js $neededNode for this folder only..."
  $site = "https://nodejs.org/dist/latest-v$neededNode.x"
  $sums = (Invoke-WebRequest "$site/SHASUMS256.txt" -UseBasicParsing).Content
  if ($sums -is [byte[]]) { $sums = [Text.Encoding]::UTF8.GetString($sums) }
  if ($sums -notmatch "(?m)^([0-9a-f]{64})\s+(node-v[\d.]+-win-$arch)\.zip\s*$") { throw 'Node.js could not be found on nodejs.org.' }
  $hash, $name = $Matches[1], $Matches[2]
  New-Item -ItemType Directory -Force $tools | Out-Null
  $zip = Join-Path $tools "$name.zip"
  Invoke-WebRequest "$site/$name.zip" -OutFile $zip -UseBasicParsing
  if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $hash) {
    Remove-Item -LiteralPath $zip
    throw 'The Node.js download was damaged. Try again.'
  }
  $target = Join-Path $tools 'node'
  foreach ($old in $target, (Join-Path $tools $name)) { if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force } }
  # Much faster than Expand-Archive, which takes minutes for this many files.
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [IO.Compression.ZipFile]::ExtractToDirectory($zip, $tools)
  Rename-Item -LiteralPath (Join-Path $tools $name) 'node'
  Remove-Item -LiteralPath $zip
  return $target
}

function Invoke-Step([string]$what, [scriptblock]$step) {
  Write-Host "`n$what..." -ForegroundColor Cyan
  & $step
  if ($LASTEXITCODE -ne 0) { throw "$what did not work. The reason is above." }
}

try {
  Set-Location -LiteralPath $root
  $env:Path = "$(Get-NodeFolder);$env:Path"
  $output = 'release/this-computer' # apart from the installer for everyone, which has the same name
  if (Test-Path -LiteralPath $output) { Remove-Item -LiteralPath $output -Recurse -Force }
  Invoke-Step 'Getting the parts' { npm.cmd ci --no-audit --no-fund }
  Invoke-Step 'Building the app' { npm.cmd run build }
  Invoke-Step 'Making the setup wizard' { npm.cmd exec --no -- electron-builder --win "--$arch" --publish never "--config.directories.output=$output" }
  $setup = Get-ChildItem -Path $output -Filter 'Blenderizer-Setup-*.exe' | Select-Object -First 1
  if (-not $setup) { throw 'The setup wizard was not made.' }
  Write-Host "`nReady: $($setup.FullName)" -ForegroundColor Green
  if (-not $NoLaunch) { Start-Process -FilePath $setup.FullName }
} catch {
  Write-Host "`n$($_.Exception.Message)" -ForegroundColor Red
  exit 1
}
