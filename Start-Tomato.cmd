@echo off
setlocal
cd /d "%~dp0"
where docker >nul 2>&1 || (echo Install Docker Desktop and retry. & goto fail)
docker info >nul 2>&1 || docker desktop start --timeout 120
if errorlevel 1 goto fail
if not exist .env (
  docker run --rm -v "%cd%:/project" -w /project node:24-bookworm-slim node scripts/setup.mjs --eval
  if errorlevel 1 goto fail
)
set "ENABLE_EVAL_ENDPOINTS=true"
set "PORT=3000"
docker compose -f compose.yaml -f compose.local.yaml up -d --build --scale worker=2 --wait --wait-timeout 180
if errorlevel 1 goto fail
start "" "http://127.0.0.1:3100"
exit /b 0
:fail
echo Check Docker Desktop is running with Linux containers and ports 3000 and 3100 are free.
pause
exit /b 1

