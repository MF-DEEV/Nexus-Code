# Nexus Code — Konfiguracja środowiska (Windows)

> Instrukcja przygotowania Windowsa do budowania forka VS Code (Faza 0). Bazuje na oficjalnych wymaganiach `microsoft/vscode`. Wersje potwierdzimy przy pinowaniu źródeł — VS Code trzyma wymaganą wersję Node w pliku `.nvmrc` w repo źródeł.

## Wymagania sprzętowe (zalecane)
- Windows 10/11 x64.
- 16 GB RAM (8 GB minimum; kompilacja bywa pamięciożerna).
- ~50 GB wolnego miejsca (źródła + `node_modules` + artefakty buildu potrafią urosnąć).

## Prerequisity

1. **Git** — https://git-scm.com/download/win
2. **Node.js** — wersja zgodna z `.nvmrc` źródeł VS Code (zwykle aktualne LTS). Rekomendowane zarządzanie przez `nvm-windows`, żeby łatwo trzymać właściwą wersję.
3. **Python 3** — wymagany przez `node-gyp` (kompilacja natywnych modułów).
4. **Visual Studio Build Tools** z workloadem **„Desktop development with C++"** (kompilator MSVC + Windows SDK). Wystarczą same Build Tools — pełne Visual Studio nie jest konieczne.
   - **Dodatkowo wymagane komponenty** (spoza domyślnego workloadu; bez nich `npm install` pada z błędem MSB8040):
     - *MSVC v143 — Spectre-mitigated libs (Latest)* — `Microsoft.VisualStudio.Component.VC.Runtimes.x86.x64.Spectre`
     - *C++ ATL (v143)* — `Microsoft.VisualStudio.Component.VC.ATL`
     - *C++ ATL with Spectre Mitigations* — `Microsoft.VisualStudio.Component.VC.ATL.Spectre`

> Uwaga: te trzy ostatnie (Python + C++ toolchain) to najczęstsze źródło problemów przy pierwszym buildzie. Warto je zainstalować dokładnie przed klonowaniem źródeł.

## Weryfikacja narzędzi

```powershell
git --version
node --version      # powinno zgadzać się z .nvmrc źródeł
npm --version
python --version    # Python 3.x
```

Dla toolchaina C++ najpewniejszym testem jest udany `npm install` na źródłach VS Code (kompiluje natywne moduły).

## Kroki uruchomienia projektu

Pełny, zweryfikowany runbook (klonowanie z naszego forka `DEV-industry/Nexus-Code`,
branch `main`, build, uruchamianie, smoke-test): **`GETTING-STARTED.md`**.
Ten dokument opisuje tylko przygotowanie samego środowiska Windows.

## Typowe problemy

| Objaw | Prawdopodobna przyczyna | Rozwiązanie |
|---|---|---|
| `node-gyp` „could not find Visual Studio", mimo że VS 2022 jest | Reliktowy wpis `msvs_version` w `.npmrc` każe szukać starego VS | `npm config delete msvs_version` (+ `--global`) |
| MSB8040 „Spectre-mitigated libraries required" | Brak komponentów Spectre/ATL w VS 2022 | Doinstaluj 3 komponenty wymienione wyżej |
| Start pada: `module 'electron' does not provide an export named 'Menu'` | `ELECTRON_RUN_AS_NODE=1` w środowisku (np. po IDE na Electronie) | `Remove-Item Env:ELECTRON_RUN_AS_NODE`; `code.bat` ma łatkę (NEXUS PATCH) |
| Start pada: `Could not locate the bindings file ... .node` | Przerwany wcześniej `npm install` zostawił moduły bez binariów | `npm rebuild <moduły>` — lista w `GETTING-STARTED.md` §3 |
| `npm install` pada na `node-gyp` | Brak C++ Build Tools lub Pythona | Doinstaluj workload „Desktop development with C++" i Python 3 |
| Błędy natywnych modułów po zmianie Node | Niezgodna wersja Node | Ustaw wersję z `.nvmrc` (nvm-windows) i przeinstaluj |
| `code.bat` nie startuje | Kompilacja niepełna | Uruchom `npm run watch` / `npm run compile` i sprawdź błędy |
| Długi build / brak RAM | Za mało pamięci | Zamknij inne aplikacje; rozważ zwiększenie pamięci wirtualnej |

> Po udanym uruchomieniu dev builda ze źródeł Faza 0 jest zaliczona — przechodzimy do rebrandingu (Faza 1, patrz `docs/ROADMAP.md`).
