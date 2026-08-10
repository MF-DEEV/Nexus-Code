# Nexus Code — Plan działania (Roadmap)

> Dokument roboczy. Fazy są uporządkowane od fundamentu do pełnego produktu. Każda faza ma jasny cel, zakres i „definicję ukończenia" (Definition of Done). Nie zaczynamy fazy N+1 dopóki DoD fazy N nie jest spełniona — chyba że świadomie zdecydujemy inaczej.

## Stan realizacji (aktualizacja: 2026-08-09)

| Faza | Status | Uwagi |
|---|---|---|
| **0 — Fundament** | ✅ zrobione | Build ze źródeł działa na Windows (tag 1.126.0); runbook: `GETTING-STARTED.md` |
| **1 — Rebranding** | ✅ zrobione* | Tożsamość „Nexus Code", Open VSX działa, telemetria wycięta z product.json, ikony placeholder. *Instalator `.exe` odłożony (niepotrzebny do rozwoju; pierwszy build był uruchomiony — patrz uwagi niżej) |
| **2 — Panel AI + Ollama** | ✅ zrobione | `extensions/nexus-ai`; E2E potwierdzone: instalacja modelu z panelu + czat streaming (qwen2.5-coder:1.5b); prawy sidebar wyczyszczony z UI Copilota |
| **3 — Graf architektury** | ✅ v1 zrobione | `extensions/nexus-graph`; analiza importów JS/TS, Cytoscape, sync graf↔edytor potwierdzony E2E. Polish otwarty: aliasy tsconfig, wydajność na dużych repo |
| **3a — Zakładki Drzewo/Architektura** | ✅ zrobione | Zakładki w Sidebarze zamiast osobnych paneli; zwijanie do ikon przy wąskim pasku. E2E: etykiety przy 294 px, ikony przy 224/189 px, powrót bez zacięcia |
| **3b — Visual Debugging** | ✅ v1 zrobione | Crash przy nieobsłużonym wyjątku maluje ścieżkę stosu na czerwono na grafie (`nexusGraph.highlightExceptions`). Działa od pierwszego uruchomienia — filtr „Uncaught Exceptions" włączony domyślnie łatką w rdzeniu. E2E na czystym profilu: `index.js → service.js → repo.js → db.js` |
| **4 — Node-Code** | ✅ v1 zrobione | `src/vs/workbench/contrib/nexus/`. `Ctrl+Alt+N` zwija zaznaczenie w blok, `Ctrl+Alt+M` przełącza Node pod kursorem; we/wy wykrywane heurystycznie i edytowalne; klik pokazuje relacje. Node'y zapisywane per plik w storage workspace. E2E potwierdzone, 8 testów jednostkowych |
| **5 — AI ↔ Graf/Node** | ⏸️ następne | AI czytające graf i Node'y, filtrowanie grafu komendą, generowanie Nodów |
| **6 — Dystrybucja** | ⏸️ czeka | Instalator, auto-update, code-signing |

**Otwarte po Fazie 4 (v1 wystarcza, ale warto wrócić):** Node'y są odnajdywane po numerach linii z zapisu, więc edycja pliku poza Nexusem może je rozsynchronizować (w otwartym edytorze zakresy trzymają się na dekoracjach); heurystyka we/wy jest tekstowa, nie składniowa — dla JS/TS dałoby się ją oprzeć o TypeScript Language Service; brak zagnieżdżania Nodów (nakładające się zakresy są odrzucane).

**Uwaga o Visual Debuggingu:** VS Code domyślnie **nie** zatrzymuje się na nieobsłużonych wyjątkach (filtr „Uncaught Exceptions" jest odznaczony), a bez zatrzymania adapter nie wysyła zdarzenia `stopped` i podświetlenie nigdy się nie odpala. Nexus Code włącza filtry typu „uncaught" domyślnie (`NEXUS PATCH` w `debugModel.ts`); filtry łapiące *obsłużone* wyjątki (`all`, `caught`, `raised`) zostają wyłączone, a własny wybór użytkownika jest zapisywany per workspace i ma pierwszeństwo.

**Gdzie żyje kod:** samodzielne repo `https://github.com/DEV-industry/Nexus-Code`, trunk **`main`** (kod + dokumentacja razem; wywodzi się z `microsoft/vscode` tag 1.126.0 — commity: `06a222cd` rebrand+AI, `ba9eea86` wycinka czatu Copilota, `c2c949eb` graf). Praca idzie na gałęziach `feat/*` mergowanych do `main`. Modyfikacje rdzenia oznaczone `NEXUS PATCH` (grep).

## Zasady nadrzędne

- **Windows first.** Wszystko musi budować się i działać na Windows 10/11 x64. Multiplatforma po MVP.
- **Blisko upstreamu.** Fork `microsoft/vscode` to żywy, ogromny kod. Im mniej łatek w rdzeniu, tym łatwiejsze aktualizacje. Każda zmiana w core musi być uzasadniona i odizolowana.
- **Local-first, prywatność domyślnie.** Zero zdalnych API AI. Telemetria wyłączona. Modele i kod zostają na maszynie użytkownika.
- **Abstrakcja dostawcy modelu.** Ollama to pierwsza implementacja, ale kod rozmawia z interfejsem, nie z Ollamą bezpośrednio.

---

## Faza 0 — Środowisko i buildowalny fundament
**Cel:** mieć na własnym Windowsie działający, uruchamialny build VS Code ze źródeł. To najbardziej „upierdliwy" krok — załatwiamy go najpierw, żeby nie było niespodzianek później.

**Zakres:**
- Instalacja prerequisitów (Node.js w wersji z `.nvmrc`, Python 3, Visual Studio Build Tools z C++, Git) — patrz `docs/SETUP-WINDOWS.md`.
- Wybór bazy: fork `microsoft/vscode` (rekomendacja — patrz `docs/ARCHITECTURE.md`) vs. skrypty VSCodium.
- Sklonowanie/vendorowanie źródeł, `npm install`, `npm run compile`, uruchomienie dev builda (`.\scripts\code.bat`).
- Uruchomienie testów jednostkowych, żeby potwierdzić zdrowie środowiska.

**Definition of Done:** okno edytora (jeszcze pod marką VS Code OSS) odpala się na Twoim komputerze ze źródeł; `code.bat` działa; kompilacja przechodzi.

---

## Faza 1 — Rebranding „Nexus Code"
**Cel:** od tego momentu budujemy **Twój** produkt, a nie VS Code. Robimy to wcześnie, żeby uniknąć wielkiego przepisywania później.

**Zakres:**
- `product.json`: `nameShort`, `nameLong`, `applicationName`, `dataFolderName`, `win32*` (nazwy instalatora, AppUserModelId), URL-e.
- Ikony i logo (aplikacja, plik, instalator).
- Telemetria: wyłączona / usunięta.
- Rejestr rozszerzeń: przełączenie na **Open VSX** (oficjalnego Marketplace MS nie wolno używać w forku).
- Pierwszy zbudowany instalator Windows (Inno Setup przez gulp), żeby potwierdzić, że pełny artefakt powstaje.

**Definition of Done:** aplikacja startuje jako „Nexus Code" z własnymi ikonami; powstaje instalator `.exe`; telemetria off; rozszerzenia instalują się z Open VSX.

---

## Faza 2 — Panel AI + Ollama  ⭐ (rdzeń MVP #1)
**Cel:** najszybszy „efekt wow" przy najmniejszym ryzyku technicznym — asystent AI na lokalnych modelach.

**Zakres:**
- **Wykrywanie Ollamy**: czy zainstalowana / czy serwer działa (`http://localhost:11434`). Jeśli nie — czytelny komunikat + link.
- **Lista modeli lokalnych** przez API Ollamy (`/api/tags`) oraz (opcjonalnie) LM Studio.
- **„Zainstaluj model"** w rozwijanym menu → `ollama pull <model>` w tle, z paskiem postępu i statusem.
- **Panel czatu** w prawym panelu (Auxiliary Bar / Secondary Sidebar): wysyłanie promptów, **streaming** odpowiedzi, wybór aktywnego modelu.
- **Abstrakcja dostawcy modelu** (`ModelProvider`): Ollama jako pierwsza implementacja; interfejs gotowy na kolejne backendy.
- Kontekst: przekazanie do modelu zaznaczonego kodu / aktywnego pliku.

**Definition of Done:** użytkownik widzi swoje lokalne modele, może jednym kliknięciem pobrać nowy, i prowadzi rozmowę ze streamingiem — w pełni offline.

---

## Faza 3 — Graf architektury  ⭐ (rdzeń MVP #2)
**Cel:** nawigacja po projekcie przez graf zależności, zsynchronizowana z drzewem plików.

**Zakres:**
- **Analiza zależności** — start od JS/TS (parsowanie `import`/`require` przez TS Compiler API lub Tree-sitter). Architektura otwarta na kolejne języki.
- **Widok grafu** (webview: Cytoscape.js / elkjs do layoutu) w Sidebarze.
- **Przełącznik** „Drzewo plików ↔ Graf architektury".
- **Dwukierunkowa synchronizacja:** klik w pliku → centrowanie węzła; klik w węźle → otwarcie pliku w edytorze.
- Odświeżanie grafu po zapisie pliku (near-real-time).

**Definition of Done:** dla projektu JS/TS graf pokazuje realne zależności; przełącznik działa; klik w obie strony (drzewo↔graf↔edytor) nawiguje poprawnie.

---

## Faza 4 — Node-Code  ⭐ (rdzeń MVP #3, najtrudniejszy)
**Cel:** transformacja fragmentu kodu w wizualny Node bezpośrednio w edytorze. To najgłębsza integracja z Monaco i największe ryzyko — dlatego jest po grafie i AI.

**Zakres:**
- Menu kontekstowe: zaznacz kod → „Zamień w Node".
- Zwinięcie zaznaczenia w wizualny blok z nazwanymi wejściami/wyjściami (view zones / zone widgets — poza publicznym API rozszerzeń, stąd łatka w core).
- Rozwijanie kodu pod spodem (Peek View / Zone Widget).
- Podświetlanie relacji między Nodami po kliknięciu.

**Definition of Done:** można zamienić zaznaczenie w Node, zwinąć/rozwinąć je, a Node pokazuje wejścia/wyjścia; relacje podświetlają się. — ✅ **spełnione**

**Jak to zrobiono (dwie pułapki warte zapamiętania):**
- Strefa widoku (view zone) zakotwiczona *nad* ukrytym zakresem i tak zwija się do zera — widoczność oceniana jest po linii **następnej** po kotwicy, czyli pierwszej ukrytej (`viewZones.ts:190`). Potrzebne `showInHiddenAreas`.
- DOM przekazany wprost do strefy **nie dostaje kliknięć** — przechwytuje je `.view-lines`. Blok żyje więc w warstwie overlay, a pusta strefa tylko rezerwuje wysokość i podaje mu `onDomNodeTop`/`onComputedHeight`. Tak samo robi edytor diff dla swoich zwiniętych regionów.
- Linie ukrywa `setHiddenAreas(ranges, this)` — kluczowane po źródle, więc folding działa równolegle, a nie zamiast.

---

## Faza 5 — Integracja AI ↔ Graf/Node
**Cel:** spełnienie oryginalnej wizji — AI świadome struktury grafu i logiki Nodów.

**Zakres:**
- AI **czyta** aktualny stan grafu i Nodów (kontekst dla modelu).
- AI **modyfikuje** widok grafu na żądanie (np. „pokaż tylko moduł auth").
- AI **generuje Nody** z opisu tekstowego („Stwórz Node pobierający dane użytkownika z API").
- AI **refaktoryzuje** wiele powiązanych węzłów naraz.

**Definition of Done:** komenda w języku naturalnym potrafi przefiltrować graf i wygenerować sensowny Node; AI operuje na kontekście struktury, nie tylko surowego tekstu.

---

## Faza 6 — Dystrybucja i pełny produkt
**Cel:** Nexus Code jako produkt do pobrania i aktualizacji.

**Zakres:**
- Auto-update (własny serwer aktualizacji lub mechanizm oparty o GitHub Releases).
- Podpisywanie kodu (certyfikat code-signing — **koszt**, do zaplanowania).
- Instalatory (Windows na start; potem macOS/Linux).
- Własna galeria rozszerzeń (Open VSX) i strona/README dla użytkowników.

**Definition of Done:** użytkownik pobiera instalator, instaluje Nexus Code, dostaje aktualizacje.

---

## Kolejność i kamień milowy MVP

**MVP = Faza 0 → 3** (buildowalny, zrebrandowany edytor + panel AI z Ollamą + działający graf).
**Faza 4 (Node-Code)** to najbardziej wyróżniająca, ale i najbardziej ryzykowna funkcja — traktujemy ją jako „MVP+1"/rdzeń wersji 1.0. Szczegóły i kryteria akceptacji: `docs/MVP.md`.

Sekwencja świadomie idzie **od najniższego ryzyka do najwyższego**: rebranding i panel AI są dobrze udeptane, graf jest średnio trudny (głównie webview + analiza), a Node-Code wymaga łatek w rdzeniu Monaco.
