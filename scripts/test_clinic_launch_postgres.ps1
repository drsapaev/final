#requires -Version 7.0
# One isolated synthetic clinic. No host volumes, external DB profiles or fixed ports.
[CmdletBinding()]
param([switch] $QueueLoad, [switch] $Restore)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if ($QueueLoad -and $Restore) { throw 'Choose one clinic rehearsal per run.' }
# -Restore uses the official lifecycle CLI with PostgreSQL 16+ client tools.
if ($Restore) {
    foreach ($tool in @('pg_dump', 'pg_restore')) {
        $null = Get-Command $tool -CommandType Application -ErrorAction Stop
    }
}
$project = 'clinic-launch-' + [guid]::NewGuid().ToString('N')
$endpoint = if ($env:DOCKER_HOST) {
    $env:DOCKER_HOST
} else {
    docker context inspect --format '{{.Endpoints.docker.Host}}'
}
if ($endpoint -notmatch '^(unix:///|npipe:////\./pipe/)') {
    throw 'Run the rehearsal with a local Docker engine.'
}

$compose = @'
services:
  postgres:
    image: postgres:16-alpine
    environment:
      POSTGRES_USER: synthetic
      POSTGRES_PASSWORD: ${CLINIC_LAUNCH_PASSWORD:?}
      POSTGRES_DB: clinic_test_build
    tmpfs: [/var/lib/postgresql/data]
    ports: ['127.0.0.1::5432']
    healthcheck:
      test: ['CMD', 'pg_isready', '-h', '127.0.0.1', '-U', 'synthetic', '-d', 'clinic_test_build']
      interval: 1s
      timeout: 3s
      retries: 60
  redis:
    image: redis:7-alpine
    tmpfs: [/data]
    ports: ['127.0.0.1::6379']
    healthcheck:
      test: ['CMD', 'redis-cli', 'ping']
      interval: 1s
      timeout: 3s
      retries: 60
'@

function Invoke-ClinicLaunchCompose {
    $compose | docker compose --project-name $project --file - @args
    if ($LASTEXITCODE -ne 0) { throw "Compose failed in $project" }
}
function Get-ClinicLaunchPort([string]$Service, [int]$Port) {
    $binding = Invoke-ClinicLaunchCompose port $Service $Port
    if ($binding -notmatch '^127\.0\.0\.1:(\d+)$') {
        throw "Expected one loopback port for $Service."
    }
    return [int]$Matches[1]
}

$previous = @{}
foreach ($name in @('ENV', 'CLINIC_LAUNCH_PASSWORD', 'CLINIC_LAUNCH_TEST_URL',
    'DATABASE_URL', 'REDIS_URL', 'ARQ_REDIS_URL', 'SECRET_KEY', 'PYTHONPATH')) {
    $previous[$name] = [Environment]::GetEnvironmentVariable($name)
}
try {
    $env:ENV = 'dev'
    $env:SECRET_KEY = [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
    $env:CLINIC_LAUNCH_PASSWORD = [guid]::NewGuid().ToString('N')
    Invoke-ClinicLaunchCompose up --detach --wait --wait-timeout 90
    $pgPort = Get-ClinicLaunchPort postgres 5432
    $redisPort = Get-ClinicLaunchPort redis 6379
    $env:REDIS_URL = "redis://127.0.0.1:$redisPort/0"
    $env:ARQ_REDIS_URL = $env:REDIS_URL
    $env:CLINIC_LAUNCH_TEST_URL = "postgresql+psycopg://synthetic:$($env:CLINIC_LAUNCH_PASSWORD)@127.0.0.1:$pgPort/clinic_test_build"
    # Only the fixture receives the administrative DSN. The test binds the HTTP
    # dependencies and SessionLocal to the new restricted login after migration.
    $env:DATABASE_URL = "postgresql+psycopg://unbound@127.0.0.1:$pgPort/clinic_test_build"
    $scenario = if ($Restore) {
        "tests/integration/test_clinic_restore_pg.py"
    } elseif ($QueueLoad) {
        "tests/integration/test_clinic_queue_load_pg.py"
    } else {
        "tests/integration/test_clinic_launch_postgres.py"
    }
    & (Join-Path $PSScriptRoot "run_backend_pytest.ps1") -q $scenario -s --tb=short --color=no
    if ($LASTEXITCODE -ne 0) { throw 'Clinic rehearsal failed.' }
} finally {
    try {
        Invoke-ClinicLaunchCompose down --volumes --remove-orphans
    } finally {
        foreach ($name in $previous.Keys) {
            [Environment]::SetEnvironmentVariable($name, $previous[$name])
        }
    }
}
