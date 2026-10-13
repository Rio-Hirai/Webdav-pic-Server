#Requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [ValidateSet('astra', 'luna', 'status')]
    [string]$Mode,
    [string]$ProjectRoot = (Split-Path -Parent $PSScriptRoot)
)
$ErrorActionPreference = 'Stop'
if (-not $Mode) {
    Write-Host 'CodexRules 運用モードの切り替え'
    Write-Host "対象: $ProjectRoot"
    Write-Host '1: Astra主導（主担当 Astra high）'
    Write-Host '2: Luna主導（主担当 Luna max）'
    Write-Host '3: 現在の設定を表示'
    Write-Host '0: 終了'
    do {
        $choice = Read-Host '番号を選択してください'
        if ($choice -eq '0') { exit 0 }
    } until ($choice -in @('1', '2', '3'))
    $Mode = @{ '1' = 'astra'; '2' = 'luna'; '3' = 'status' }[$choice]
}
$engine = Join-Path (Split-Path -Parent $PSScriptRoot) '.codex/scripts/switch_mode.py'
$pythonCommand = Get-Command python -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
$pythonArguments = @()
if (-not $pythonCommand) {
    $pythonCommand = Get-Command py -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $pythonArguments = @('-3')
}
if (-not $pythonCommand) { throw 'Python 3.11以上が必要です。Pythonをインストールして再実行してください。' }
& $pythonCommand.Source @pythonArguments -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)'
if ($LASTEXITCODE -ne 0) { throw 'Python 3.11以上が必要です。pythonコマンドのバージョンを確認してください。' }
& $pythonCommand.Source @pythonArguments -X utf8 -B $engine $Mode --project $ProjectRoot
exit $LASTEXITCODE
