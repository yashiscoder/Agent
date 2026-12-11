@echo off
rem Usage: claude-here [folder]   (default: the current folder)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0claude-here.ps1" %*
