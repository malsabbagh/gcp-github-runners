[CmdletBinding()]
param([switch]$Deploy, [Parameter(ValueFromRemainingArguments)][string[]]$CliArgs)
$ErrorActionPreference = 'Stop'
$python = if (Get-Command python3 -ErrorAction SilentlyContinue) { 'python3' } elseif (Get-Command python -ErrorAction SilentlyContinue) { 'python' } else { throw 'Python 3 is required.' }
$arguments = @((Join-Path $PSScriptRoot 'operator_cli.py'), 'setup-webhook')
if ($Deploy) { $arguments += '--deploy' }
$arguments += @($CliArgs)
& $python @arguments
if ($LASTEXITCODE -ne 0) { throw 'GitHub webhook registration failed.' }
