@echo off
chcp 65001 >nul
cd /d "%~dp0"
title orcha 网页版（关闭此窗口即退出）
node bin\orcha.js ui
pause
