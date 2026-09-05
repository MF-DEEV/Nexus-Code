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
- **Tryb Agent stoi nad `ModelProvider`, nie obok niego.** Pętla (`src/agent/agentSession.ts`) woła `chat()` wielokrotnie i między wywołaniami wykonuje jedno narzędzie; `ModelProvider` nie wie o narzędziach nic i nie zyskał ani jednego pola. Protokół wywołań jest **tekstowy** (tagi w treści odpowiedzi, `src/pure/tools.ts`), nie „function calling" backendu — bo to jedyny wariant, który działa na każdym modelu lokalnym, także takim, którego Ollama w ogóle nie wystawia jako narzędziowego. Konsekwencja: backend, który sam jest agentem (CLI Claude'a, Codexa, Gemini), tego trybu nie obsłuży i mówi o tym wprost.
- **Podział odpowiedzialności w trybie Agent:** `pure/tools.ts` (co wolno wywołać i jak to sparsować), `pure/agentLoop.ts` (kształt wyniku, budżet okna, wykrywanie zapętlenia), `pure/commandSafety.ts` (co wolno uruchomić bez pytania), `pure/diagnostics.ts` (czym jest problem, co w nim jest nowe i jak się to czyta) — wszystko bez `vscode`, więc testowalne; `agent/toolRunner.ts`, `agent/commandRunner.ts` i `agent/problemWatch.ts` robią rzecz samą, przez `WorkspaceEdit`, `child_process.spawn` i `vscode.languages.getDiagnostics`.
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

- **Analiza zależności:** start od JS/TS. Opcje: TS Compiler API (dokładne dla TS) lub **Tree-sitter** (szybkie, wielojęzyczne w przyszłości). Rekomendacja: zacząć od TS Compiler API dla JS/TS, z warstwą abstrakcji `DependencyAnalyzer`, by dołożyć Tree-sitter/LSP dla innych języków później.
- **Model danych:** węzeł = plik/moduł; krawędź = zależność (`import`/`require`). Trzymany w extension host, serializowany do webview.
- **Rendering:** webview z biblioteką grafową (**Cytoscape.js** + layout **elkjs**/dagre). Wszystko lokalnie (CSP webview, brak zewnętrznych zasobów).
- **Synchronizacja (dwukierunkowa):**
  - Drzewo/edytor → graf: nasłuch `onDidChangeActiveTextEditor` → wyślij „center on node" do webview.
  - Graf → edytor: klik węzła w webview → `postMessage` → `vscode.window.showTextDocument(uri)`.
- **Aktualizacja:** przeliczanie po `onDidSaveTextDocument` (inkrementalnie), z myślą o wydajności na dużych repo.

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

- TS Compiler API vs. Tree-sitter jako pierwszy analizator? (skłaniamy się ku TS Compiler API na start)
- Cytoscape vs. inne biblioteki grafowe — po prototypie wydajnościowym.
- Format przechowywania metadanych Node (w pliku? sidecar? pamięć sesji?).
- Konkretny tag/wersja `microsoft/vscode` do zpinowania.
