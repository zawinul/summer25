@echo off
rem Avvia http-server se non risponde gia' e apre Summer25 in un Chrome dedicato.
rem Uso: start-app.bat [host]   (default 127.0.0.1; es. l'IP di rete del PC)
rem
rem Il flag che rende sicura l'origine http vale solo all'avvio del browser: un
rem Chrome gia' aperto sullo stesso profilo lo ignorerebbe, da qui il profilo
rem dedicato, che conserva anche i permessi MIDI/microfono tra un avvio e l'altro.
rem Niente etichette/goto: il file e' salvato con fine riga LF (.gitattributes).

setlocal
cd /d "%~dp0"

set "HOST=%~1"
if "%HOST%"=="" set "HOST=127.0.0.1"
set "PORT=8080"
set "URL=http://%HOST%:%PORT%"
set "CHROME=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
set "CHROME_PROFILE=%LOCALAPPDATA%\summer25-chrome"

rem -c-1: niente cache, i file modificati si vedono al semplice reload
curl -s -o nul --max-time 2 "%URL%/" || start "Summer25 http-server" /min http-server . -a %HOST% -p %PORT% -c-1
curl -s -o nul --retry 15 --retry-delay 1 --retry-connrefused "%URL%/"

start "" "%CHROME%" --user-data-dir="%CHROME_PROFILE%" --unsafely-treat-insecure-origin-as-secure=%URL% --no-first-run --no-default-browser-check "%URL%/"
