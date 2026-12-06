@echo off
setlocal EnableExtensions
title Toonflow Server (Desktop Mode - Port 3001)
cd /d "%~dp0"

set "TOONFLOW_PORT=3001"
set "BUN_BIN="
where bun >nul 2>nul && set "BUN_BIN=bun"
if not defined BUN_BIN if exist "%USERPROFILE%\.bun\bin\bun.exe" set "BUN_BIN=%USERPROFILE%\.bun\bin\bun.exe"
if not defined BUN_BIN (
  echo [ERROR] bun executable not found. Please install Bun first.
  pause
  exit /b 1
)

echo ========================================================
echo  Toonflow Desktop Launcher (http://localhost:%TOONFLOW_PORT%)
echo ========================================================
echo.

powershell -NoProfile -ExecutionPolicy Bypass -Command "$c = Get-NetTCPConnection -LocalPort %TOONFLOW_PORT% -State Listen -ErrorAction SilentlyContinue; if ($c) { foreach ($item in $c) { if ($item.OwningProcess -gt 0) { Write-Host ('[INFO] Stopping existing process on port %TOONFLOW_PORT% (PID ' + $item.OwningProcess + ')...'); Stop-Process -Id $item.OwningProcess -Force -ErrorAction SilentlyContinue } }; Start-Sleep -Milliseconds 600 }; exit 0"

powershell -NoProfile -ExecutionPolicy Bypass -Command "Add-Type -Namespace TF -Name D -MemberDefinition '[DllImport(\"user32.dll\")] public static extern IntPtr GetProcessWindowStation(); [DllImport(\"user32.dll\")] public static extern IntPtr GetThreadDesktop(uint id); [DllImport(\"kernel32.dll\")] public static extern uint GetCurrentThreadId(); [DllImport(\"user32.dll\", CharSet = CharSet.Unicode)] public static extern bool GetUserObjectInformation(IntPtr h, int i, System.Text.StringBuilder sb, int len, out int need);'; $n = 0; $ws = New-Object System.Text.StringBuilder 128; [void][TF.D]::GetUserObjectInformation([TF.D]::GetProcessWindowStation(), 2, $ws, 256, [ref]$n); $dk = New-Object System.Text.StringBuilder 128; [void][TF.D]::GetUserObjectInformation([TF.D]::GetThreadDesktop([TF.D]::GetCurrentThreadId()), 2, $dk, 256, [ref]$n); Write-Host ('[INFO] Current Desktop: ' + $ws.ToString() + '\' + $dk.ToString())"

echo [INFO] Starting Toonflow server on http://localhost:%TOONFLOW_PORT% ...
echo [INFO] Keep this window open while using Toonflow. Chrome login windows will open on your desktop.
echo.

start "" /b powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 2; Start-Process 'http://localhost:%TOONFLOW_PORT%'"

set "TOONFLOW_SERVER_PORT=%TOONFLOW_PORT%"
if exist "build\server\index.js" (
  "%BUN_BIN%" build\server\index.js
) else (
  "%BUN_BIN%" run start:server
)

echo.
echo [INFO] Toonflow server exited with code %ERRORLEVEL%.
pause
endlocal
