#Requires -Version 5.1
<#
  Release helper for this bundle.

  Publishing to npm is irreversible-ish (versions are immutable; you can only deprecate) and the
  registry login session expires in about five minutes, so this script puts every human step in one
  sitting: gate, name/version sanity, login if needed, tarball preview, confirmation, publish,
  read-back. Run it from a terminal you are looking at:

      pwsh tools/publish.ps1            # full run, asks before publishing
      pwsh tools/publish.ps1 -DryRun    # everything except the publish itself
      pwsh tools/publish.ps1 -Yes       # no prompt, for a release you already rehearsed

  The npm credential never passes through this script: `npm login` writes it to the user's own npmrc
  and `npm publish` reads it from there.
#>
[CmdletBinding()]
param(
  [switch]$DryRun,
  [switch]$Yes
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$npm = (Get-Command npm -ErrorAction Stop).Source

function Invoke-Npm {
  param([string[]]$NpmArgs, [switch]$AllowFail)
  $out = & $npm @NpmArgs 2>&1 | Out-String
  $code = $LASTEXITCODE
  if ($code -ne 0 -and -not $AllowFail) {
    throw "npm $($NpmArgs -join ' ') failed ($code):`n$out"
  }
  return [pscustomobject]@{ code = $code; text = $out.Trim() }
}

Push-Location $root
try {
  $manifest = Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json
  $name = $manifest.name
  $version = $manifest.version
  "package   : $name@$version"

  "gate      : release checks (no secrets, declarations intact, docs name real settings)"
  Invoke-Npm @('run', 'check') | Out-Null
  "gate      : OK"

  $testNote = if ($DryRun) { 'skipped in -DryRun' } else { 'running' }
  "tests     : $testNote"
  if (-not $DryRun) { Invoke-Npm @('test') | Out-Null; "tests     : OK" }

  $existing = Invoke-Npm @('view', $name, 'versions', '--json') -AllowFail
  if ($existing.code -eq 0 -and $existing.text -match [regex]::Escape("`"$version`"")) {
    throw "$name@$version is already in the registry. Bump the version, commit, tag, then publish again."
  }
  "registry  : $name@$version is not published yet"

  $who = Invoke-Npm @('whoami') -AllowFail
  if ($who.code -ne 0) {
    @"
login     : not signed in to https://registry.npmjs.org/ .

  Do one of these in your own terminal, then run this script again:
    npm login                      # opens the browser; the npm login session lasts minutes, so finish it there
    or put a publish-capable token into your own npmrc:
      Set-Content "`$env:USERPROFILE\.npmrc" "//registry.npmjs.org/:_authToken=<token>" -NoNewline -Encoding ascii

  Either way the credential belongs to your user profile; this script neither asks for it nor stores it.
"@
    return
  }
  "login     : signed in as $($who.text)"

  "tarball   :"
  $pack = Invoke-Npm @('pack', '--dry-run')
  ($pack.text -split "`r?`n" | Where-Object { $_ -match 'package:|total files|package size|filename|shasum' }) |
    ForEach-Object { "  " + ($_ -replace '^npm notice\s*', '').Trim() }

  if ($DryRun) { "`n-DryRun: stopping before the publish." ; return }

  if (-not $Yes) {
    $answer = Read-Host "Publish $name@$version to the public registry? [y/N]"
    if ($answer -notmatch '^[yY]') { "cancelled; nothing was published."; return }
  }

  "publish   :"
  $live = Invoke-Npm @('publish', '--access', 'public')
  ($live.text -split "`r?`n" | Where-Object { $_ -match 'Publishing|signed|http' }) | ForEach-Object { "  " + $_.Trim() }

  Start-Sleep -Seconds 10
  $seen = Invoke-Npm @('view', $name, 'version') -AllowFail
  if ($seen.code -eq 0) { "read-back : registry says latest = $($seen.text)" }
  else { "read-back : registry has not caught up yet, check https://www.npmjs.com/package/$name in a minute" }

  @"

Next:
  git tag -a v$version -m "release $version" ; git push origin v$version
  Installing this version by name may fail for about a day with
  ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION - installers refuse releases younger than 24h.
  Until then install from git or from the packed .tgz.
"@
}
finally {
  Pop-Location
}
