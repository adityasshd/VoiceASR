@echo off
setlocal
cd /d "%~dp0" || exit /b 1

echo [1/3] Checking uv and Python 3.12...
set "PATH=%USERPROFILE%\.local\bin;%LOCALAPPDATA%\Microsoft\WinGet\Links;%PATH%"
where uv >nul 2>&1
if errorlevel 1 (
    echo Installing uv with WinGet...
    winget install --id astral-sh.uv --exact --source winget --scope user
    if errorlevel 1 goto failed
)
uv sync --locked --inexact --python 3.12
if errorlevel 1 goto failed

echo [2/3] Preparing local settings...
if not exist ".env" (
    copy ".env.example" ".env" >nul
    if errorlevel 1 goto failed
)

echo [3/3] Preparing speech and speaker models...
".venv\Scripts\python.exe" scripts\prepare_models.py --whisper base.en --moonshine
if errorlevel 1 goto failed

echo.
echo Setup complete. Run run.bat to start VoiceProcessor.
echo Install TargetJS.v1.1.6.js in Tampermonkey and reload the labeling page.
echo For voice enrollment, open http://127.0.0.1:8001/test after starting the service.
pause
exit /b 0

:failed
echo.
echo Setup failed. Check the error above and run setup.bat again.
pause
exit /b 1
