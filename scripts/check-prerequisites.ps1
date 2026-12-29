[CmdletBinding()]
param([Parameter(ValueFromRemainingArguments)][string[]]$CliArgs)
$ErrorActionPreference = 'Stop'
$python = if (Get-Command python3 -ErrorAction SilentlyContinue) { 'python3' } elseif (Get-Command python -ErrorAction SilentlyContinue) { 'python' } else { throw 'Python 3 is required.' }
$arguments = @((Join-Path $PSScriptRoot 'operator_cli.py'), 'check-prerequisites') + @($CliArgs)
& $python @arguments
exit $LASTEXITCODE
