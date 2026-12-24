#requires -Version 7.2
<#
.SYNOPSIS
Run one command using the npm Codex CLI's built-in :read-only profile for this clone.
.DESCRIPTION
Arguments are passed directly, without a shell. Only the child npm CLI gets an
independent environment. The packaged Windows app and its service are unchanged.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateNotNullOrEmpty()][string] $Worktree,
    [Parameter(Mandatory)][ValidateNotNullOrEmpty()][string[]] $Command
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath $Worktree).ProviderPath
$common = & git -C $PSScriptRoot rev-parse --path-format=absolute --git-common-dir
if ($LASTEXITCODE) { throw 'Repository unavailable.' }
$gitInfo = @(& git --no-optional-locks -C $root rev-parse --path-format=absolute --git-common-dir --show-toplevel)
if ($LASTEXITCODE -or $gitInfo.Count -ne 2 -or $gitInfo[0].Replace('\','/') -ne $common.Replace('\','/') -or
    [IO.Path]::GetFullPath($gitInfo[1]) -ne [IO.Path]::TrimEndingDirectorySeparator($root)) {
    throw 'Expected a worktree root of this clone.'
}
if (-not $IsWindows) {
    & codex sandbox -P ':read-only' -C $root -- @Command
    exit $LASTEXITCODE
}
$npmCli = Join-Path (& npm.cmd root -g) '@openai/codex/bin/codex.js'
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
if (-not (Test-Path -LiteralPath $npmCli -PathType Leaf)) { throw 'Install npm Codex CLI.' }
$python = $env:REPO_PYTHON
if (-not $python) { $python = (Get-Command python.exe -CommandType Application | Select-Object -First 1).Source }

$start = [Diagnostics.ProcessStartInfo]::new($node)
$start.WorkingDirectory = $root
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$start.RedirectStandardOutput = $true
$start.StandardOutputEncoding = [Text.Encoding]::UTF8
# Registered Core belongs to the signed Desktop executable, never npm.
# Respect an explicit host setting and never retry a failed sandbox without it.
if ($start.Environment['CODEX_WINDOWS_REGISTERED_CORE'] -eq '1') {
    if ($env:CODEX_INTERNAL_ORIGINATOR_OVERRIDE -ne 'Codex Desktop' -or
        [Environment]::GetEnvironmentVariable('CODEX_WINDOWS_REGISTERED_CORE', 'User') -or
        [Environment]::GetEnvironmentVariable('CODEX_WINDOWS_REGISTERED_CORE', 'Machine')) {
        throw 'Unexpected registered runtime configuration.'
    }
    $null = $start.Environment.Remove('CODEX_WINDOWS_REGISTERED_CORE')
}
$start.Environment['REPO_PYTHON'] = $python
$start.Environment['PYTHONDONTWRITEBYTECODE'] = '1'
$start.Environment['GIT_OPTIONAL_LOCKS'] = '0'
$start.Environment['GIT_TERMINAL_PROMPT'] = '0'
$start.Environment['CODEX_DISABLE_UPDATE_NOTIFIER'] = '1'
foreach ($arg in (@($npmCli, 'sandbox', '-P', ':read-only', '-C', $root, '--') + $Command)) {
    $start.ArgumentList.Add($arg)
}
$child = [Diagnostics.Process]::Start($start)
try {
    $reply = $child.StandardOutput.ReadToEnd()
    $child.WaitForExit()
    if ($reply) { Write-Output $reply.TrimEnd() }
    exit $child.ExitCode
} finally {
    $child.Dispose()
}
