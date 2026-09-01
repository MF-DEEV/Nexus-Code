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
