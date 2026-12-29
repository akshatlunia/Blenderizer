@echo off
rem Double-click this in a copy of the source code to build and open the setup wizard.
title Blenderizer setup
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install.ps1" %*
if errorlevel 1 (
  pause
  exit /b 1
)
