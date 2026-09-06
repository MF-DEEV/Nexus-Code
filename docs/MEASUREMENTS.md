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
