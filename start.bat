@echo off
chcp 65001 >nul
title Bass TAB Viewer
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 20 or newer is required: https://nodejs.org
  pause
  exit /b 1
)
node server/index.mjs --open
if errorlevel 1 pause
