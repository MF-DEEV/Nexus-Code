# Nexus Code — Plan działania (Roadmap)

> Dokument roboczy. Fazy są uporządkowane od fundamentu do pełnego produktu. Każda faza ma jasny cel, zakres i „definicję ukończenia" (Definition of Done). Nie zaczynamy fazy N+1 dopóki DoD fazy N nie jest spełniona — chyba że świadomie zdecydujemy inaczej.

## Stan realizacji (aktualizacja: 2026-08-11)

| Faza | Status | Uwagi |
|---|---|---|
| **0 — Fundament** | ✅ zrobione | Build ze źródeł działa na Windows (tag 1.126.0); runbook: `GETTING-STARTED.md` |
| **1 — Rebranding** | ✅ zrobione* | Tożsamość „Nexus Code", Open VSX działa, telemetria wycięta z product.json, ikony placeholder. *Instalator `.exe` odłożony (niepotrzebny do rozwoju; pierwszy build był uruchomiony — patrz uwagi niżej) |
| **2 — Panel AI + Ollama** | ✅ zrobione | `extensions/nexus-ai`; E2E potwierdzone: instalacja modelu z panelu + czat streaming (qwen2.5-coder:1.5b); prawy sidebar wyczyszczony z UI Copilota |
| **3 — Graf architektury** | ✅ v1 zrobione | `extensions/nexus-graph`; analiza importów JS/TS, Python, Go, Rust, Java (aliasy tsconfig, pakiety workspace), watcher plików, Cytoscape, sync graf↔edytor potwierdzony E2E |
| **3a — Zakładki Drzewo/Architektura** | ✅ zrobione | Zakładki w Sidebarze zamiast osobnych paneli; zwijanie do ikon przy wąskim pasku. E2E: etykiety przy 294 px, ikony przy 224/189 px, powrót bez zacięcia |
| **3b — Visual Debugging** | ✅ v1 zrobione | Crash przy nieobsłużonym wyjątku maluje ścieżkę stosu na czerwono na grafie (`nexusGraph.highlightExceptions`). Działa od pierwszego uruchomienia — filtr „Uncaught Exceptions" włączony domyślnie łatką w rdzeniu. E2E na czystym profilu: `index.js → service.js → repo.js → db.js` |
| **4 — Node-Code** | ✅ v1 zrobione | `src/vs/workbench/contrib/nexus/`. `Ctrl+Alt+N` zwija zaznaczenie w blok, `Ctrl+Alt+M` przełącza Node pod kursorem; we/wy czytane z parsowania tree-sitterem z rozwiązywaniem zasięgów (TS/TSX/JS, Python, Go, Rust, Java; inne języki zgadywane z tekstu i tak oznaczone) i edytowalne; klik pokazuje relacje; Node'y można zagnieżdżać. Node'y zapisywane per plik w storage workspace razem z tekstem, który obejmują, więc odnajdują swój kod po zmianie pliku poza edytorem. E2E potwierdzone |
| **5 — AI ↔ Graf/Node** | ✅ v1 zrobione | Oba kryteria akceptacji spełnione: „Nexus AI: Filter the Dependency Graph…" filtruje graf zdaniem, „Map This File into Nodes" tworzy Node'y z propozycji modelu. Most do rdzenia: pięć komend w `contrib/nexus`, zero plików wspólnych z upstreamem. Otwarte: czat czytający graf/Node'y jako kontekst rozmowy |
| **5a — Tryb Agent (pętla z narzędziami)** | ✅ v1 zrobione | Piąty tryb panelu: model sam czyta pliki, szuka w workspace, zmienia kod, uruchamia polecenia i czyta ich wyjście — aż nie zostanie mu nic do wywołania. `nexus-ai/src/agent/*` + `pure/{tools,agentLoop,commandSafety,diagnostics}.ts`. E2E na `qwen2.5-coder:7b`: przeczytał, poprawił błąd, uruchomił `npm test`, dostał exit 0 (`npm test` uruchomione ręcznie potwierdza). Agent czyta też diagnostykę edytora — `get_problems` oraz błędy podane z powrotem po każdej zmianie (`agent/problemWatch.ts`, `pure/diagnostics.ts`) |
| **7 — Tab / autouzupełnianie** | ✅ v1 zrobione | Podpowiedzi w edytorze (ghost text) z lokalnego modelu przez FIM Ollamy. Zero łat rdzenia. E2E w prawdziwym oknie: podpowiedź jedno- i wielolinijkowa, Tab wstawia, `Alt+\` wymusza, pasek stanu z menu, wyłączanie per język, Ollama wyłączona = cisza bez błędów |
| **7a — Przewidywanie następnej edycji** | ✅ v1 zrobione (Etap 2 za ustawieniem) | Po zmianie edytor wskazuje następne miejsce, które wymaga tej samej zmiany: znak na marginesie, **Tab skacze, drugie Tab zatwierdza**, aż do końca łańcucha. Całe rysowanie jest rdzenia (`isInlineEdit`), mózg jest w `nexus-ai`. Jedna łatka rdzenia, cztery linie. Zmierzone na 1500 commitach: 3,2% propozycji tam, gdzie nie było czego zmieniać. E2E w prawdziwym oknie, razem z dwoma przebiegami negatywnymi |
| **6 — Dystrybucja** | ⏸️ następne | Instalator, auto-update, code-signing (przenoszenie ustawień między maszynami już jest, #43) |

**Zasady, na których stoi Faza 5** (wynikły z pomiaru `qwen2.5-coder:1.5b`, nie z założeń):
- **Model nigdy nie podaje identyfikatorów.** Przy filtrowaniu proponuje *terminy*, które czysty kod rozwiązuje względem żywego grafu; przy mapowaniu — granice i nazwy, a wejścia/wyjścia liczy edytor z prawdziwego kodu. Halucynacja daje „nic nie pasuje", nigdy złej akcji.
- **Filtr jest odrzucany, gdy byłby bezużyteczny**: brak terminów, zero trafień albo więcej niż 60% grafu. Ten ostatni próg wziął się stąd, że model na „just the AI panel files" odpowiedział wszystkimi katalogami workspace'u (143/143 węzły).
- **`exclude` nie trafia do schematu modelu** — wypełnił je poprawnie 0 na 2 razy. Negację obsługuje parser literalny.
- **Filtrowanie jest komendą, nie reakcją na każdą turę czatu** — 1 pytanie konwersacyjne na 3 nadal produkowało filtr.
- **Nic nie dotyka pliku przed zatwierdzeniem, a tworzenie Node'ów jest atomowe.**

**Zasady, na których stoi tryb Agent** (też z pomiaru, nie z założeń):
- **Pętlę kończy brak wywołania.** Model, któremu każe się zawsze coś wywołać, wywołuje w kółko to samo — to jest ta pętla, w której zawiesza się każdy agent na modelu lokalnym. Tu odpowiedzią jest zwykła proza bez wywołania.
- **Strumień jest ucinany, gdy przyjdzie całe wywołanie.** Zostawiony sam sobie model dopisuje wynik, na jaki liczył, i rozumuje dalej — pewnie siebie, o pliku, którego nie przeczytał.
- **Listing plików projektu w prompcie robi całą robotę.** Pomiar na `qwen2.5-coder:1.5b`, sześć pytań, ile razy pierwsze wywołanie trafiło w istniejącą ścieżkę: **1/6** bez niczego (otwierał `src/checkout.ts` — z przykładu w prompcie), **1/6** z samym ostrzeżeniem „to tylko przykład", **3/6** z samym listingiem, **4/6** z jednym i drugim.
- **Parser czyta wszystkie kształty wywołań** (tagi, Hermes `<tool_call>`, goły JSON), bo to, co model *napisze*, zależy od tego, na czym był trenowany, a nie od tego, co mu się każe.
- **Polecenia są odwrotnością edycji.** Edycję da się cofnąć, polecenia nie — więc wszystko nierozpoznane czeka na człowieka, a krótka lista rzeczy nieodwracalnych jest odrzucana niezależnie od ustawień. Zgoda to modal, nie karta w panelu: panel jest niszczony, gdy sidebar go schowa.
- **Agent patrzy na działającą aplikację, a nie zgaduje z kodu** (issue #52). Uruchamia dev server i zostawia go działającego (`start_server`; polecenie serwera podane do `run_command` jest przekierowywane, bo inaczej czekałoby trzy minuty i dostało SIGKILL), otwiera stronę we własnej, bezgłowej przeglądarce (`@playwright/mcp` dostarczony z rozszerzeniem, uruchamiany Node'em edytora — bez `npx`, bez pobierania), czyta błędy konsoli zmapowane na pliki workspace'u, a po każdej zmianie pliku strona jest przeładowywana i agent słyszy, czy błąd zniknął. Zweryfikowane E2E w prawdziwym oknie na `qwen2.5-coder:7b`: strona pusta przez literówkę `toFixd` → start serwera → otwarcie strony (2 błędy, zdjęcie w śladzie) → poprawka → „page: no errors now" → strona renderuje zamówienia. Dev server wykrywany bez pytania; port uznany za aplikację tylko, gdy strona tego dowodzi (AirPlay na Macu odpowiada na 5000/7000).
- **Bufory edytora są zapisywane tuż przed uruchomieniem polecenia.** `npm test` to osobny proces czytający plik z dysku — bez tego poprawka była dobra, bufor był dobry, a testy trzy razy z rzędu padały na starym kodzie.

**Co zmierzono przy Fazie 7** (na `qwen2.5-coder:1.5b`, ta maszyna, CPU):
- **Czytanie promptu kosztuje więcej niż pisanie odpowiedzi.** Okno 4000 znaków: ~3,0 s na zimno, **12 ms** na ciepło (serwer trzyma przeliczony prompt). Dlatego prompt jest czytany z wyprzedzeniem, gdy kursor stoi 700 ms — inaczej pierwsza podpowiedź w pliku każe czekać kilka sekund.
- **Połowa za kursorem to koszt pisania.** Na oknie 8000 znaków podział 75/25 kosztował 2450 ms na klawisz, a 90/10 — 1070 ms. Stąd `prefixShare: 0.9`.
- **Za małe `num_ctx` nie znaczy „mniej kontekstu", tylko „popsuty prompt"** — serwer przycina od lewej, czyli tam, gdzie stoi znacznik FIM. Przy 2048 tokenach podpowiedź zamieniła się w niezwiązany `import`.
- **Pusta połówka po cichu wyłącza FIM.** Ollama rozstrzyga po `Prompt != "" && Suffix != ""`; przy pustym sufiksie model odpowiedział obiektem JSON *opisującym* funkcję zamiast kodem. Obie połówki nigdy nie są puste.
- **Tag `-base` vs instruct: różnicy nie zmierzono.** Na siedmiu dziurach wyciętych z tego repo oba odpowiadały tak samo dobrze, a `-base` wypadł gorzej w trzech. Preferencja została (tak radzą autorzy modeli, nic nie kosztuje), ale nic o tym nie mówi użytkownikowi.
- **Model nie kończy na końcu dziury.** Na trzylinijkowym ciele funkcji napisał 510 znaków, z czego chciane były pierwsze 39. Stąd sześć cięć działających **w trakcie** strumienia.

**Co zmierzono przy Fazie 7a** (pełna metoda i tabela progów: `docs/MEASUREMENTS.md`):
- **Całe UI już było w rdzeniu.** VS Code 1.126 ma kompletny mechanizm inline editów — znak na marginesie z menu, widok zwinięty i obok-siebie, pigułkę skoku, podpowiedź dla zmiany poza ekranem i dwustopniowy Tab — a wycinka Copilota niczego z tego nie ruszyła. Funkcja jest więc rejestracją dostawcy, nie łatką; najdroższa pozycja audytu okazała się najtańsza po przeczytaniu rdzenia.
- **Cztery pola API wyglądają dobrze i są pułapkami**: `jumpToPosition` kasuje `insertText` i na stałe wyłącza zatwierdzanie; `displayLocation` przejmuje cel skoku i wyłącza tryb zwinięty, a element bez `insertText` ma stałą tożsamość; `showRange` w tym buildzie nic nie robi; `supportsRename` prowadzi do komendy Copilota, której tu nie ma — sztandarowy przypadek „zmień nazwę parametru" robi więc nasz kod, nie rdzeń.
- **Jedyna łatka rdzenia to cztery linie w `UpdateRequest.satisfies`.** Żądanie, o które dostawca *sam poprosił*, było odrzucane jako duplikat żądania sprzed ostatniego klawisza — bo po 400 ms ciszy pozycja, wersja i zbiór dostawców są identyczne. Zmierzone w oknie: zdarzenie docierało, pobranie ruszało, dostawca nie był pytany ani razu.
- **Bramka na tempo pisania musiała wylecieć.** Odrzucała serię o średnim odstępie poniżej 120 ms — czyli wpisanie sześciu liter `amount` na zaznaczone słowo, dokładnie ten gest, dla którego ta funkcja istnieje.
- **Etap 2 (model) jest napisany i domyślnie wyłączony, i to jest wynik pomiaru, nie ostrożności.** `qwen2.5-coder:7b` na 60 prawdziwych pytaniach napisał to, co napisał commit, w 45% przypadków, zajął 1350 ms na pytanie — i powiedział „nic tu nie trzeba" tylko **raz na trzy razy**, gdy commit rzeczywiście nic tam nie zrobił. Model trenowany pod to zadanie jest już obsługiwany: Sweep Next-Edit 1.5B pytany swoim własnym formatem promptu milczy tam, gdzie nic nie trzeba, w 74,6% przypadków (qwen: 39%), ok. 1 s na pytanie. Wpisanie go w `nexusAi.nextEdit.model` samo włącza Etap 2; `useModel` dla modelu Tab zostaje wyłączone (szczegóły w `MEASUREMENTS.md`).
- **Ruchome `num_ctx` nie spowalnia, tylko zabija.** Tor next-edit liczył własne okno przy innym rezydentnym — żądanie nie wróciło w 90 sekundach i funkcja wyglądała na martwą. Dwie ścieżki dzielące model muszą dzielić okno.
- **Krótka nazwa nie jest niebezpieczna dlatego, że jest krótka, tylko dlatego, że bywa wszędzie.** Płaski próg długości 8 zbija błędne propozycje do 1,6% kosztem milczenia o `total`, `count` i `index`; sufit „krótkiej nazwie wolno najwyżej dwa miejsca" daje 3,2% przy tej samej czułości i te nazwy zostawia.

**Infrastruktura dołożona przy okazji:** tor testowy dla rozszerzeń (wcześniej nic spod `extensions/**` nie było testowane), CI w GitHub Actions z walidacją assetów marki i kontraktów API, oraz przyspieszenie pipeline'u z 7 do ~4 minut.

**Zamknięte po Fazie 4 (październik 2026):** Node'y trzymają tekst, który obejmują, i odnajdują go po zmianie pliku poza edytorem (checkout, agent, inny program); we/wy pochodzą z parsowania tree-sitterem z rozwiązywaniem zasięgów zamiast heurystyki tekstowej; Node'y można zagnieżdżać (odrzucane są tylko zakresy przecinające się). Zostaje: przepływ danych przez domknięcia i pętle (wartość zapisana na końcu pętli i czytana na początku kolejnego obrotu nie jest wyjściem).

**Uwaga o Visual Debuggingu:** VS Code domyślnie **nie** zatrzymuje się na nieobsłużonych wyjątkach (filtr „Uncaught Exceptions" jest odznaczony), a bez zatrzymania adapter nie wysyła zdarzenia `stopped` i podświetlenie nigdy się nie odpala. Nexus Code włącza filtry typu „uncaught" domyślnie (`NEXUS PATCH` w `debugModel.ts`); filtry łapiące *obsłużone* wyjątki (`all`, `caught`, `raised`) zostają wyłączone, a własny wybór użytkownika jest zapisywany per workspace i ma pierwszeństwo.

**Gdzie żyje kod:** samodzielne repo `https://github.com/MF-DEEV/Nexus-Code`, trunk **`main`** (kod + dokumentacja razem; wywodzi się z `microsoft/vscode` tag 1.126.0 — commity: `06a222cd` rebrand+AI, `ba9eea86` wycinka czatu Copilota, `c2c949eb` graf). Praca idzie na gałęziach `feat/*` mergowanych do `main`. Modyfikacje rdzenia oznaczone `NEXUS PATCH` (grep).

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
- **Analiza zależności** — start od JS/TS (parsowanie `import`/`require`; ostatecznie własnym lekserem, nie TS Compiler API ani Tree-sitter). Architektura otwarta na kolejne języki (dziś także Python, Go, Rust, Java).
- **Widok grafu** (webview: Cytoscape.js / elkjs do layoutu) w Sidebarze.
- **Przełącznik** „Drzewo plików ↔ Graf architektury".
- **Dwukierunkowa synchronizacja:** klik w pliku → centrowanie węzła; klik w węźle → otwarcie pliku w edytorze.
- Odświeżanie grafu po każdej zmianie na dysku (watcher plików, near-real-time).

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

**Definition of Done:** komenda w języku naturalnym potrafi przefiltrować graf i wygenerować sensowny Node; AI operuje na kontekście struktury, nie tylko surowego tekstu. — ✅ **spełnione**

**Jak to zweryfikowano (E2E, nie tylko testy):**
- filtr: „show me only the nexus graph extension and what it imports" na 993 plikach zostawił 13, z etykietą wygenerowaną przez model; przy **wyłączonej Ollamie** to samo zdanie zadziałało na gramatyce literalnej
- Node'y: model znalazł trzy funkcje w pliku i nazwał je `connect`, `loadOrders`, `summarise`; zatwierdzenie zwinęło 16 widocznych linii do 6, cofnięcie przywróciło 16

**Otwarte na v2:** czat czytający graf i Node'y jako kontekst rozmowy (czwarty punkt zakresu); „Map This File into Nodes" proponuje wciąż płaski podział, bez zagnieżdżeń.

---

## Faza 6 — Dystrybucja i pełny produkt
**Cel:** Nexus Code jako produkt do pobrania i aktualizacji.

**Zakres:**
- Auto-update (własny serwer aktualizacji lub mechanizm oparty o GitHub Releases).
- Podpisywanie kodu (certyfikat code-signing — **koszt**, do zaplanowania).
- Instalatory (Windows na start; potem macOS/Linux).
- Własna galeria rozszerzeń (Open VSX) i strona dla użytkowników. README dla użytkowników: ✅ (logo, nagrania każdej funkcji, budowanie ze źródeł).
- Przenoszenie ustawień między maszynami: ✅ eksport i import profilu `.code-profile` z palety i z walkthrough „Get started” (#43). Własnego serwera Settings Sync świadomie nie ma; do synchronizacji w tle `docs/MOVING-SETUP.md` wskazuje rozszerzenie `zokugun.sync-settings` z Open VSX. Klucze API i połączenia chmurowe nie przechodzą.

**Definition of Done:** użytkownik pobiera instalator, instaluje Nexus Code, dostaje aktualizacje.

---

## Kolejność i kamień milowy MVP

**MVP = Faza 0 → 3** (buildowalny, zrebrandowany edytor + panel AI z Ollamą + działający graf).
**Faza 4 (Node-Code)** to najbardziej wyróżniająca, ale i najbardziej ryzykowna funkcja — traktujemy ją jako „MVP+1"/rdzeń wersji 1.0. Szczegóły i kryteria akceptacji: `docs/MVP.md`.

Sekwencja świadomie idzie **od najniższego ryzyka do najwyższego**: rebranding i panel AI są dobrze udeptane, graf jest średnio trudny (głównie webview + analiza), a Node-Code wymaga łatek w rdzeniu Monaco.
