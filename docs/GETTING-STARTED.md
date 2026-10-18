# Nexus Code — Uruchomienie projektu od zera (nowa maszyna / nowa sesja)

> Runbook: od czystego Windowsa do działającego dev builda Nexus Code. Wszystkie kroki i pułapki zweryfikowane w praktyce (2026-07). Wymagania wstępne szczegółowo: `SETUP-WINDOWS.md`.

## 0. Układ projektu (jedno repo)

Cały projekt — edytor **i** dokumentacja — żyje w jednym repozytorium:

- **`MF-DEEV/Nexus-Code`**, branch **`main`** (trunk) — samodzielne repo oparte na `microsoft/vscode` (baza: tag `1.126.0`). Kod edytora w standardowym layoucie VS Code (`src/`, `extensions/`, `build/`…), a plany i dokumentacja w `docs/`.

> Historycznie dokumentacja była w osobnym repo `DEV-industry/Nexus-Code` — została scalona tutaj. Do rebase'ów na nowsze wersje VS Code dodaj remote `upstream` = `microsoft/vscode`.

> W październiku 2026 konto `DEV-industry` zostało zawieszone i repo przeniesiono na `MF-DEEV/Nexus-Code` (wszystkie gałęzie i historia commitów przeszły bez zmian; issues, PR-y i historia CI sprzed przenosin przepadły razem z kontem). Numery issues w kodzie i notatkach (`#42`, `#43`…) odnoszą się do starego repo.

## 1. Prerequisity (jednorazowo na maszynę)

| Narzędzie | Wersja | Instalacja |
|---|---|---|
| Git | dowolny świeży | https://git-scm.com |
| **Node.js** | **24.x** (`.nvmrc` = 24.15.0; działa 24.18) | `winget install OpenJS.NodeJS.LTS` |
| npm | **< 12** (11.x OK, przychodzi z Node) | — |
| Python 3 | 3.10+ | https://python.org |
| **Visual Studio 2022** (Community/Build Tools) | 17.x | workload **„Desktop development with C++"** |
| — komponent | **MSVC Spectre-mitigated libs (Latest)** | Individual components |
| — komponent | **C++ ATL (v143)** + **ATL with Spectre Mitigations** | Individual components |
| GitHub CLI *(opcjonalnie, do pushowania)* | — | `winget install GitHub.cli` → `gh auth login` |

Komponenty Spectre/ATL z CLI:

```powershell
& "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\setup.exe" modify `
  --installPath "C:\Program Files\Microsoft Visual Studio\2022\Community" `
  --add Microsoft.VisualStudio.Component.VC.Runtimes.x86.x64.Spectre `
  --add Microsoft.VisualStudio.Component.VC.ATL `
  --add Microsoft.VisualStudio.Component.VC.ATL.Spectre `
  --passive --norestart
```

### ⚠️ Pułapki środowiska (sprawdź ZANIM odpalisz npm install)

```powershell
# 1. Stary wpis msvs_version psuje wykrywanie VS 2022 przez node-gyp (szuka VS 2015!)
npm config get msvs_version          # jeśli zwraca cokolwiek → usuń:
npm config delete msvs_version
npm config delete msvs_version --global

# 2. ELECTRON_RUN_AS_NODE w środowisku (np. odziedziczone po IDE opartym na Electronie)
#    powoduje krypto-błąd startu: "module 'electron' does not provide an export named 'Menu'"
#    code.bat ma na to łatkę (NEXUS PATCH), ale przy ręcznym odpalaniu binarki pamiętaj:
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
```

## 2. Klonowanie

```powershell
# Całość (edytor + docs), trunk = main:
git clone --branch main https://github.com/MF-DEEV/Nexus-Code.git nexus-code
cd nexus-code

# (opcjonalnie, do rebase'ów na nowsze wersje VS Code)
git remote add upstream https://github.com/microsoft/vscode.git
```

> **Linux (bez sudo do modułów natywnych):** doinstaluj `libxkbfile-dev libsecret-1-dev libkrb5-dev libglib2.0-dev`, a dev build odpalaj przez `./scripts/code.sh --no-sandbox` (albo raz `sudo chown root .build/electron/chrome-sandbox && sudo chmod 4755 …`). Repo bywa oznaczone jako LFS w globalnym gitconfigu — jeśli nie masz `git-lfs`, checkout wymaga wyłączenia filtra LFS (repo nie trzyma realnych plików LFS).

> Uwaga: pełny klon repo jest duży (~2–3 GB z historią). Na słabym łączu można użyć
> `--depth 50`, ale do rebase'ów na upstream potrzebna jest pełna historia.

## 3. Build (w katalogu `vscode/`)

```powershell
npm install        # ~10 min; kompiluje natywne moduły (node-gyp + MSVC)
npm run compile    # ~2 min pełna kompilacja TS
```

**Weryfikacja po `npm install`** — jeśli instalacja była kiedykolwiek przerwana, natywne
moduły potrafią zostać „zainstalowane" bez skompilowanych binariów (objaw przy starcie:
`Could not locate the bindings file ... .node`). Naprawa:

```powershell
npm rebuild @vscode/policy-watcher @vscode/spdlog @vscode/sqlite3 @vscode/windows-ca-certs `
  @vscode/windows-mutex @vscode/windows-process-tree @vscode/windows-registry `
  @vscode/native-watchdog node-pty @parcel/watcher
```

## 4. Uruchamianie

```powershell
.\scripts\code.bat          # dev build edytora (okno "Nexus Code Dev")
.\scripts\code-cli.bat ...  # operacje CLI, np. --install-extension usernamehw.errorlens
npm run watch               # kompilacja przyrostowa w tle podczas pracy nad kodem
npm run gulp compile-extension:nexus-ai   # szybka rekompilacja samego rozszerzenia
```

**Zasady, które oszczędzają nerwy:**
- **Zamknij edytor przed** `npm install`/`compile`/operacjami CLI — działająca instancja
  blokuje `.build\electron` (błędy EBUSY).
- Do operacji CLI używaj `code-cli.bat` — zwykły `code.bat` zawsze otwiera okno
  (dokleja `.` do argumentów).
- Nazwa procesu dev builda: **`Nexus Code.exe`**; logi sesji dev:
  `%APPDATA%\code-oss-dev\logs\<timestamp>\`.

## 5. Panel AI (Nexus AI) — wymaga Ollamy

```powershell
winget install Ollama.Ollama    # instalator zwykle sam startuje serwer (localhost:11434)
```

W edytorze: prawy pasek → **Nexus AI** → jeśli „Nothing is listening on localhost" → uruchom
Ollamę i kliknij **Look again**. Model instaluje się z panelu (wybór modelu pod polem pytania →
pole **Install** albo **More models…**; na start polecany `qwen2.5-coder:1.5b`, ~1 GB) albo z CLI:
`ollama pull qwen2.5-coder:1.5b`.

## 6. Praca z gitem (źródła edytora)

- Pracujemy na branchu **`main`**; push na `https://github.com/MF-DEEV/Nexus-Code.git`.
- Wszystkie modyfikacje rdzenia VS Code oznaczamy komentarzem **`NEXUS PATCH`**
  (wyszukiwanie: `grep -r "NEXUS PATCH"`), żeby rebase na nowsze wersje był tani.
- Pre-commit (husky + hygiene) wymusza: dokładny nagłówek copyright MS w nowych plikach
  TS/JS/CSS, zakaz nowych plików `.js` (wyjątki: `.eslint-allowed-javascript-files`),
  poprawny `product.json`. Nie używamy `--no-verify` — naprawiamy przyczynę.
- Lockfile'y (`package-lock.json` w root/remote/build/...) potrafią driftować po
  `npm install` — nie commitujemy tego szumu (`git checkout -- **/package-lock.json`,
  chyba że zmiana zależności jest zamierzona).

## 7. Szybki smoke-test po postawieniu środowiska

1. `.\scripts\code.bat` → okno **„Nexus Code Dev"** z naszą ikoną (granat + „N").
2. Prawy pasek → Nexus AI → lista modeli (przy działającej Ollamie).
3. Marketplace (Ctrl+Shift+X) → instalacja dowolnego rozszerzenia z Open VSX.
4. Logi sesji bez `[error]` w `renderer.log`.

Jeśli wszystkie 4 punkty przechodzą — środowisko jest w pełni sprawne.
