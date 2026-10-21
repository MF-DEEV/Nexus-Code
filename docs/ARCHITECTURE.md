# Nexus Code — Architektura

> Dokument techniczny. Opisuje bazę, sposób osadzenia funkcji (rdzeń vs. rozszerzenie) i kluczowe decyzje. Ewoluuje wraz z projektem — aktualizuj przy większych zmianach.

## 1. Baza forka: `microsoft/vscode` vs. VSCodium

Dwie drogi:

- **A. Fork `microsoft/vscode` + własny `product.json`** (droga Cursora/Windsurfa). Pełna kontrola nad rdzeniem, łatwo dodać głębokie funkcje (view zones dla Node-Code). Trzeba samemu wyłączyć telemetrię i ustawić Open VSX.
- **B. Skrypty VSCodium** — automatyzują patchowanie vscode do wersji „wolnej" (telemetria off, Open VSX). Świetne do *repackagingu*, ale słabsze, gdy dodajemy dużo własnego kodu w rdzeniu.

**Decyzja: A — fork `microsoft/vscode`**, bo Node-Code wymaga ingerencji w edytor. Konfigurację „wolności" (telemetria off, Open VSX), którą VSCodium robi skryptami, zaaplikujemy ręcznie w Fazie 1. Wersję źródeł pinujemy (tag), żeby aktualizacje upstreamu były kontrolowane.

## 2. Warstwy i osadzenie funkcji

Naczelna zasada: **minimalizuj łatki w rdzeniu**. Każda zmiana w core VS Code to przyszły konflikt przy rebase. Dlatego funkcje osadzamy tak nisko-inwazyjnie, jak się da.

| Funkcja | Gdzie żyje | Dlaczego |
|---|---|---|
| **Panel AI** | Built-in extension + webview (Auxiliary Bar) | Nie potrzebuje wnętrzności edytora; API rozszerzeń wystarcza. Najniższe sprzężenie z upstreamem. |
| **Graf architektury** | Built-in extension + webview (custom view w Sidebarze) | Analiza + rendering to webview; synchronizacja przez publiczne API (otwieranie plików, eventy). |
| **Node-Code** | **Łatka w rdzeniu** (`src/vs/editor/…` / workbench contrib) | View zones / zone widgets **nie są** w publicznym API rozszerzeń. Musi być w core, w wydzielonym, oznaczonym module. |

Proponowany układ katalogów (do potwierdzenia w Fazie 0):
- `extensions/nexus-ai/` — panel AI.
- `extensions/nexus-graph/` — graf.
- `src/vs/workbench/contrib/nexus/` — łatki rdzenia (Node-Code i punkty integracji).

## 3. Warstwa AI

```
Panel AI (webview)
      │
      ▼
ModelProvider (interfejs)      ← cała reszta kodu rozmawia TYLKO z tym
      ├── OllamaProvider       ← HTTP http://localhost:11434  (MVP)
      ├── LMStudioProvider     ← OpenAI-compatible (później)
      └── …                    ← przyszłe backendy
```

- **Interfejs `ModelProvider`** — operacje: `listModels()`, `pullModel(name, onProgress)`, `chat(messages, opts, onToken)` (streaming), `isAvailable()`, plus cztery pytania o zdolność modelu, każde zadawane backendowi i nigdy nie zgadywane z nazwy: `canInfill()`, `canEmbed()`, `supportsTools()`, `supportsVision()`.
- **Obraz w pytaniu.** `ChatMessage` ma pole `images` (typ + base64), a trzy wire'y zapisują je na trzy różne sposoby — to jest cała treść `pure/toolWire.ts` w tej sprawie. Typ pliku czytany jest **z bajtów**, nie z nazwy: wklejenie nie ma nazwy, a `.png`, które naprawdę jest JPEG-iem, to u Anthropica błąd 400 nazywający pole, o którym czytelnik nigdy nie słyszał. Zdolność modelu czytana z `POST /api/show` (`capabilities` zawiera `vision`) — z nazwy nie da się jej odczytać, bo `gemma3:4b` widzi, a `gemma3:270m` nie. Bajty leżą pod własnym hashem w `storageUri`, tak jak kopie plików w `checkpointStore.ts` i z tego samego powodu.
- **Tryb Agent stoi nad `ModelProvider`, nie obok niego.** Pętla (`src/agent/agentSession.ts`) woła `chat()` wielokrotnie i między wywołaniami wykonuje jedno narzędzie; `ModelProvider` nie wie o narzędziach nic i nie zyskał ani jednego pola. Protokół wywołań jest **tekstowy** (tagi w treści odpowiedzi, `src/pure/tools.ts`), nie „function calling" backendu — bo to jedyny wariant, który działa na każdym modelu lokalnym, także takim, którego Ollama w ogóle nie wystawia jako narzędziowego. Konsekwencja: backend, który sam jest agentem (CLI Claude'a, Codexa, Gemini), tej pętli nie poprowadzi. Claude Code działa więc w trybie Agent w panelu jako własny agent uruchomiony bez terminala (`-p`, stream-json), a o każdą akcję pyta przez `--permission-prompt-tool` — kartą Allow/Deny w panelu (`pure/claudeAgent.ts`, `agent/approvalServer.ts`); Codex i Gemini CLI nie mają takiego mechanizmu, więc ich pytanie trafia do tego CLI w terminalu na tym folderze (`cliHandoff`), co menu trybów oznacza ikoną ↗ przy Agent.
- **Podział odpowiedzialności w trybie Agent:** `pure/tools.ts` (co wolno wywołać i jak to sparsować), `pure/agentLoop.ts` (kształt wyniku, budżet okna, wykrywanie zapętlenia), `pure/commandSafety.ts` (co wolno uruchomić bez pytania), `pure/diagnostics.ts` (czym jest problem, co w nim jest nowe i jak się to czyta), `pure/devServer.ts` (gdzie działa aplikacja: adres czytany z tego, co wypisało polecenie, i które adresy są „tu"), `pure/browserTools.ts` + `pure/browserWords.ts` + `pure/browserConsole.ts` (czego agent jest uczony o przeglądarce, jakimi słowami dostaje odpowiedź i jak czyta konsolę strony) — wszystko bez `vscode`, więc testowalne; `agent/toolRunner.ts`, `agent/commandRunner.ts`, `agent/problemWatch.ts` i `agent/browserTools.ts` robią rzecz samą, przez `WorkspaceEdit`, `child_process.spawn`, `vscode.languages.getDiagnostics` i most MCP.
- **Agent widzi działającą aplikację (issue #52).** Droga 1 z dwóch rozważanych: przeglądarką jest serwer MCP Playwrighta (`@playwright/mcp`, przypięta wersja), **dostarczany w rozszerzeniu jako zwykła zależność** i uruchamiany Node'em samego edytora (`process.execPath` z `ELECTRON_RUN_AS_NODE`, tak jak helpery wbudowanego rozszerzenia git) — nie przez `npx`, bo zmierzono: `npx` bez sieci wisi 70 s i pada, mimo że wersja leży w cache, a każdy start to obrót do rejestru. Serwer jest zgłaszany edytorowi przez stabilne `vscode.lm.registerMcpServerDefinitionProvider` (kolekcja rozszerzenia jest *zaufana*, więc most startuje ją bez modalu), ale **nie jest oferowany modelowi jak inne serwery**: ma 24 narzędzia (dokładnie limit), ich kwalifikowane nazwy są nieczytelne, a własne adnotacje (`destructiveHint` na nawigacji i kliknięciu) postawiłyby pytanie o zgodę przed każdym krokiem. Zamiast tego agent uczy się siedmiu narzędzi w języku domu — `open_page`, `read_page`, `read_console`, `take_screenshot`, `click_element`, `type_text`, `start_server` — w tym samym protokole tagów co reszta; nazwy Playwrighta są aliasami, bo model trenowany na nim i tak je pisze. Wyłącznie w trybie Agent: w pozostałych trybach wynik narzędzia to tura `tool`, która na wszystkich trzech wire'ach jest tekstem, więc zrzut ekranu trafiłby do modelu jako opis obrazka, którego nie widział. Dev server jest **wykrywany, nie pytany**: z procesów uruchomionych przez agenta, z terminali czytelnika (banner Vite/Next/Django/Rails w nagraniu shell integration) albo — tylko gdy projekt umie taki serwer uruchomić — z pukania do znanych portów, przy czym port liczy się dopiero, gdy strona *dowodzi*, że to aplikacja (na każdym Macu 5000 i 7000 odpowiadają 403 od AirPlay; pierwsza wersja powiedziała modelowi, że aplikacja działa na :5000). Po każdej zmianie pliku, który strona może pokazać, strona jest **przeładowywana** i agent dostaje jedno z trzech zdań — nowe błędy, te same co przed zmianą (więc zmiana nic nie naprawiła), albo brak błędów — nigdy ciszę; przeładowanie, a nie HMR, bo konsola trzyma wszystko od ostatniej nawigacji i bez niego naprawiony błąd wciąż byłby na liście. Po każdym kroku, który może zmienić stronę, do wiersza śladu trafia **zdjęcie dla czytelnika**, niezależnie od tego, czy model widzi obrazki; do modelu obrazek idzie tylko z `take_screenshot`, tylko gdy `/api/show` mówi `vision`, i tylko za zgodą, gdy odpowiada usługa spoza tej maszyny. Tekst strony i konsoli jest pierwszym wynikiem narzędzia w tym produkcie, którego autorem nie jest czytelnik — odpowiedzi `read_page` i `read_console` są więc ramowane w całości jako dane, wiersze konsoli i „rzut oka” wewnątrz `open_page`, kliknięcia i notki po zmianie — krótką formą tej ramy, a `</tool_result>` w ich wnętrzu jest rozbrajany. Do `start_server` z `run_command` trafia tylko linia, która *startuje* serwer (skrypt nazwany do serwowania albo binarka frameworka z podkomendą serwującą — `next dev`, nie `next build`), i tylko gdy `start_server` był w tej turze nauczony; cała linia jest najpierw oceniana segment po segmencie jak każde polecenie, bo nazwa skryptu to trzy pierwsze słowa linii, która może biec dalej (`npm run dev && curl … | sh` rozwiązywało się do „dev”). Plik jest zapisywany na dysk przed sprawdzeniem strony tylko wtedy, gdy sprawdzenie w ogóle nastąpi (`wouldCheck`) — inaczej jedno Ctrl+Z przestawało cofać edycję agenta.
- **Diagnostyka jest tańszym sprawdzeniem niż build, ale tylko dla plików otwartych w karcie.** Agent czyta czerwone podkreślenia (`get_problems`, plus błędy zwrócone automatycznie po każdej zmianie) zamiast czekać na proces. Warunek, na którym to stoi, jest zapisany wprost w rozszerzeniu TypeScriptu, które ten fork dostarcza — `bufferSyncSupport.ts`, `shouldValidate`: *„Only validate resources that are showing to the user"*. Samo `workspace.openTextDocument` nie wystarcza, więc sprawdzany albo zmieniany plik jest najpierw otwierany w **karcie podglądu, bez zabierania fokusu**, a zdjęcie stanu „przed" robione jest dopiero po tym. Zmierzone przed przeczytaniem tego kodu: `get_problems` odpowiedziało „No problems" o pliku z błędem typu, po czym model uruchomił testy, zobaczył, że przechodzą, i uznał kod za poprawny.
- **Ollama:**
  - Wykrywanie/lista: `GET /api/tags`.
  - Pobieranie: `POST /api/pull` (strumień statusu → pasek postępu).
  - Czat streaming: `POST /api/chat` z `stream: true`.
  - **Autouzupełnianie (FIM): `POST /api/generate` z `prompt` + `suffix`**, strumieniowo. Szablon nakłada Ollama — znaczniki rodziny (`<|fim_prefix|>`, `<PRE>`, `<｜fim▁begin｜>`…) nigdy nie są sklejane po naszej stronie. Zdolność modelu czytana z `POST /api/show` (`capabilities` zawiera `insert`), nigdy zgadywana z nazwy.
- **Tab / ghost text:** `InlineCompletionItemProvider` w `nexus-ai`, **bez łaty rdzenia**. Wbudowane rozszerzenie może zadeklarować `enabledApiProposals` bez wpisu w `product.json`, a cała wiedza o Ollamie i o modelach już tam mieszka — przeniesienie tego do rdzenia oznaczałoby jej drugą kopię w workbenchu. Rdzeń dostarcza to, co widać: Tab, Escape, `Ctrl+→`, `Alt+]`, drzemkę i pasek narzędzi nad podpowiedzią.
- **LM Studio** (później): endpoint zgodny z OpenAI (`/v1/chat/completions`).
- **Zasada:** `localhost:11434` i szczegóły Ollamy **wyłącznie** w `OllamaProvider`. Reszta kodu nie wie, jaki backend jest pod spodem.
- **Kontekst:** panel przekazuje do providera aktywny plik / zaznaczenie; w Fazie 5 dochodzi kontekst grafu i Nodów.

## 4. Warstwa grafu

- **Analiza zależności:** własny lekki lekser na język (JS/TS, Python, Go, Rust, Java) zamiast TS Compiler API czy Tree-sitter: pomija komentarze i stringi, rozpoznaje `import type`, a resolver każdego języka zamienia import na plik (aliasy tsconfig, pakiety workspace, `#imports`, go.mod, drzewo modułów Rusta, pakiety Javy). Za interfejsem `DependencyAnalyzer`; szczegóły w `extensions/nexus-graph/CLAUDE.md`.
- **Model danych:** węzeł = plik (w Go: pakiet, czyli katalog); krawędź = zależność (`import`/`require`, `mod`/`use` w Ruście), oznaczona jako `typeOnly`, gdy przechodzą nią same typy. Trzymany w extension host, serializowany do webview.
- **Rendering:** webview z biblioteką grafową (**Cytoscape.js** + layout **elkjs**/dagre). Wszystko lokalnie (CSP webview, brak zewnętrznych zasobów).
- **Synchronizacja (dwukierunkowa):**
  - Drzewo/edytor → graf: nasłuch `onDidChangeActiveTextEditor` → wyślij „center on node" do webview.
  - Graf → edytor: klik węzła w webview → `postMessage` → `vscode.window.showTextDocument(uri)`.
- **Aktualizacja:** repo czytane raz, potem watcher plików (`**/*`) wskazuje, co się zmieniło, i czytane są tylko te pliki; zapis, nowy plik, usunięcie, `git checkout` i zapis agenta działają tak samo. Rysowanie ograniczone do `nexusGraph.maxDrawnNodes` (ponad to widok przechodzi do folderów).

## 5. Node-Code (najtrudniejsze — dlaczego core)

- **Menu kontekstowe** „Zamień w Node" → komenda operująca na zaznaczeniu.
- **Wizualny blok** renderowany przez **view zones / zone widgets** Monaco — API dostępne tylko w rdzeniu, nie w rozszerzeniach. Stąd łatka w `src/vs/editor`/workbench, w wydzielonym module `nexus`.
- **Zwijanie/rozwijanie:** mechanika zbliżona do Peek View / foldingu.
- **Wejścia/wyjścia i relacje:** metadane Node przechowywane obok dokumentu; podświetlanie relacji przez dekoracje edytora.
- **Ryzyko:** największe w projekcie — dlatego w roadmapie jest po AI i grafie, a poza MVP.

## 6. Prywatność, telemetria, dystrybucja

- **Telemetria:** wyłączona w `product.json`; usuwamy/zerujemy endpointy w Fazie 1. Weryfikacja: brak ruchu wychodzącego przy starcie.
- **Marketplace:** **Open VSX** zamiast Marketplace MS (licencyjnie niedozwolony w forku).
- **Branding:** źródło prawdy to `product.json` (`nameShort`/`nameLong`/`applicationName`/`dataFolderName`/`win32*`) + zasoby ikon.
- **Instalatory:** Windows przez Inno Setup (gulp target). Code-signing i auto-update w Fazie 6.

## 7. Otwarte pytania (do rozstrzygnięcia w trakcie)

- TS Compiler API vs. Tree-sitter jako pierwszy analizator? Rozstrzygnięte dla Node-Code: tree-sitter (gramatyki są już w rdzeniu, działa bez rozszerzeń i dla wielu języków); graf ma własne leksery.
- Cytoscape vs. inne biblioteki grafowe — po prototypie wydajnościowym.
- Format przechowywania metadanych Node — rozstrzygnięte: storage workspace per plik, z tekstem, który Node obejmuje.
- Konkretny tag/wersja `microsoft/vscode` do zpinowania.
