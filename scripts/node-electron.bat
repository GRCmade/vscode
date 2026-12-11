@echo off
setlocal

set ELECTRON_RUN_AS_NODE=1

pushd %~dp0\..

set "NAMESHORT="
set "PRODUCT_FILE=product.json"
if exist ".build\studio\product.json" set "PRODUCT_FILE=.build\studio\product.json"
for /f "tokens=2 delims=:," %%a in ('findstr /R /C:"\"nameShort\":.*" "%PRODUCT_FILE%"') do if not defined NAMESHORT set "NAMESHORT=%%~a"
set NAMESHORT=%NAMESHORT: "=%
set NAMESHORT=%NAMESHORT:"=%.exe
set CODE=".build\electron\%NAMESHORT%"

%CODE% %*

popd

endlocal
exit /b %errorlevel%
