@echo off
chcp 65001 >nul
node "%~dp0scripts\start-local-host.mjs"
pause
