@echo off
rem Double-click menu for switching Claude accounts on this PC.
setlocal
chcp 65001 >nul
set "TOOL=%~dp0herdrabbit-accounts.cmd"

:menu
cls
call "%TOOL%" list
echo.
echo   [number] switch to that account
echo   [a] add another account   [s] save the signed-in one   [u] usage   [q] quit
set "pick="
set /p "pick=> "
if not defined pick goto menu
if /i "%pick%"=="q" exit /b 0
if /i "%pick%"=="a" (call "%TOOL%" add & goto done)
if /i "%pick%"=="s" (call "%TOOL%" save & goto done)
if /i "%pick%"=="u" (call "%TOOL%" usage & goto done)

call "%TOOL%" switch "%pick%"
if not errorlevel 3 goto done
if errorlevel 4 goto done
set "force="
set /p "force=Switch anyway and restart those Claude windows right after? (y/N) "
if /i "%force%"=="y" call "%TOOL%" switch "%pick%" --force

:done
echo.
pause
goto menu
