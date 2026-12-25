@echo off
rem Akari の CLI。アプリに入っている Node で動かす（docs/spec/09-security.md「P9 で決めたこと」）
setlocal
set ELECTRON_RUN_AS_NODE=1
"%~dp0..\..\Akari.exe" "%~dp0..\app\node_modules\@akari\cli\dist\index.js" %*
endlocal & exit /b %ERRORLEVEL%
