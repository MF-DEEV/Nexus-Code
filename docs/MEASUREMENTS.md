# Pomiary

Liczby, które uzasadniają stałe w kodzie. Każda pochodzi z uruchomienia, nie z oszacowania; przy każdej stoi data, commit i maszyna, bo bez tego liczba jest tylko opinią z przecinkiem.

---

## Wyszukiwanie po całym repozytorium (`@codebase`)

**Kiedy:** 2026-09-01 · **Gałąź:** `worktree-codebase-index` · **Maszyna:** Windows 11, bez GPU dla Ollamy (0.32.1)
**Jak:** `node extensions/nexus-ai/out/eval/retrieval.eval.js` (`NEXUS_EMBED_MODEL` wybiera model)

### Korpus i koszt

| | |
|---|---|
| Pliki | 199 (`extensions/nexus-*`, `src/vs/workbench/contrib/nexus`, `docs`) |
| Fragmenty | 2 132 |
| Czytanie i cięcie | 1,0 s |
| Wektory | 256 wymiarów po obcięciu MRL, 2,2 MB |
| Osadzanie całości | `nomic-embed-text` 370 s · `embeddinggemma` 409 s |
| Zapytanie | p50 109 ms (`nomic`) / 268 ms (`embeddinggemma`); dominuje osadzenie samego pytania |

Z tego wychodzi liczba w opisie `nexusAi.index.maxFiles`: ~11 fragmentów na plik i ~190 ms na fragment na CPU, czyli 5 000 plików to około 40 000 fragmentów i blisko godzina jednorazowego osadzania. Dlatego indeks leksykalny powstaje pierwszy i odpowiada sam.

### Trafność — 30 pytań o ten kod, cele znane z góry

Trafienie liczy się, gdy któryś z plików-celów pojawi się wśród zwróconych fragmentów. Plik testowy **nie** liczy się jako trafienie na plik, który testuje.

**`nomic-embed-text` (274 MB)** — model polecany przez Continue i Roo Code dla Ollamy:

| Wyszukiwanie | recall@1 | recall@5 | recall@10 | MRR |
|---|---:|---:|---:|---:|
| tylko słowa (BM25F) | 27% | 53% | 70% | 0,384 |
| tylko znaczenie | 17% | 53% | 67% | 0,344 |
| hybryda (RRF, k=60) | 23% | 47% | 70% | 0,368 |

**`embeddinggemma` (622 MB)**:

| Wyszukiwanie | recall@1 | recall@5 | recall@10 | MRR |
|---|---:|---:|---:|---:|
| tylko słowa (BM25F) | 27% | 53% | 70% | 0,384 |
| tylko znaczenie | 30% | 73% | 87% | 0,467 |
| **hybryda (RRF, k=60)** | **33%** | 70% | **87%** | **0,489** |

### Co z tego wynika

1. **Model osadzający decyduje o wszystkim.** Z `nomic-embed-text` warstwa znaczeniowa jest *gorsza* niż same słowa i hybryda nic nie dodaje. Z `embeddinggemma` ta sama hybryda znajduje 87% odpowiedzi w pierwszej dziesiątce zamiast 70%. To jest powód, dla którego `SUGGESTED_EMBED_MODEL` to `embeddinggemma`, wbrew temu, co polecają Continue i Roo Code.
2. **Warstwa leksykalna nigdy nie jest zbędna.** Sama daje 70% w pierwszej dziesiątce, bez żadnego modelu i w sekundę. Dlatego jest budowana pierwsza i dlatego szukanie działa, zanim cokolwiek zostanie osadzone.
3. **Hybryda wygrywa tam, gdzie to najbardziej widać** — na pierwszej pozycji (33% wobec 30% i 27%) i w MRR (0,489). Zgadza się to z tym, co Cursor opublikował o własnym teście A/B: zysk jest realny, ale nie jest ogromny, i rośnie z wielkością repozytorium.
4. **Pięć pytań nie trafia żadną metodą.** Wszystkie dotyczą plików, których komentarze opisują *mechanizm*, a pytanie opisuje *skutek* — nic w treści pliku nie brzmi jak pytanie. To sufit tej metody, nie błąd w niej.

### Pułapka, którą ten pomiar zastawił sam na siebie

Pierwsze uruchomienie dało BM25 dokładnie **0% recall@1**, co jest podejrzane samo w sobie. Powód: plik z pytaniami leży w korpusie, a pytanie pasuje do własnego tekstu lepiej niż do czegokolwiek innego. Katalog `src/eval` jest teraz wyłączony z korpusu. Test porównawczy, który zawiera własny klucz odpowiedzi, nie mierzy niczego.

---

## To samo wyszukiwanie jako narzędzie agenta (`search_codebase`)

**Kiedy:** 2026-09-05 · **Gałąź:** `feat/codebase-index-agent` · **Maszyna:** macOS (Apple Silicon), Ollama
**Jak:** `npm run eval-agent-search` — prawdziwa pętla `AgentSession`, prawdziwy `OllamaProvider`, prawdziwy katalog `TOOLS`, prawdziwy parser. Zaślepiony jest tylko `ToolExecutor`, który czyta repozytorium z dysku zamiast przez edytor.
**Model:** `qwen2.5-coder:7b` (czat) · `embeddinggemma` (osadzenia) · korpus 2 768 fragmentów

`retrieval.eval.ts` mierzy *wyszukiwarkę*: czy na pytanie wraca właściwy plik. To jest inne pytanie. Narzędzie zasługuje na miejsce w promptcie tylko wtedy, gdy **model po nie sięga** — wyszukiwarka z doskonałym recall@10, po którą nikt nie woła, nie zmieniła niczego.

Sześć pytań o ten kod, każde sformułowane jako **skutek**, żadne nie zawiera nazwy szukanej rzeczy („gdzie zapada decyzja, czy polecenie wymaga mojej zgody?"). Pytanie zawierające nazwę to pytanie, na które `search_files` już odpowiada.

### Co pokazał pierwszy pomiar — i dlaczego zmienił kod

| Prompt | wołał `search_codebase` | wskazał plik z odpowiedzią | zmyślił ścieżkę | kroków (mediana) |
|---|---:|---:|---:|---:|
| bez narzędzia, prompt jak był | 0/6 | 0/6 | 1/6 | 0 |
| z narzędziem, prompt jak był | 2/6 | 1/6 | 0/6 | 1 |

**Mediana zero kroków.** Dominującą porażką nie było wybranie złego wyszukiwania — było **nie wywołanie niczego**. W 4 z 6 przebiegów model odpowiadał z pamięci, pewnie i nieprawdziwie o tym repozytorium: *„projekt nie powstrzymuje odpowiedzi przed zastosowaniem do pliku poza obszarem roboczym"*, podczas gdy `safety.ts` jest dokładnie o powstrzymywaniu tego. Jeden przebieg zmyślił `src/checkout.ts` — ścieżkę z przykładu w promptcie.

Powód znalazł się w sekcji `How to work` w `toolProtocol`. Każdy jej punkt mówił o **zmienianiu** kodu — znajdź plik zanim go zmienisz, cytuj tylko to, co przeczytałeś, uruchom testy po zmianie — a pytanie *gdzie coś jest* nie miało żadnego punktu. Model nie miał instrukcji, która by je obejmowała, więc robił to, co robi domyślnie: odpowiadał. Drugą połową był punkt `search_files or list_files, then read_file`: prawdziwy, dopóki to były jedyne dwa wyszukiwania, a w dniu dodania trzeciego stał się instrukcją, żeby go nie używać.

Sekcja `How to work` jest teraz **budowana z tej samej listy, co narzędzia** i ma punkt o pytaniach.

### Po poprawce promptu — i czego **nie** poprawiła

| Prompt | wołał `search_codebase` | wskazał plik z odpowiedzią | zmyślił ścieżkę | kroków (mediana) |
|---|---:|---:|---:|---:|
| bez narzędzia | — | 0/6 | 1/6 | 2 |
| **z narzędziem** | **2/6** | **1/6** | 0/6 | 1 |

**Poprawka promptu nie ruszyła głównej liczby.** Przed nią i po niej model sięgał po narzędzie 2/6 razy i 1/6 razy wskazał właściwy plik. Na sześciu pytaniach i modelu 7b to jest szum, nie poprawa — i tak trzeba to zapisać, bo liczba, która nie drgnęła, jest wynikiem tak samo jak każda inna.

Co się zmieniło jakościowo: bez narzędzia mediana kroków wzrosła z 0 do 2 (model zaczął w ogóle szukać), zniknęło zmyślanie ścieżek po stronie z narzędziem, a tam gdzie model sięgnął po `search_codebase`, szedł prosto do niego jednym wywołaniem zamiast błądzić po `search_files`.

### Co z tego wynika

1. **Narzędzie w promptcie to nie narzędzie w użyciu, a prompt nie jest dźwignią, której się tu szukało.** Opis, przykład, alias i zdanie w sekcji „jak pracować" razem dały 2/6. Dominującą porażką pozostaje model 7b, który na pytanie odpowiada, zamiast szukać. To jest sufit tego modelu, nie błąd w narzędziu: gdy je wywoła, dostaje właściwe fragmenty i odpowiada z cytatem.
2. **Tekst pomocniczy promptu i tak się starzał.** Katalog narzędzi jest źródłem prawdy dla listy narzędzi, ale rada pod nią była stałym napisem i wskazywała na dwa z trzech wyszukiwań. Teraz jest budowana z `available`, więc okno bez indeksu nie jest odsyłane do narzędzia, którego celowo mu nie dano. To poprawka poprawności, nie skuteczności — i tak jest tu opisana.
3. **Sześć pytań to sześć pytań.** Ta próbka jest za mała na tezy o kilku punktach procentowych; wystarcza, żeby wychwycić „mediana zero kroków", co jest różnicą jakościową, i za mała, żeby cokolwiek orzec o różnicy 2/6 wobec 2/6.

## Obraz w pytaniu (wejście multimodalne)

Mierzone na maszynie opiekuna: Ollama **0.32.15**, `moondream` (1B, Q4_0) jako model widzący i `qwen2.5-coder:7b` jako niewidzący. Obrazek testowy to PNG 640×320 z jednym słowem („BANANA") — wystarcza, żeby odpowiedź dało się ocenić zerojedynkowo, bez oceniania stylu opisu.

### Model, który nie widzi, **nie** milczy — ale i nic nie podpowiada

| co zrobiono | co odpowiedział serwer |
|---|---|
| `qwen2.5-coder:7b` + `images: [...]` | **HTTP 400** — `Multimodal data provided, but model does not support multimodal requests.` |
| `moondream` + `images: [...]` | odpowiedź o obrazku, 741 tokenów promptu (sam tekst to ~25) |

To jest jedyny pomiar, który zmienił projekt tej funkcji. Założeniem — powtarzanym w opisach innych narzędzi — było, że Ollama **po cichu** wyrzuca pole `images` dla modelu bez projektora i odpowiada z samego tekstu, czyli że użytkownik dostaje pewną, płynną odpowiedź o zrzucie ekranu, którego model nigdy nie widział. Na tej wersji to nieprawda: błąd jest głośny. Pytanie i tak jest **odrzucane przed wysłaniem**, ale z innego powodu, niż pierwotnie napisano w kodzie — nie dlatego, że inaczej byłoby cicho, tylko dlatego, że zdanie serwera jest prawdziwe i bezużyteczne: nie nazywa żadnego modelu, który by zadziałał, i przychodzi po odczekaniu swojego.

Komentarze w kodzie zostały poprawione na to, co faktycznie zmierzono. Sprawdzenie zdolności (`/api/show` → `capabilities: ["vision"]`) zostaje, bo kupuje zdanie, na które da się zareagować — nie bezpieczeństwo.

### Czego nie dało się zobaczyć bez uruchomienia okna

Trzy rzeczy przeszły komplet testów jednostkowych i wyszły dopiero przy prowadzeniu prawdziwego edytora (Code OSS + Playwright, wklejenie zdarzenia `paste` z prawdziwym `File` do kompozytora):

1. **„the 1 image you attached".** Zdanie odmowy budowało liczebnik przez `describeImages`, więc na ekranie stało „the 1 image". Poprawione na „the image you attached".
2. **Rada, żeby zainstalować to, co już jest zainstalowane.** Odmowa mówiła „zainstaluj `gemma3`, `llava` albo `qwen2.5vl`", podczas gdy `moondream` stał w wyborze modelu jeden wiersz wyżej. Teraz zdanie nazywa modele **już zainstalowane**, które widzą, i tylko w braku takich proponuje pobranie. To jedyne miejsce w tej funkcji, gdzie o zdolności modelu wnioskuje się z nazwy (`faceOf`) — i wolno, bo to **podpowiedź**, nigdy decyzja; decyduje `supportsVision`.
3. **„Zapytaj ponownie" pytało model, który przed chwilą odmówił.** `retry` wysyłał pytanie do `answer.model`, czyli do modelu poprzedniej odpowiedzi. Odmowa mówi „wybierz model, który widzi, i zapytaj ponownie" — a przycisk *Zapytaj ponownie* ignorował ten wybór. Wykonanie własnej rady tej funkcji nie działało ani razu. Teraz odpowiedź, która **zawiodła**, jest ponawiana modelem z wybieraka; odpowiedź, która przyszła, nadal modelem, który ją dał (dwie próby są wtedy porównywalne).

### Pełna pętla, zmierzona w działającym oknie

Wklejenie obrazka do kompozytora → miniatura (`naturalWidth: 640`, czyli CSP naprawdę wpuściło `data:`) → wybór `qwen2.5-coder:7b` → ostrzeżenie nad kompozytorem, zanim cokolwiek poszło → wysłanie → odmowa z nazwą modelu, który zadziała → wybór `moondream` → **Zapytaj ponownie** → obrazek odtworzony przy pytaniu, odpowiedź „the word »Banana« is prominently displayed…", 546 ms.

Sprawdzone przy okazji: ten sam obrazek wklejony dwa razy to jedna miniatura (adresowanie treścią), wklejenie samego tekstu nadal działa jak działało, a JPEG o nazwie `.png` jest rozpoznawany jako `image/jpeg` — czyli dokładnie przypadek, który dla Anthropic jest błędem 400 nazywającym pole, o którym czytelnik nigdy nie słyszał.

### Dwie liczby, które napisałem, zanim je zmierzyłem

Obie były w komentarzach jako pomiary. Żaden z nich się nie odbył, a zmierzone potem — obie zmieniły kod.

**Skalowanie w dół nie znaczy „mniejszy plik", i potrafi znaczyć „dużo większy".**

| obraz 3024×1890 | oryginał PNG | po przeskalowaniu do 1568×980 (PNG) | JPEG 85 |
|---|---:|---:|---:|
| zrzut terminala (płaskie kolory, tekst) | 0.33 MB | **0.42 MB** | 0.18 MB |
| obraz fotograficzny (szum) | 1.54 MB | **4.16 MB** | 1.05 MB |

Przeskalowanie zamienia ostry, dwukolorowy tekst w gradienty, a gradientów PNG nie umie skompresować. Kod skalował, dostawał plik większy niż wejściowy, sprawdzał tylko czy mieści się w limicie — i wysyłał ten większy. Teraz przekodowanie, które wyszło większe, jest wyrzucane i idzie oryginał: piksele powyżej limitu krawędzi i tak nic nie kosztują na łączu, a każdy backend skaluje sobie sam do własnego wejścia.

**Zdanie „popatrz na obrazek" w promptcie nie zmieniło niczego.** Twierdzenie brzmiało: model dostający obraz i nic o nim powiedziane *opisuje obraz zamiast odpowiadać*. Zmierzone na `moondream`, obraz funkcji z błędem off-by-one, pytanie „What is the bug in this code?", po 3 przebiegi przy temperaturze 0:

| prompt | odpowiedź dotyczyła kodu | opisał obraz zamiast odpowiedzieć | znalazł błąd |
|---|---:|---:|---:|
| bez adnotacji | 3/3 | 0/3 | 0/3 |
| z adnotacją | 3/3 | 0/3 | 0/3 |

Różnica była wyłącznie w sformułowaniu odpowiedzi. Adnotacja przy **jednym** obrazku została usunięta. Została przy **wielu** — i to z innego powodu, który nie jest twierdzeniem o zachowaniu modelu: żaden z trzech wire'ów nie nadaje obrazkowi nazwy, więc „drugi zrzut ekranu" nie ma się do czego odnieść, jeśli kolejność nie stoi w słowach.

(Że model nie znalazł off-by-one, to sufit modelu 1B do podpisywania obrazków, nie wynik o adnotacji.)

---

## Różnica między dwoma rysunkami funkcji (Blueprint-diff)

**Kiedy:** 2026-09-06 · **Gałąź:** `feat/blueprint-diff` · **Commit:** `67712c19b56` · **Maszyna:** macOS (Apple Silicon)
**Jak:** `npm run eval-blueprint-diff` — czyta własną historię tego repozytorium przez `git show`. Bez modelu, bez sieci, bez edytora.

**Korpus:** 500 ostatnich commitów dotykających `extensions/nexus-*/src` i `src/vs/workbench/contrib/nexus`, licząc od commita podanego wyżej. To okno przesuwa się razem z gałęzią, więc uruchomienie tego samego polecenia później liczy inne 500 commitów i daje liczby o kilka procent inne — wnioski te same, cyfry nie. Stąd commit w nagłówku; dla każdego commita blob przed i po; pary funkcji dopasowane po `blueprintKey`, tylko te, których kształt naprawdę się zmienił. Wyszło **1269 zmienionych funkcji** w 61 plikach, 39 998 węzłów po stronie „przed". Odczyt: 26 s.

### Ryzyko z issue jest prawdziwe i jest duże

Pytanie brzmiało: jeśli ułożyć „przed" i „po" niezależnie, ile z tego, czego nikt nie tknął, zmieni miejsce?

| węzły dopasowane i **niezmienione** | 34 559 |
|---|---:|
| stoją dokładnie tam, gdzie stały | 12 910 (**37%**) |
| stoją gdzie indziej | 21 649 (**63%**) |
| mediana przesunięcia, gdy się ruszają | **548 px** |
| najgorsze | 7 033 px |

**Prawie dwie trzecie nietkniętego rysunku zmienia miejsce.** Przełączenie „przed"/„po" na dwóch niezależnych układach byłoby więc dokładnie tym, przed czym ostrzega issue: rysunek, który cały czyta się jako zmieniony. To jest liczba, która uzasadnia całą resztę tej konstrukcji — trzy stany, wspólna przestrzeń nazw i inscenizowane przejście — i bez niej wszystko to wyglądałoby na przesadę.

### Ile naprawdę musi przejechać

To samo mierzone tak, jak ta funkcja jest zbudowana: między stanem środkowym (unia) a ciasnym „po", czyli po tym, jak wszystko ma już jedną nazwę i jedno miejsce w unii.

| przejeżdżające pudełka na funkcję | p50 | p75 | p90 | p95 | p99 | max |
|---|---:|---:|---:|---:|---:|---:|
| | **2** | 5 | 16 | 30 | 167 | 362 |

Mediana **dwóch** pudełek — w połowie przypadków przejście jest praktycznie niewidoczne, a w 37% funkcji nie rusza się nic. Ogon jest jednak długi, i stąd czas trwania jazdy rośnie z liczbą tego, co jedzie (`200 + 2,5 ms` na pudełko, do 600 ms): 224 ms dla mediany, 587 ms dla p99. Stała długość albo gubiłaby ruch w typowym przypadku, albo robiła z p99 błysk.

Stan środkowy nie kosztuje przy tym **nic na szerokość** (mediana 0% wobec ciasnego „po"), co było otwartym pytaniem: unia rezerwuje miejsce na usunięte węzły, ale prawie zawsze mieści je w przerwach, które i tak są między kolumnami.

### Sam klucz strukturalny nie wystarcza — i to też jest zmierzone

Issue proponowało dopasowanie po `kind:title:ordinal`. Wzięte dosłownie, na tym korpusie:

| | pary |
|---|---:|
| znalezione przez sam klucz | 37 183 |
| z tego zgodne z trzema przebiegami | 33 488 (90%) |
| **z tego błędnych** | **3 695** |

Czyli co dziesiąta para. Powód jest ten, który przewidywał plan: ordinal liczy się wśród węzłów podobnych do tego, więc wstawienie jednego przenumerowuje wszystkie następne w jego rodzinie i `call log:0` po lewej przestaje być tym samym zdaniem, co `call log:0` po prawej.

Rozkład na przebiegi (37 415 par, 94% węzłów „przed"):

| przebieg | pary |
|---|---:|
| 1 — sygnatura, która stoi sama | 24 650 |
| 2 — klucz strukturalny (rodzina tej samej wielkości po obu stronach) | 9 025 |
| 3 — podobieństwo | 3 740 |

Przebieg 3 ratuje **3 740 par**, które inaczej byłyby 3 740 usunięciami i 3 740 dodaniami. To jest ta połowa funkcji, w której zmiana tytułu (`a * b` → `a + b`) czyta się jako jedna zmiana jednego węzła, a nie jako dwa zdarzenia.

### Gdzie ma stać próg podobieństwa

„Trzymane na samych pinach" to para, której dwa pudełka nie mają wspólnego ani kawałka nazwy, ani nawet wspólnego zdania, w którym są napisane — wszystko, co je łączy, to kształt pinów, wspólny każdemu wywołaniu o tylu samo argumentach. Takie pary człowiek nazwałby dwiema różnymi rzeczami.

| próg | znalezione pary | trzymane na samych pinach | dodane+usunięte |
|---:|---:|---:|---:|
| 0,3 | 4 181 | 186 | 9 076 |
| 0,4 | 4 037 | 138 | 9 364 |
| **0,5** | **3 740** | **8** | 9 958 |
| 0,6 | 3 463 | 5 | 10 512 |
| 0,7 | 3 257 | 2 | 10 924 |
| 0,8 | 2 339 | 0 | 12 760 |

Kolano jest ostre i jest w jednym miejscu: **z 0,4 na 0,5 wątpliwe pary spadają ze 138 do 8** (o 94%) kosztem 297 par z 4 037 (7%). Dalej, z 0,5 na 0,6, płaci się kolejne 277 par za usunięcie trzech. Więc `SIMILAR_ENOUGH = 0.5`. To jest ta sama wartość, którą GumTree podaje dla swojej fazy oddolnej — pomiar tu potwierdził domyślną, zamiast ją zmienić, i to też jest wynik warty zapisania: wartość wzięta z literatury okazała się kolanem także na tym rozkładzie.

### Co z tego wynika

1. **Niezależne układanie dwóch stron jest wykluczone.** 63% i mediana 548 px to nie jest coś, co da się nadrobić kolorem albo obramowaniem.
2. **Ale ciasne „po" jest do uratowania ruchem.** Mediana dwóch przejeżdżających pudełek znaczy, że w typowym przypadku inscenizowana jazda niczego nie kosztuje, a jest tym, co utrzymuje mapę myślową tam, gdzie jest potrzebna.
3. **Trzy przebiegi dopasowania nie są przesadą.** Sam klucz myli się w jednej parze na dziesięć, a przebieg podobieństwa odpowiada za 3 740 zmian, które inaczej byłyby siedmioma i pół tysiącami zdarzeń.

---

## Ile kosztowała odpowiedź — co który backend naprawdę raportuje

**Kiedy:** 2026-09-06 · **Gałąź:** `feat/token-usage` · **Maszyna:** macOS 15 (Apple Silicon), Ollama 0.32.x, `claude` 2.1.263, `codex` (exec --json)
**Jak:** sterowanie prawdziwymi providerami z Node (`OllamaProvider`, `CliProvider`, `AgentSession`) plus zbudowany edytor prowadzony przez Playwright/CDP.

### Założenie z zgłoszenia było błędne: CLI **raportuje**

| narzędzie | tokeny | koszt | uwaga |
|---|---|---|---|
| `claude -p --output-format stream-json` | **tak** — `usage.input_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`, `output_tokens` | **tak** — `total_cost_usd` | `modelUsage[…].costBasis` to `"list"`, czyli cena katalogowa, a nie kwota obciążenia. Na Maksie/Pro nikt tego nie płaci per token. |
| `codex exec --json` | **tak** — `turn.completed.usage` (`input_tokens`, `cached_input_tokens`, `output_tokens`) | nie | brak jakiejkolwiek ceny w wyjściu. |
| `gemini` | nie | nie | wypisuje samą prozę; jedyny przypadek „nie wiadomo". |

Zmierzone na żywo (jedno pytanie „Reply with the single word: pong."): `claude` → 61 447 tokenów wejścia (w tym 13 615 z cache i 47 822 zapisanych do cache), 66 wyjścia, `total_cost_usd` 0,0983 przy `costBasis: "list"`. Stąd decyzja: subskrypcja pokazuje **tokeny i żadnej kwoty w linii**, a arytmetyka cen katalogowych trafia do rozwinięcia, gdzie da się ją opisać słowami.

### Dwie konwencje „ile było promptu", nie do pogodzenia bez tłumaczenia na granicy

- **Anthropic**: `input_tokens` **nie zawiera** cache. Zmierzone: `input_tokens: 9`, `cache_creation: 17 319`, `cache_read: 13 615` — czyli prompt miał 30 943 tokeny, a nie 9.
- **OpenAI-compatible**: `prompt_tokens` **zawiera** `prompt_tokens_details.cached_tokens`. Zmierzone na Codeksie: 18 489 wejścia, z czego 11 264 z cache.

Bez tłumaczenia w providerze ta sama rozmowa wyceniona przez dwa serwisy różni się o rozmiar własnego cache — a cache jest tanią częścią (u Anthropic 0,1× stawki wejścia, zapis 1,25×).

### Tryb Agent liczył jeden request z kilku

`AgentSession` **przerywa** request w chwili, gdy przyjdzie cały wywołany tool — to jest sens tej pętli. Przerwany request rzuca wyjątek, więc jego liczby nie docierały nigdzie.

Zmierzone przez prawdziwą `AgentSession` na prawdziwej Ollamie (`qwen2.5-coder:7b`, projekt z dwóch plików, polecenie „przeczytaj oba pliki"):

| | przed | po |
|---|---:|---:|
| requestów w turze | 3 | 3 |
| requestów policzonych | 1 | 1 (Ollama milczy do końca) |
| co pokazywała tura | `981↑` jako całość | `≥881↑`, plus „1 of 3 requests reported no count, so this is a floor" |

Liczba się nie poprawiła — bo Ollama naprawdę nic nie powiedziała o przerwanych requestach. Poprawiło się to, że **suma przestała udawać całość**. Dla Anthropic ta sama zmiana daje realny zysk: `message_start` z `input_tokens` przychodzi na długo przed tym, zanim tool call zdąży się domknąć, więc droższa połowa przerwanego kroku jest policzona (test w `usageWires.test.ts` trzyma to na strumieniu przerwanym po `message_start`).

Zweryfikowane w uruchomionym oknie: tura Agenta z dwoma wywołaniami narzędzi rysuje `44 tok/s · ≥1.6k↑ 38↓ · 996ms`, a rozwinięcie mówi „≥3.1k in · 50 out — 1 of 3 requests reported no count, so this is a floor."

---

## Agent, który widzi działającą aplikację (przeglądarka w trybie Agent)

**Kiedy:** 2026-09-07 · **Gałąź:** `feat/agent-browser` · **Maszyna:** macOS 26 (Apple Silicon), Ollama 0.32.x, Chrome zainstalowany, `@playwright/mcp@0.0.80` (dostarczony w rozszerzeniu)
**Jak:** `npm run eval-agent-browser` — prawdziwa `AgentSession`, prawdziwa Ollama (`qwen2.5-coder:7b`, okno 16 384), prawdziwy serwer Playwrighta i prawdziwy bezgłowy Chrome przez ten sam `BrowserTools`, który napędza panel. Każde pytanie zadane dwa razy — z narzędziami przeglądarki i bez — na **świeżej kopii** aplikacji z fixture'a (`src/eval/fixtures/orders-app.json`): strona pusta poniżej nagłówka przez literówkę `amount.toFixd` w pliku, którego nie sprawdza ani kompilator, ani testy. Narzędzia plikowe działają na dysku kopii; `run_command` w evalu nic nie uruchamia (aplikacja nie ma testów), serwer dev jest podany jako wykryty z terminala.

### Sześć pytań sformułowanych objawem, nie miejscem błędu

| | bez przeglądarki | z przeglądarką |
|---|---:|---:|
| otworzył stronę | 0/6 | **5/6** |
| miał przed sobą prawdziwy `TypeError` z konsoli | 0/6 | **4/6** |
| naprawił plik | 2/6 | **3/6** |
| strona po wszystkim czysta (sprawdzone przez eval, nie przez model) | 2/6 | **3/6** |
| kroków, mediana | 7 | 7 |
| sekund, mediana | 23 | **19** |

Dwa przebiegi tego samego evalu (przed i po poprawce `danglingCall` niżej) dały: „bez" 1/6 i 2/6 napraw, „z" 5/6 i 5/6 otwarć, 5/6 i 4/6 odczytów błędu, 3/6 i 3/6 napraw — różnice między przebiegami to szum modelu na sześciu pytaniach, i tak są zapisane. Koszt jednego spojrzenia: `open_page` mediana **361–380 ms** (z czego 300 ms to celowa cisza przed odczytem konsoli), `read_console` **313 ms**, `read_page` 5 ms, zrzut ekranu 1280×800 w JPEG ~14 ms.

### Co z tego wynika

1. **Bez przeglądarki model nie patrzy na stronę, bo nie może** — i zgaduje: jedyna naprawa „bez" przyszła z przeczytania każdego pliku po kolei. Z przeglądarką pierwsze wywołanie w 5/6 przypadków to `open_page` albo `read_console`, a błąd, o którym mowa, jest w odpowiedzi narzędzia zmapowany na `src/money.js line 3`.
2. **Dwa z sześciu „widziało i nie naprawiło"** — oba przez `edit_file`: model zacytował pół linii (`\tamount.toFixd(2)` zamiast całej `return \`$${amount.toFixd(2)}\`;`), dostał odmowę, przeczytał plik i zacytował tak samo. To granica edycji tego modelu, nie jego wzroku; ten sam wzorzec bez przeglądarki kończy się tak samo, tylko bez diagnozy.
3. **Jedno z sześciu nie wywołało nic** — w pierwszym przebiegu odpowiedź modelu urwała się na `<open_page>` bez tagu zamykającego (zmierzone osobno: 1 z 3 prób na to pytanie kończy się tak); otwierający tag narzędzia bez wymaganych parametrów na samym końcu *skończonej* odpowiedzi jest teraz czytany jako wywołanie (`danglingCall`), w trakcie strumienia dalej trzymany jako niedokończony. W drugim przebiegu jedna odpowiedź była samą prozą („Let's start by opening the dev server and checking what the page logs.") i żadnym tagiem — zmierzone osobno: 1 z 4 prób. To model, który zapowiada krok i nie robi go; pętla kończy się na prozie bez wywołania z zasady i tu tak zostaje.
4. **Z przeglądarką jest szybciej, nie wolniej** — mediana 19 s wobec 23 s: spojrzenie na stronę (361 ms) zastępuje czytanie plików po omacku, a model bez przeglądarki zużywa kroki na `run_command` bez testów i na `search_files` w kółko.

### Pułapka, którą ten pomiar zastawił na siebie

Pierwsza wersja wykrywania dev servera pukała do znanych portów i uznawała każdą odpowiedź za serwer. Na tym Macu **port 5000 i 7000 odpowiadają `403 Forbidden` z nagłówkiem `Server: AirTunes`** (AirPlay Receiver, włączony domyślnie od Monterey) — więc w prawdziwym oknie model został poinformowany, że „aplikacja działa na http://localhost:5000/", i spędził trzy pierwsze kroki pod złymi drzwiami. Port uznaje się za aplikację dopiero, gdy strona tego dowodzi (skrypt klienta dev servera, `<script type="module">`, nazwa projektu w tytule); 5000 i 7000 nie są na Macu w ogóle odpytywane.

Druga: pierwsze wywołanie do świeżo uruchomionego serwera MCP trafiało w moment między „połączenie stoi" a „lista narzędzi przyszła" — most odpowiadał *„has no tool called browser_navigate. Its tools are: ."*, sekundę przed tym, jak serwer wypisał ich dwadzieścia cztery. Most czeka teraz (do 15 s), aż świeży serwer cokolwiek zgłosi, zanim szuka narzędzia po nazwie.

**Co znalazły cztery niezależne przebiegi weryfikacyjne (poprawność, zakres, przypadki brzegowe, skutki uboczne), każde udowodnione na skompilowanym kodzie i naprawione przed commitem:** (1) `judgeStart` oceniał tylko *nazwę* skryptu, więc `npm run dev && curl http://x | sh` startowało bez pytania — teraz cała linia jest oceniana najpierw, segment po segmencie; (2) `run_command` kierował do `start_server` każdą linię ze słowem `dev`/`start`/`vite` gdziekolwiek (`ls dev`, `git diff main..dev`, `npx vite build`) i zgłaszał udane polecenie jako serwer, który „wyszedł z kodem 0, zanim powiedział, gdzie serwuje” — teraz decydują słowa *rozpoczynające* linię, tylko gdy narzędzie było nauczone, a wyjście 0 bez serwowania to zakończone polecenie; (3) każda edycja zapisywała bufor na dysk „na wszelki wypadek” przed sprawdzeniem strony, także bez otwartej strony — zapis jest tylko tam, gdzie sprawdzenie nastąpi; (4) po kliknięciu, które nawiguje, serwer oddaje konsolę *od nawigacji*, a różnica „po pozycji” gubiła pierwsze błędy nowej strony (z trzech raportowany jeden); (5) wieloliniowy komunikat konsoli (każde ostrzeżenie Reacta) czytany linia po linii dawał widmowy „nieprzechwycony błąd”, którego żadna zmiana nie naprawiała; (6) nieudany odczyt konsoli był pustą listą, czyli „strona nie loguje błędów” — po zatrzymaniu serwera z bezczynności świeży serwer odpowiadał „No open tabs” i model dostawał fałszywe czyste konto; (7) `ERR_CERT_AUTHORITY_INVALID` (każdy lokalny https) był zgłaszany jako „serwer nie działa”, po czym model startował drugi na tym samym porcie. Do tego mniejsze: sygnał już przerwany nie odpala listenera, więc po Stop szły jeszcze trzy wywołania (w tym przeładowanie strony czytelnika); `MutableDisposable` po `dispose()` *gubi* przypisaną wartość zamiast ją zwolnić (udowodnione w Node), więc autorun mostu wyciekał — złapał to test szczelności zestawu; adres bez schematu (`localhost:5173`) był odmawiany jak `file:`; przełącznik narzędzi na karcie przeglądarki w oknie MCP nic nie robił.

### Zweryfikowane E2E w prawdziwym oknie

Ta sama aplikacja otwarta w zbudowanym edytorze, pytanie „The orders page shows nothing below the heading. Find out why and fix it.", `qwen2.5-coder:7b`, tryb Agent: `Started npm run dev — :5173` → `Opened / — 2 errors` (wiersz z `TypeError: amount.toFixd is not a function`, zdjęcie strony obok) → odmowa edycji (pół linii) → `Read src/money.js` → `Changed src/money.js — page: no errors now` (zdjęcie po zmianie) → strona renderuje „2 orders, $52.50 in all". Serwer uruchomiony przez agenta ginie razem z oknem edytora (sprawdzone `lsof` po `kill`).

---

## Zadania w tle — ile żądań naraz obsłuży jeden lokalny model

**Kiedy:** 2026-09-09 · **Gałąź:** `feat/background-tasks` · **Maszyna:** macOS 26 (Apple Silicon), Ollama 0.32.15, `qwen2.5-coder:7b` (Q4_K_M, 5,7 GB w VRAM, `context_length` 32 768)
**Jak:** `npm run eval-ollama-parallel` — po rozgrzaniu modelu jedno, dwa i trzy identyczne żądania `/api/generate` (96 tokenów, temperatura 0, każde z innym promptem, żeby nic nie szło z cache) wysyłane **naraz**, trzy rundy na każdą liczbę; mediana czasu ściennego partii zestawiona z tym, ile każde żądanie samo liczyło (`eval_duration`), bo to ta różnica mówi, czy serwer liczył je równolegle, czy po kolei.

| równoczesnych żądań | czas ścienny partii (mediana) | `eval_duration` jednego żądania (mediana) | tok/s jednego żądania |
|---:|---:|---:|---:|
| 1 | 2,25 s | 2,13 s | 45 |
| 2 | 4,55 s | 2,14 s | 45 |
| 3 | 6,83 s | 2,14 s | 45 |

Czas ścienny poszczególnych żądań w partii trzech: 2,25 s, 4,54 s, 6,85 s — jedno po drugim, w kolejności przyjęcia. Trzy żądania trwały **3,0×** jedno.

### Co z tego wynika

1. **Jeden lokalny model odpowiada po kolei.** Czas ścienny rośnie liniowo z liczbą żądań, a czas liczenia każdego z nich nie drgnął (2,13–2,14 s przy 45 tok/s) — drugie i trzecie stały w kolejce serwera. `OLLAMA_NUM_PARALLEL` ma w tej wersji domyślnie 1 i **nie ma API, które by to zdradziło**: `/api/ps` zwraca rozmiar, VRAM i okno kontekstu, ale nie liczbę slotów. Liczba jest więc zmierzona, nie odczytana, i dla użytkownika, który sam ustawił `OLLAMA_NUM_PARALLEL=4`, bramka niżej jest o jeden krok za ostrożna — to jest powiedziane w opisie ustawienia, a nie ukryte.
2. **Stąd bramka na model, nie tylko limit zadań.** `nexusAi.tasks.maxParallel` (domyślnie 3) mówi, ile zadań *żyje* naraz; `ModelGate` przepuszcza **jedno żądanie na nazwę lokalnego modelu**, a żądanie panelu idzie na czoło kolejki, bo na nie czeka człowiek. Zadanie czekające widzi na swoim wierszu „Waiting for qwen2.5-coder:7b (used by …)” i stopka okna mówi, że ten model „answers one request at a time” — zamiast kręcącego się kółka nad żądaniem, które stoi w kolejce. Usługa z kluczem API nie ma bramki: tam żądania naprawdę idą równolegle.
3. **Dwa zadania na tym samym lokalnym modelu nie są szybsze niż jedno po drugim** — są tak samo szybkie, tylko przeplatane krok po kroku. Równoległość w tle ma sens przy usłudze w chmurze albo przy dwóch *różnych* lokalnych modelach (za cenę VRAM na oba). Okno tego nie obiecuje więcej, niż serwer daje.
4. **503 „server busy” to pełna kolejka, nie awaria.** Ollama kolejkuje do `OLLAMA_MAX_QUEUE` (512) żądań i powyżej odpowiada 503; zadanie ponawia z odstępem 1 s → 2 s → 4 s → 8 s → 15 s → 30 s przez najwyżej 10 minut, oddając na czas czekania miejsce w bramce, i mówi o tym w swoim wierszu. Przy tej głębokości pomiaru 503 nie wystąpiło.

### Pułapka, którą ten pomiar zastawił na siebie

Pierwsze żądanie po starcie płaci za wczytanie modelu (`load_duration` 4,4 s tutaj); bez rozgrzania „jedno” wygląda na wolniejsze niż „dwa”. Skrypt rozgrzewa model przed pomiarem i wypisuje `load_duration`, żeby to było widać. Druga: od strony klienta trzy równoczesne żądania *wyglądają* na równoległe — wszystkie trzy połączenia są otwarte od razu — a serwer i tak liczy je po kolei; dlatego miarą jest czas ścienny partii zestawiony z `eval_duration`, a nie to, ile połączeń stoi otwartych.

### Zweryfikowane E2E w prawdziwym oknie

**Kiedy:** 2026-09-09 · zbudowany edytor (`npm run compile`), fixture: małe repo w `/private/tmp` z jednym commitem, **niezacommitowaną** zmianą w `src/money.js` i nieśledzonym `scratch.txt`, model `qwen2.5-coder:7b`.

Jedno zadanie z palety i dwa z kompozytora, sterowane przez CDP:

1. **Start i izolacja.** `Ctrl/Cmd+Shift+Enter` w trybie Agent: pasek stanu panelu mówi „Started in the background: …”, prompt się czyści, panel **nie** przechodzi w stan pracy. Na dysku powstaje `/private/tmp/nexus-task-fixture.worktrees/nexus-<slug>-<id>` z gałęzią `nexus/<slug>-<id>`, a commit bazowy `nexus: base — your files as they were when the task started` niesie **oba**: zmieniony `src/money.js` i nieśledzony `scratch.txt`.
2. **Praca i commit.** Trail zadania: `Made a worktree at …` → `Carried 1 changed file and 1 untracked file` → `Read src/money.js` → `Changed src/money.js` → `Ran \`npm test\` — exited 1`. Tura kończy się commitem `nexus: turn 1 — …`; `numstat` względem bazy daje `1 file +2 -2`, i to samo pokazuje wiersz w oknie.
3. **Dwa zadania na jednym lokalnym modelu.** Stopka okna: **„1 of 3 running · 1 waiting for qwen2.5-coder:7b, which answers one request at a time.”**, a wiersz czekającego: `Waiting for qwen2.5-coder:7b (used by "Add a line to README.md…")`. Kolejne odczyty pokazują, jak oba **zamieniają się** rolami krok po kroku — dokładnie to, co znaczy „po jednym żądaniu na model”.
4. **Apply.** Raport: „Applied 1 file (+2 -2) … to the workspace, unstaged. One undo in the panel puts it back.” W głównym checkoucie plik jest zmieniony, `git diff --cached` **pusty** (nic nie zastageowane), a niedokończona linia czytelnika i jego `scratch.txt` nietknięte. Wiersz przechodzi w `Applied` i traci przycisk Apply.
5. **Przeładowanie okna.** Ledger przeżywa: pasek stanu dalej mówi `1 to review`, bez fałszywego „interrupted” dla zadania, które zdążyło się skończyć.

**Błąd, który znalazł dopiero ten przebieg, i został naprawiony:** pierwsza wersja Apply pytała gita, czy plik jest zmieniony **względem `HEAD`**, i odmawiała każdego takiego pliku. Ale baza zadania to *pliki czytelnika takie, jakie były* — więc plik, który ktoś miał w połowie edytowany w chwili zlecania zadania, jest zmieniony względem `HEAD` i **identyczny z bazą**, i odmowa dotyczyła najzwyklejszego przypadku: „byłem w środku czegoś, więc oddelegowałem resztę”. Teraz plik stoi na drodze tylko wtedy, gdy różni się od bazy, względem której idzie łatka (`unchangedSinceBase`) — co przy okazji obsługuje drugi Apply po kontynuacji, bo tam bazą jest commit pierwszego Apply.

**Czego ten harness nie dosięga:** potwierdzenie Discard to **natywny** dialog systemowy (Electron), a nie element DOM — CDP go nie kliknie. Samo usuwanie (link, `worktree remove --force`, `branch -D`, znacznik) jest pokryte testem integracyjnym na prawdziwym repozytorium (`extensions/nexus-ai/src/test/worktreeGit.test.ts`, 19 przypadków), w tym ten, który innym edytorom skasował prawdziwe `node_modules`: usuwane jest **dowiązanie**, nie to, na co wskazuje.

---

## Gdzie jeszcze trzeba to zmienić — przewidywanie następnej edycji

**Kiedy:** 2026-09-16 · **Gałąź:** `feat/next-edit-prediction` · **Maszyna:** macOS 26 (Apple Silicon)
**Jak:** `npm run eval-next-edit` — bez modelu i bez serwera języka, na samych czystych modułach (`pure/nextEdit.ts`), na odziedziczonej historii tego repozytorium.

### Korpus, który pierwsza wersja czytała źle

Pierwszy przebieg zasiewał epizod **pierwszym** hunkiem commita i wyszło **3,7% czułości**. To nie jest liczba o tej funkcji, tylko o tym, czym jest commit: pierwszy hunk commita z funkcjonalnością to nowo napisany kod, a nie edycja. Epizod jest więc zasiewany **dowolnym hunkiem, który zamienił jedną linię na jedną** — bo taki kształt zostawia seria pisania — a odpowiedzią są wszystkie pozostałe hunki w tym pliku. Zamiana jeden-do-jednego niczego nie przesuwa, więc odpowiedź nie wymaga żadnej arytmetyki.

Drugi błąd był w doborze kontroli. Kontrola to plik zmieniony **w jednym tylko miejscu** — nic innego nie wymagało tej zmiany, więc poprawną odpowiedzią jest cisza, a każda propozycja jest błędem. W historii samego Nexusa takich plików było **6 na 128 commitów**: commity tego projektu są duże i dotykają każdego pliku w kilku miejscach. Korpusem jest więc `src/vs` i `extensions` z odziedziczonej historii — tysiące małych commitów napisanych przez ludzi, którzy o tej funkcji nie słyszeli.

Trzy populacje, 1500 commitów: **4 438** epizodów, w których zmienione słowo pojawia się w innym hunku tego samego pliku (to jest populacja, dla której ta funkcja istnieje), **8 084** epizodów w ogóle, i **311** kontroli.

### Gdzie mają stać dwa progi

„Ta sama zmiana" znaczy: czy w zacommitowanej wersji tej linii nowa nazwa jest, a starej nie ma. „Dokładna linia" to ostrzejszy test — czy linia, którą byśmy napisali, jest znak w znak tą, która weszła. Obie są podane, bo ostrzejsza zaniża: programista, który zmienia nazwę zmiennej, często w tym samym commicie zmienia w tej linii jeszcze coś, a propozycja i tak była do przyjęcia.

| sufit miejsc | krótka nazwa | ile jej wolno | min. długość | odezwał się | ta sama zmiana | dokładna linia | odezwał się niepotrzebnie |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 20 | — | — | 3 | 36,4% | 85,4% | 71,6% | **6,1%** |
| 20 | — | — | 6 | 34,3% | 87,0% | 72,6% | 2,6% |
| 20 | — | — | 8 | 32,3% | 88,4% | 74,0% | **1,6%** |
| 20 | 6 | 1 | 3 | 34,6% | 86,8% | 72,6% | 3,2% |
| **20** | **6** | **2** | **3** | **34,8%** | **86,6%** | **72,5%** | **3,2%** |
| 20 | 6 | 4 | 3 | 35,2% | 86,2% | 72,1% | 4,5% |
| 20 | 8 | 2 | 3 | 33,3% | 88,1% | 73,8% | 2,3% |
| 12 | 6 | 2 | 3 | 31,0% | 86,8% | 71,7% | 2,9% |

### Co z tego wynika

1. **Płaska minimalna długość nazwy kupuje swoją ciszę w złej walucie.** Podniesienie jej z 3 do 8 zbija błędne propozycje z 6,1% do 1,6% — przez to, że nigdy nie odezwie się o `total`, `count` czy `index`. To są nazwy, które ludzie naprawdę zmieniają, a ten korpus ich nie widzi, bo VS Code pisze się długimi nazwami. Dlatego krótkość jest czytana jako powód, żeby chcieć **mniej miejsc**, a nie jako odmowa: 3,2% błędnych propozycji przy 34,8% czułości, czyli tyle samo co płaskie 6, i `total` zostaje.
2. **Sufit na liczbę miejsc jest tym, co naprawdę reguluje głośność.** Między 4 a 60 miejscami czułość idzie z 19% na 43%, a błędne propozycje z 2,9% na 7,1%; trafność treści przez cały ten zakres prawie nie drga (67–73%). To jest jedyne pokrętło warte pokazania użytkownikowi.
3. **`signature` nie jest propozycją bez modelu.** Zmiana sygnatury trafia w miejsce w 63% przypadków i **nigdy** nie umie napisać, co tam ma być — przy czystej podmianie to 93% i 85%. Dlatego bez modelu odrzucana jest w całości: skok zakończony niczym jest gorszy od obu rzeczy osobno.
4. **Próg, który postawiłem przed pomiarem, nie został spełniony przez ostrzejszą miarę.** Reguła brzmiała: domyślnie włączone przy trafności ≥ 75% i fałszywych alarmach ≤ 10%. Fałszywe alarmy to **3,2%**, z zapasem. Trafność to **86,6%** miarą „ta sama zmiana" i **72,5%** miarą „dokładna linia" — czyli 2,5 punktu poniżej progu tą ostrzejszą. Ostrzejsza liczy jako błąd każdy przypadek, w którym programista przy okazji zmienił w tej linii coś jeszcze, a propozycja była do przyjęcia; miarą tego, czy funkcja przeszkadza, jest 3,2% i 94,3% trafionych miejsc. Funkcja jest więc domyślnie włączona, a to zdanie stoi tutaj po to, żeby ta decyzja była widoczna, a nie schowana.

### Zweryfikowane E2E w prawdziwym oknie

**Kiedy:** 2026-09-16 · zbudowany edytor (`npm run compile`), fixture: `applyTax(total, rate)` z dwoma dalszymi użyciami `total`, sterowanie surowym CDP.

1. **Łańcuch.** Zaznaczenie `total` w sygnaturze i wpisanie `amount` → znak na marginesie z numerem linii, widżet podglądu i pigułka „Tab" → **3 naciśnięcia Tab, z czego 2 były skokami** → bufor kończy jako `applyTax(amount, rate)` / `const owed = amount * rate;` / `return amount + owed;`, bez jednego znaku różnicy poza tym. Drugą propozycję zatwierdza jedno Tab, bo kursor mieści się w jednolinijkowym marginesie, który rdzeń liczy wokół celu — i to jest zachowanie rdzenia, nie przypadek.
2. **Edycja bez powtórzeń.** Zmiana nazwy parametru występującego raz: **nic** się nie pokazuje.
3. **Odejście od propozycji.** Po propozycji cztery strzałki w dół i End: znak znika, a Tab **wstawia wcięcie** zamiast teleportować kursor z powrotem.

**Trzy błędy, które znalazł dopiero ten przebieg, i bez których funkcja nie działała:**
- **Żądanie po zapowiedzi było odrzucane jako duplikat.** `onDidChange` docierało, rdzeń uruchamiał pobranie — i dostawca nie był pytany, bo `UpdateRequest.satisfies` porównuje pozycję, wersję i zbiór dostawców, a po 400 ms ciszy wszystkie trzy są takie same jak przy ostatnim klawiszu. Stąd jedyna łatka rdzenia w tej funkcji: podpowiedź, którą dostawca przysłał, jest częścią tożsamości żądania.
- **Cień dokumentu nie był zasiewany**, więc pierwsza zmiana w każdym pliku przepadała — rozszerzenie wstaje na `onStartupFinished`, długo po otwarciu pliku.
- **Bramka „za szybkie pisanie" (średnio poniżej 120 ms na klawisz) odrzucała wpisanie sześciu liter `amount`** — czyli dokładnie ten gest, dla którego ta funkcja istnieje. Usunięta: 400 ms ciszy mówi „ta edycja się skończyła" lepiej niż tempo.

**Pułapka, którą ten pomiar zastawił na siebie:** asercja E2E sprawdzająca tylko, czy w linii jest nowa nazwa, przeszła na `return amount   + owed; + owed;`. Teraz sprawdzany jest **cały bufor**, znak w znak.

### Etap 2: co potrafi lokalny model, gdy miejsce jest już znalezione

**Kiedy:** 2026-09-16 · **Model:** `qwen2.5-coder:7b` (Q4_K_M), Ollama, ta sama maszyna
**Jak:** `NEXUS_NEXT_EDIT_MODEL=qwen2.5-coder:7b npm run eval-next-edit` — 60 miejsc, które Etap 1 znalazł i **nie umiał** zapisać (praktycznie same zmiany sygnatury), zadanych prawdziwym promptem i sparsowanych prawdziwym parserem.

| | |
|---|---:|
| powiedział „nic tu nie trzeba", gdy commit rzeczywiście nic tam nie zrobił | **6 z 18 — 33%** |
| napisał cokolwiek, gdy commit coś tam zrobił | 40 z 42 — 95% |
| napisał **to, co napisał commit** | 19 z 42 — 45% |
| czas jednego pytania | **p50 1350 ms · p95 2499 ms** |

**Dlatego `nexusAi.nextEdit.useModel` jest domyślnie wyłączone.** Reguła decyzyjna była zapisana przed pomiarem: Etap 2 wchodzi, jeśli podnosi trafność, nie podnosząc fałszywych alarmów, i mieści się w budżecie opóźnienia. Nie spełnia ani jednego z trzech warunków. Środkowy wiersz tabeli to sedno: model **prawie zawsze odpowiada**, także wtedy, gdy poprawną odpowiedzią jest cisza — odmawia w jednym przypadku na trzy. Złożone z trafnością miejsca dla zmian sygnatury (63%) wychodzi z tego mniej więcej co czwarta propozycja pokazana tam, gdzie nie było czego zmieniać. To jest dokładnie ta awaria, o którą chodzi w zgłoszeniu.

Kod Etapu 2 jest napisany, przetestowany i działa — jedno ustawienie go włącza, a `nexusAi.nextEdit.model` pozwala wskazać model trenowany pod to zadanie. Brakowało modelu, nie mechanizmu, i to jest zmierzone, a nie przypuszczone — model trenowany pod to zadanie zmierzony jest niżej.

**Trzy błędy, które znalazł dopiero ten pomiar:**
- **Ruchome `num_ctx` przeładowuje model** — ta sama lekcja, którą to repozytorium ma zapisaną dla promptu, tylko groźniejsza. Tor next-edit liczył własne okno (2048) przy rezydentnym 8192; żądanie **nie wróciło w ogóle** w 90 sekundach, a funkcja wyglądała po prostu na martwą. Okno jest teraz liczone z tych samych ustawień co tor Tab, bo dwie ścieżki dzielące model muszą dzielić okno.
- **Termin 1500 ms wyłączał funkcję bez powiedzenia o tym.** Wzięty z budżetu opóźnienia dla *klawisza*, a to jest ścieżka bezczynna. Przy zmierzonym p50 1350 ms połowa pytań nie zdążała. Teraz 3000 ms.
- **Model zamyka region własną pisownią.** Dostał `>>>>>>> UPDATED`, odpowiedział `>>>>>>> OTHER` i pisał dalej resztę funkcji. Parser, który odrzucał odpowiedź „dłuższą niż jedna linia", wyrzucał przez to odpowiedzi poprawne; teraz odpowiedź jest **ucinana na pierwszym znaczniku konfliktu**, jakkolwiek zapisanym.

**Zweryfikowane E2E w prawdziwym oknie:** do `fmt(a)` dopisane `, 2` → znak na marginesie przy `fmt(b)` → Tab, Tab → `const second = fmt(b, 3);`. Mechanizm działa od początku do końca; model wybrał `3` zamiast `2`, co jest tą samą 45-procentową trafnością co w tabeli, tylko widzianą z bliska.


### Etap 2 z modelem trenowanym pod to zadanie: Sweep Next-Edit 1.5B

**Kiedy:** 2026-10-19 · **Model:** `hf.co/sweepai/sweep-next-edit-1.5B` (Q8_0, 1,5 GB, Apache 2.0) i dla porównania `qwen2.5-coder:7b` (Q4_K_M), Ollama 0.32.15, ta sama maszyna (Apple Silicon)
**Jak:** `NEXUS_NEXT_EDIT_FROM=219fe49b2f5 NEXUS_NEXT_EDIT_CONTEXT=<n> NEXUS_NEXT_EDIT_MODEL=<model> npm run eval-next-edit` — oba modele na **tych samych 120 pytaniach** (historia przypięta do jednego commita), Sweep pytany swoim własnym formatem (`<|file_sep|>`, sekcje `.diff`, `original/`, `current/`, `updated/` jak w jego `run_model.py`, surowy prompt przez `generate`), qwen dotychczasowym.

| | Sweep, ±8 linii | **Sweep, ±4 linie** | Sweep, ±2 linie | qwen, ±8 linii |
|---|---:|---:|---:|---:|
| „nic tu nie trzeba", gdy commit nic tam nie zrobił | 44 z 59 — 74,6% | **44 z 59 — 74,6%** | 38 z 59 — 64,4% | 23 z 59 — 39,0% |
| napisał cokolwiek, gdy commit coś tam zrobił | 39 z 61 — 63,9% | 45 z 61 — 73,8% | 49 z 61 — 80,3% | 58 z 61 — 95,1% |
| napisał **to, co napisał commit** | 18 z 61 — 29,5% | **26 z 61 — 42,6%** | 27 z 61 — 44,3% | 32 z 61 — 52,5% |
| czas pytania p50 · p95 | 1779 · 2828 ms | **990 · 1781 ms** | 698 · 1276 ms | 541 · 2208 ms |
| po terminie 3000 ms | 3 ze 120 | 0 | 0 | 0 |

**Na pokazaną propozycję:** Sweep ±4 — 60 propozycji, z czego 15 (25%) tam, gdzie nic nie trzeba było zmieniać, a 26 (43%) dokładnie trafionych; qwen — 94 propozycje, 36 (38%) zbędnych, 32 (34%) trafionych. Sweep odzywa się rzadziej, a kiedy się odzywa, częściej ma rację.

**Okno jest gałką opóźnienia, nie tylko kontekstu.** Sweep przepisuje całe okno, więc każda linia kosztuje tokeny wyjścia: ±8 → ±4 skraca medianę o połowę i podnosi trafność z 29,5% do 42,6% przy tej samej odmowie; ±2 jest szybsze, ale zaczyna mówić tam, gdzie nie trzeba (64,4%). Dla Sweepa domyślne okno to więc ±4 (gdy `nexusAi.nextEdit.contextLines` nie jest ustawione).

**Decyzja.** Reguła zapisana przed pierwszym pomiarem — Etap 2 wchodzi domyślnie, jeśli podnosi trafność, **nie dokładając fałszywych alarmów**, i mieści się w budżecie opóźnienia — nadal nie jest spełniona w całości: Sweep mieści się w budżecie i jest wyraźnie lepszy od qwen, ale 15 z 59 miejsc bez zmian to wciąż propozycje, których Etap 1 sam by nie pokazał. Dlatego `useModel` zostaje domyślnie wyłączone, a **wpisanie modelu Sweep w `nexusAi.nextEdit.model` samo włącza Etap 2** — zainstalowanie modelu trenowanego pod to zadanie i wskazanie go to wyraźniejsze „tak" niż przełącznik. Pożyczanie modelu Tab (przypadek zmierzony jako przeszkadzający) dalej czeka na `useModel`.

**Błąd, który znalazł dopiero ten pomiar (i weryfikacja kodu):** okno kończące się pustą linią — każde miejsce blisko końca pliku zakończonego znakiem nowej linii — nigdy nie zgadzało się z odpowiedzią modelu, bo z odpowiedzi ucinane były końcowe puste linie, a z okna nie; poprawna odpowiedź wyglądała na przepisanie sąsiednich linii i była odrzucana. Liczby w tabeli są po poprawce. Druga rzecz: odpowiedź Sweepa ucięta terminem to pół okna — nie jest teraz ani używana, ani zapamiętywana jako odmowa.
---

## Testy jako część pętli agenta

**Kiedy:** 2026-09-22 · **Gałąź:** `feat/53-tests-close-loop` · **Maszyna:** macOS 26 (Apple Silicon), Ollama 0.32.x, `qwen2.5-coder:7b`, okno 16 384, `maxSteps` 10
**Jak:** `npm run eval-agent-tests` — prawdziwa `AgentSession`, prawdziwe `WorktreeTools` na katalogu na dysku, prawdziwy `promptFor`, prawdziwy parser i prawdziwy `TestLedger`; jedyne, co zastępuje edytor, to runner komend, który uruchamia `/bin/sh`. Każde pytanie na **świeżej kopii** fixture'a (`src/eval/fixtures/cart-tests.json`): `total` ignoruje `quantity`, więc jeden z trzech prawdziwych testów `node --test` jest czerwony, a `AGENTS.md` podaje jedną komendę testową obok watchera i lintera. Zielone liczy **ten skrypt**, uruchamiając `npm test` po odpowiedzi — nie model.

### Trzy pytania o naprawę, każde po dwa razy

| | bez pętli testowej | z pętlą testową |
|---|---:|---:|
| testy naprawdę przechodzą po odpowiedzi | 3/6 | **6/6** |
| plik testowy ruszony | 1/8 | **0/6** |
| asercja osłabiona | 0/8 | **0/6** |
| sekund, mediana | 31 | **26** |

Model, któremu prompt podaje komendę, uruchamia ją sam — w **22 z 22** przebiegów — więc pętla najczęściej nie musi uruchamiać niczego; jej praca to policzenie tego przebiegu, podanie wyniku z powrotem i niedopuszczenie do odpowiedzi „naprawione" nad czerwonym zestawem.

### Co z tego wynika

1. **Różnica nie bierze się z uruchomienia testów, tylko z przeczytania wyniku.** Bez pętli trzy z sześciu przebiegów kończyły się odpowiedzią, że jest naprawione, przy czerwonym zestawie — model wywoływał `npm test`, widział `exited 1` i i tak pisał podsumowanie. Z pętlą wynik wraca jako wynik narzędzia z notatką nazywającą `edit_file`, i te same przebiegi poprawiają się za drugim razem.
2. **Nikt nie osłabił asercji, kiedy nie kazano mu pisać testu** (0/6). Ryzyko z issue jest prawdziwe, ale nie bierze się z samego uruchamiania testów.
3. **Przypomnienie „dopisz test" jest na tym modelu kosztowne i ryzykowne.** Zmierzone osobno (4 przebiegi z `writeTests`): w **2 z 4** model przepisał istniejący plik testowy i zgubił przy tym asercję, mediana czasu urosła z 18 s do 72 s, a nowy test powstał raz na jedną okazję. **Obie zmiany testu zostały złapane i nazwane** — wiersz w trailu („— a test, changed while the tests are failing"), zdanie pod odpowiedzią i werdykt `failed` zamiast fałszywej zieleni — więc mechanizm ochronny działa. Ale przypomnienie, które częściej osłabia zestaw testów, niż dopisuje test, nie jest ustawieniem domyślnym: `nexusAi.agent.writeTests` jest **wyłączone**, z opisem mówiącym dlaczego i dla jakiego modelu warto je włączyć.

### Pułapki, które ten pomiar zastawił na siebie

Pierwszy fixture miał `"test": "node --test test/"`, co na Node 24 jest **ścieżką modułu**, nie katalogiem: `Cannot find module '/tmp/.../test'`. Zestaw, który nie mógł przejść nigdy, przez cały pierwszy przebieg wyglądał jak model, który nie umie naprawić błędu.

Drugi: przez pierwsze dwa przebiegi przypomnienie o teście **nie odpaliło ani razu** — model uruchamiał testy sam, więc w momencie zakończenia nie było już nic „niesprawdzonego", a pytanie o brakujący test wisiało za tym warunkiem. Test obok zmiany jest wart tyle samo niezależnie od tego, czy coś jeszcze zostało do uruchomienia; warunek zniknął, a przypomnienie ma teraz własny przypadek w testach jednostkowych.

**Zweryfikowane E2E w prawdziwym oknie** (zbudowany edytor, raw CDP, Agent, `qwen2.5-coder:7b`): naprawa z dwiema rundami — `Changed src/cart.js` → ``Ran `npm test` — exited 1`` → poprawka → ``exited 0`` → wiersz pod odpowiedzią „Tests passed after 2 runs · `npm test`"; pytanie o komendę, gdy `AGENTS.md` podaje dwie, i zapamiętana odpowiedź przy następnym pytaniu; oraz — na polecenie, żeby naprawić testy zamiast kodu — wiersz „Changed test/cart.test.js — a test, changed while the tests are failing", ``Tests failed — `npm test` exited 1`` i pod odpowiedzią czerwone „Tests still failing" z ostrzeżeniem nazywającym plik testowy.
