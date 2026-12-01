@echo off
"%~dp0..\runtime\node.exe" "%~dp0..\agent.mjs" demo
if errorlevel 1 pause
