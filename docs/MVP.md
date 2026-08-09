# Nexus Code — Definicja MVP

> MVP = najmniejsza wersja, która **udowadnia sens produktu** i daje realną wartość, a nie „wszystko naraz". Reszta wizji jest w `docs/ROADMAP.md`.

## Cel MVP (jednym zdaniem)

Zrebrandowany, buildowalny edytor **Nexus Code** na Windows, w którym działa **panel AI na lokalnych modelach (Ollama)** oraz **graf architektury zsynchronizowany z drzewem plików** — w pełni offline i bez telemetrii.

## Zakres MVP

Odpowiada **Fazom 0–3** z roadmapy.

### ✅ W MVP
1. **Fundament + rebranding** (Faza 0–1)
   - Edytor buduje się i uruchamia na Windows 10/11 x64.
   - Marka „Nexus Code": nazwa, ikony, telemetria off, rozszerzenia z Open VSX.
   - Powstaje instalator `.exe`.
2. **Panel AI + Ollama** (Faza 2)
   - Wykrywanie Ollamy i lokalnych modeli.
   - „Zainstaluj model" (jedno kliknięcie → `ollama pull` w tle, z postępem).
   - Czat ze streamingiem w prawym panelu; wybór modelu; kontekst aktywnego pliku/zaznaczenia.
3. **Graf architektury** (Faza 3)
   - Analiza zależności JS/TS (`import`/`require`).
   - Przełącznik Drzewo ↔ Graf w Sidebarze.
   - Dwukierunkowa synchronizacja drzewo ↔ graf ↔ edytor.

### 🚫 Poza MVP (świadomie odłożone)
- **Node-Code** (Faza 4) — najbardziej ryzykowna, wymaga łatek w rdzeniu Monaco. Cel: wersja 1.0 („MVP+1"), nie MVP.
- **Głęboka integracja AI ↔ graf/Node** (Faza 5) — AI generujące/filtrujące Nody.
- Multiplatforma (macOS/Linux), auto-update, code-signing (Faza 6).
- Analiza zależności dla języków innych niż JS/TS.
- Skanowanie „luźnych" plików `.gguf` po dysku (tylko modele zarządzane przez Ollamę/LM Studio).

## Kryteria akceptacji MVP (Definition of Done)

MVP jest gotowe, gdy **wszystkie** poniższe są prawdziwe na czystym Windowsie (stan: 2026-08-09):

- [x] `npm install && npm run compile` przechodzi bez błędów; dev build startuje.
- [ ] Powstaje instalator; po instalacji aplikacja uruchamia się jako **„Nexus Code"** z własną ikoną. *(jedyny otwarty punkt MVP — build instalatora uruchomiony, niedokończony/niezweryfikowany)*
- [x] Brak wysyłania telemetrii. *(product.json bez aiConfig/endpointów + wycięty voiceWsUrl; pełna weryfikacja ruchu sieciowego — przy release'ie)*
- [x] Rozszerzenia instalują się z Open VSX. *(zweryfikowane: Error Lens v3.28.0)*
- [x] Przy działającej Ollamie panel AI pokazuje listę lokalnych modeli.
- [x] Przy braku Ollamy panel pokazuje czytelną instrukcję zamiast błędu.
- [x] „Zainstaluj model" pobiera wybrany model z widocznym postępem i po zakończeniu model jest na liście. *(zweryfikowane: qwen2.5-coder:1.5b z panelu)*
- [x] Można przeprowadzić rozmowę z modelem ze streamingiem odpowiedzi — offline.
- [x] Do promptu trafia kontekst zaznaczonego kodu / aktywnego pliku.
- [x] Dla przykładowego projektu JS/TS graf pokazuje realne zależności między plikami. *(zweryfikowane na extensions/nexus-ai: 5 plików, 4 zależności)*
- [x] Przełącznik Drzewo ↔ Graf działa. *(zweryfikowane E2E na zakładkach w Sidebarze: klik przełącza widoki wyłącznie, zwijanie do ikon przy wąskim pasku)*
- [x] Klik pliku w drzewie centruje węzeł na grafie; klik węzła otwiera plik w edytorze.

## Ryzyka MVP i jak je tniemy

| Ryzyko | Mitigacja |
|---|---|
| Build VS Code na Windows bywa oporny (native modules, VS Build Tools) | Faza 0 osobno, na początku, zanim cokolwiek dopisujemy |
| Utrzymanie forka przy aktualizacjach upstreamu | Funkcje jako built-in extensions/webview; łatki w core minimalne i odizolowane |
| Wydajność analizy grafu na dużych repo | Start od JS/TS; analiza inkrementalna po zapisie; ewentualnie limit głębokości |
| Różnorodność modeli w Ollamie (rozmiary, RAM/VRAM) | Wykrywanie + jasne komunikaty; rekomendowane modele na start |
| Node-Code przecieka do MVP i blokuje wydanie | Twardo poza MVP — dopiero po walidacji reszty |

## Po MVP
Kolejny kamień milowy to **Node-Code** (Faza 4) → następnie **integracja AI ze strukturą** (Faza 5) → **dystrybucja** (Faza 6). Szczegóły: `docs/ROADMAP.md`.
