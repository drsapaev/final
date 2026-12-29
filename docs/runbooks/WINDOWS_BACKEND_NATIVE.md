# Windows backend native libraries

The Windows entry point is `backend/.venv/Scripts/python.exe -m app.windows_server`, run from `backend`. Its loopback listener, watchdog and existing deployment checks stay in place. The optional profile is local to one venv. A Windows venv without a profile retains its previous behaviour. A malformed profile stops startup before Uvicorn opens a listener. Require a successful `--check` in a fresh process before accepting a provisioned venv, including after restores.

## Prerequisites

- Use a clean isolated checkout without real environment files, credentials, production dependencies or shared test data. Use a new CPython 3.11 x64 venv at its final path. The profile embeds the absolute font cache path. Do not move or copy the prepared venv.
- Verify the approved Python wheel lock against this checkout and the hashes of the offline inputs. Keep the installed packages from the application lock, including `python-magic`. Use the PostgreSQL 17 client in `C:\Program Files\PostgreSQL\17\bin` and standard Windows fonts. Only trusted administrators should be able to replace binaries or application code. The runtime needs write access to its own font cache.
- Supply two local archives. The SHA-256 pins in `app/windows_native.py` cover the full archives. The [WeasyPrint 70.0 Windows release](https://github.com/Kozea/WeasyPrint/releases/tag/v70.0) supplies `weasyprint-windows-onedir.zip`. The [standalone magic distribution](https://pypi.org/project/python-magic-standalone/0.4.29/) supplies `python_magic_standalone-0.4.29-py2.py3-none-win_amd64.whl`. The latter is a source of native files only. Never install the wheel on top of python-magic. Retain upstream license notices with the archives.

## Prepare and check offline

In a new isolated checkout set `$wheelBundle` and `$nativeBundle` to the two extracted, verified local directories. Set `$env:REPO_PYTHON` to the approved base interpreter. Run from the checkout root. Stop on any error.

```powershell
$ErrorActionPreference = 'Stop'
$venv = Join-Path $PWD 'backend\.venv'
if (Test-Path -LiteralPath $venv) { throw 'Use a fresh isolated checkout' }
& ./scripts/run_python.ps1 -PythonArgs @('-I','-B','-m','venv',$venv)
if ($LASTEXITCODE) { throw 'venv' }
$env:REPO_PYTHON = Join-Path $venv 'Scripts\python.exe'
& $env:REPO_PYTHON -I -B -m pip --isolated --disable-pip-version-check install --no-index --only-binary=:all: --require-hashes --find-links "$wheelBundle\wheels" -r "$wheelBundle\requirements-win-cp311.lock"
if ($LASTEXITCODE) { throw 'offline dependencies' }
& $env:REPO_PYTHON -I -B -m pip --isolated --disable-pip-version-check check
if ($LASTEXITCODE) { throw 'dependency check' }
Push-Location -LiteralPath ./backend
try {
    & ../scripts/run_python.ps1 -PythonArgs @('-B','-m','app.windows_native','--prepare',$nativeBundle)
    if ($LASTEXITCODE) { throw 'native preparation' }
    & ../scripts/run_python.ps1 -PythonArgs @('-B','-m','app.windows_native','--check')
    if ($LASTEXITCODE) { throw 'native check' }
} finally {
    Pop-Location
}
```

Preparation publishes a new `clinic-native` directory only after verifying its payload. If a later loader check fails, discard that isolated venv and rebuild it after correcting the inputs. The loader preloads the compatible `libwinpthread-1.dll` before Psycopg loads libpq. It verifies loaded module origins, the libpq major version, Pango and MIME detection. DLL paths, Psycopg implementation and font configuration are process-local. Leave system PATH, PostgreSQL binaries and other applications unchanged.

## Acceptance and rollback

1. Run the native tests and Windows launcher tests on Windows. Separately test an invalid profile in a disposable venv and verify that no socket opens. Preserve the working venv.
2. Use only a disposable synthetic PostgreSQL instance, isolated loopback and restricted outbound access. Verify the actual ASGI startup, `/api/v1/health` with HTTP 200 and `db=ok`, then stop the server. Test PDF text and page sizes, audio validation and in-memory receipt and ticket rendering. Keep all physical printers disconnected.
3. A standalone Alembic process does not execute the server bootstrap. Verify its own libpq resolution, database target, migration plan, backup and restore separately before any release. Use a separate process with `PSYCOPG_IMPL=python` and the approved PostgreSQL 17 bin directory on that process's PATH. From the trusted isolated backend directory, `-B -m alembic -c alembic.ini heads` reads the revision graph. Adding `-I` to that command hides the local `app` package used by revision 0003. The database check `-I -B -m alembic -c alembic.ini current` runs the environment loader and should be used only with a verified disposable database. Leave deployment flags intact. Do not run deployment or restart scripts in this test.
4. On failure stop the isolated process and retain the previous application revision with its matching venv and configuration. A future authorized rollback must restore that pair at its original location and recheck health. This profile makes no database changes. Never downgrade a live database as part of DLL rollback.
