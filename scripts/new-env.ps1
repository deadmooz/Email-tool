# Creates .env from .env.example with random local secrets. Never overwrites an existing .env.
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$target = Join-Path $root ".env"
if (Test-Path $target) { Write-Host ".env already exists; nothing changed."; exit 0 }
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$lines = foreach ($line in Get-Content (Join-Path $root ".env.example")) {
    if ($line -match '^((TOKEN_|DB_PASSWORD_|AMQP_PASSWORD_)[A-Z_]+|REVIEWER_TOKEN|POSTGRES_PASSWORD|RABBITMQ_ADMIN_PASSWORD)=$') {
        $bytes = New-Object byte[] 24
        $rng.GetBytes($bytes)
        $line + (($bytes | ForEach-Object { $_.ToString("x2") }) -join "")
    } else {
        $line
    }
}
[System.IO.File]::WriteAllLines($target, [string[]]$lines)
Write-Host ".env created. It is git-ignored; keep it private."
