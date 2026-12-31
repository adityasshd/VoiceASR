@echo off
setlocal
cd /d "%~dp0" || exit /b 1

if not exist ".venv\Scripts\voiceprocessor.exe" goto missing
if not exist ".env" goto missing

echo Starting VoiceProcessor. Keep this window open. Press Ctrl+C to stop.
".venv\Scripts\voiceprocessor.exe"
if not errorlevel 1 exit /b 0
echo VoiceProcessor stopped. If startup failed, check the message above.
pause
exit /b 1

:missing
echo Run setup.bat first to prepare VoiceProcessor.
pause
exit /b 1
