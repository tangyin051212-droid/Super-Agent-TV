@echo off
setlocal EnableExtensions
title Super-Agent-TV Server (Desktop Mode - Port 3001)
cd /d "%~dp0"

set "SUPER_AGENT_TV_PORT=3001"
set "BUN_BIN="
where bun >nul 2>nul && set "BUN_BIN=bun"
if not defined BUN_BIN if exist "%USERPROFILE%\.bun\bin\bun.exe" set "BUN_BIN=%USERPROFILE%\.bun\bin\bun.exe"
if not defined BUN_BIN (
  echo [ERROR] bun executable not found. Please install Bun first.
  pause
  exit /b 1
)

echo ========================================================
echo  Super-Agent-TV Desktop Launcher (http://localhost:%SUPER_AGENT_TV_PORT%)
echo ========================================================
echo.

powershell -NoProfile -ExecutionPolicy Bypass -Command "$c = Get-NetTCPConnection -LocalPort %SUPER_AGENT_TV_PORT% -State Listen -ErrorAction SilentlyContinue; if ($c) { foreach ($item in $c) { if ($item.OwningProcess -gt 0) { Write-Host ('[INFO] Stopping existing process on port %SUPER_AGENT_TV_PORT% (PID ' + $item.OwningProcess + ')...'); Stop-Process -Id $item.OwningProcess -Force -ErrorAction SilentlyContinue } }; Start-Sleep -Milliseconds 600 }; exit 0"

powershell -NoProfile -ExecutionPolicy Bypass -Command "Add-Type -Namespace TF -Name D -MemberDefinition '[DllImport(\"user32.dll\")] public static extern IntPtr GetProcessWindowStation(); [DllImport(\"user32.dll\")] public static extern IntPtr GetThreadDesktop(uint id); [DllImport(\"kernel32.dll\")] public static extern uint GetCurrentThreadId(); [DllImport(\"user32.dll\", CharSet = CharSet.Unicode)] public static extern bool GetUserObjectInformation(IntPtr h, int i, System.Text.StringBuilder sb, int len, out int need);'; $n = 0; $ws = New-Object System.Text.StringBuilder 128; [void][TF.D]::GetUserObjectInformation([TF.D]::GetProcessWindowStation(), 2, $ws, 256, [ref]$n); $dk = New-Object System.Text.StringBuilder 128; [void][TF.D]::GetUserObjectInformation([TF.D]::GetThreadDesktop([TF.D]::GetCurrentThreadId()), 2, $dk, 256, [ref]$n); Write-Host ('[INFO] Current Desktop: ' + $ws.ToString() + '\' + $dk.ToString())"

echo [INFO] Starting Super-Agent-TV server on http://localhost:%SUPER_AGENT_TV_PORT% ...
echo [INFO] Keep this window open while using Super-Agent-TV. Chrome login windows will open on your desktop.
echo.

start "" /b powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 2; Start-Process 'http://localhost:%SUPER_AGENT_TV_PORT%'"

set "SUPER_AGENT_TV_SERVER_PORT=%SUPER_AGENT_TV_PORT%"
if exist "build\server\index.js" (
  "%BUN_BIN%" build\server\index.js
) else (
  "%BUN_BIN%" run start:server
)

echo.
echo [INFO] Super-Agent-TV server exited with code %ERRORLEVEL%.
pause
endlocal
