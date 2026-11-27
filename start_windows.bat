@echo off
REM ---------------------------------------------------------------
REM  GIS to DXF Converter - web workspace (Windows launcher)
REM  First run creates .venv and installs requirements, then starts
REM  the server and opens http://127.0.0.1:5000 in your browser.
REM ---------------------------------------------------------------
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
    echo Creating virtual environment...
    py -3.11 -m venv .venv 2>nul || python -m venv .venv
)

call ".venv\Scripts\activate.bat"

if not exist ".venv\.requirements_installed" (
    echo Installing requirements...
    python -m pip install --upgrade pip
    python -m pip install -r requirements.txt || goto :error
    echo ok> ".venv\.requirements_installed"
)

python run.py %*
goto :eof

:error
echo.
echo Installing requirements failed - see the messages above.
pause
