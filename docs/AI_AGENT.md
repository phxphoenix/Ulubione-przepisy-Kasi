# Agent AI i automatyzacja przepisów

Za dodawanie przepisów odpowiada przede wszystkim szybki endpoint bezserwerowy **Vercel Serverless Function (`POST /api/add-recipe`)** w TypeScript (`api/add-recipe.ts` + moduły `src/server/*`), natomiast utwardzone skrypty Pythona (`scripts/generate_recipe.py` oraz `scripts/delete_recipe.py`) obsługują awaryjny tryb fallback (`add-recipe.yml`) oraz usuwanie przepisów (`delete-recipe.yml`).

---

## 1. Główna ścieżka: Vercel Serverless `POST /api/add-recipe`

Endpoint działa w środowisku Node.js na platformie Vercel (`maxDuration: 60` s w `vercel.json`) i obsługuje dwa tryby wejścia:

- **`mode: "url"`** — czyszczenie adresu z parametrów śledzących (`fbclid`, `utm_*`, `igsh`, `igshid`, `gclid` itp.) i odzyskiwanie zdublowanych wklejeń (`src/utils/urlCleaner.ts`), a następnie szybki scraping.
- **`mode: "text"` (Wklej tekst przepisu)** — całkowicie pomija pobieranie stron WWW, przyjmuje wklejony tekst przepisu (`30`–`30 000` znaków) z opcjonalnym `sourceUrl` (domyślnie `https://ulubione-przepisy-kasi.vercel.app/przepis/<slug>`, `sourceDomain: "własny przepis"`).

### Szybki scraping i automatyczne odzyskiwanie po `SCRAPE_BLOCKED` (`src/server/scraper.ts`)

1. **Bezpośrednie pobranie HTML** (`8s` timeout, limit `2 MB`, `facebookexternalhit/1.1` dla domen Facebooka) z parsowaniem `Schema.org Recipe` / `VideoObject` JSON-LD (rozwiązując `@graph` / `@id`), metadanych OpenGraph oraz treści artykułu przez `cheerio`.
2. **Warunkowe pomijanie `r.jina.ai`**: jeśli bezpośredni HTML dostarczył już poprawny JSON-LD `Recipe` lub bogaty tekst artykułu (`>= 400` znaków) i min. 1 kandydata zdjęcia, `r.jina.ai` **nie jest wywoływane w ogóle** (0 ms narzutu). Gdy bezpośrednie pobranie zawiedzie lub strona zwróci blokadę antybotową, `r.jina.ai` jest odpytywane warunkowo (`10s` timeout, z opcjonalnym `JINA_API_KEY`).
3. **Wykrywanie blokady (`422 SCRAPE_BLOCKED`)**: strony za Cloudflare lub prywatne posty zwracają ustrukturyzowany kod `SCRAPE_BLOCKED` bez wywoływania modeli AI. `AddRecipeModal.tsx` wyświetla wtedy przycisk jednoklikowego przełączenia na tryb **Wklej tekst przepisu** z zachowaniem adresu źródłowego.

### 4-stopniowa kaskada AI (`src/server/aiCascade.ts`)

| Poziom | Dostawca | Zmienna środowiskowa | Limit czasu i zachowanie |
| --- | --- | --- | --- |
| **1 (priorytet)** | Vercel AI Gateway | `AI_GATEWAY_API_KEY` (lub `VERCEL_OIDC_TOKEN`) | Domyślnie `google/gemini-2.5-flash` (`15s`). Błąd HTTP `402` (wyczerpany kredyt \$5), `403`, `429`, `5xx` lub timeout przełącza natychmiast (zero retry/sleep, ~150 ms) na Poziom 2. Opcjonalny kill-switch `AI_GATEWAY_ENABLED=false` pomija ten poziom z narzutem `0 ms`. |
| **2 (fallback 1)** | OpenRouter Free | `OPENROUTER_API_KEY` | Kaskada darmowych modeli `:free` (`OPENROUTER_MODELS`, domyślnie `google/gemma-4-26b-a4b-it:free`, `google/gemma-3-27b-it:free`, `meta-llama/llama-3.3-70b-instruct:free`, `openrouter/free`), `15s` na próbę. |
| **3 (fallback 2)** | Groq Cloud | `GROQ_API_KEY` | Szybki model tekstowy (`GROQ_MODEL`, domyślnie `llama-3.3-70b-versatile`), `12s` timeout. |
| **4 (fallback 3)** | Bezpośrednie Google Gemini API | `GEMINI_API_KEY` | `gemini-2.5-flash` (nagłówek `x-goog-api-key`, `thinkingBudget: 0`), `15s` timeout. |

### Równoległa weryfikacja zdjęć i atomowy commit (`src/server/images.ts`, `src/server/githubWriter.ts`)

- Weryfikacja maksymalnie **6** kandydatów zdjęć odbywa się **równolegle** (`Promise.allSettled`, `4s` na próbę, sprawdzenie magic bytes PNG/GIF/WebP/JPEG i wymiarów `>= 200×200` px).
- Nietrwałe obrazy CDN (`fbcdn.net`, `cdninstagram.com`, `tiktokcdn*.com` lub parametry `oe=` / `x-expires=`) są pobierane (`<= 5 MB`) i zapisywane w `public/images/recipes/<slug>-main.<ext>` w **tym samym pojedynczym atomowym commicie Git Data API** co `src/content/recipes/<slug>.json`.
- W przypadku braku zdjęć źródłowych (np. w trybie wklejania tekstu) uruchamiane jest równoległe wyszukiwanie zastępcze (**Wikipedia PageImages**, **Wikimedia Commons**, **Openverse**, budżet `5s`) z bezpiecznym fallbackiem `/favicon.svg`.

---

## 2. Tryb awaryjny GitHub Actions (`scripts/generate_recipe.py`)

Starszy potok Pythona jest zachowany jako utwardzony **fallback Poziomu 2** dla workflow `.github/workflows/add-recipe.yml` (`timeout-minutes: 5` na jobie `generate-recipe`) oraz do wywołań lokalnych:

```bash
python scripts/generate_recipe.py --url "<ADRES_URL>"
```

### Etap A i B: Dwutorowe pobieranie treści (`collect_page_data`)

1. **Krok A — bezpośredni scraping HTML (`extract_from_html`):**
   - Pobiera dokument HTML przy użyciu nagłówków przeglądarkowych (`BROWSER_HEADERS`) lub, w przypadku domen `facebook.com` / `fb.com` / `fb.watch`, nagłówka `facebookexternalhit/1.1` (`FACEBOOK_CRAWLER_HEADERS`), aby odzyskać metadane OpenGraph (`og:title`, `og:description`, `og:image`).
   - Wykrywa strony blokad antybotowych (Cloudflare *„Just a moment...”*, 403, *„verify you are human”*) poprzez `_is_challenge_or_error_text`.
2. **Krok B-HTML i B — `r.jina.ai`:**
   - Jeśli Krok A zawiódł, zwrócił blokadę albo nie dostarczył danych JSON-LD i wystarczającej ilości tekstu (< 250 znaków), skrypt pobiera wyrenderowany HTML przez `r.jina.ai` (`X-Return-Format: html`), a następnie czysty Markdown przez `https://r.jina.ai/<url>` (z krótkim mechanizmem ponowień dla błędów 429/5xx).
   - Opcjonalnie obsługuje zmienną środowiskową `JINA_API_KEY` (wysyłaną jako `Authorization: Bearer <JINA_API_KEY>`), aby uniknąć błędów `401 Unauthorized` na współdzielonych adresach IP GitHub Actions.
3. **Parsowanie strukturalne (`parse_html_document`):**
   - Wydobywa obiekty `Schema.org Recipe` i `VideoObject` z bloków `application/ld+json`, rozwiązując referencje `@id` wewnątrz `@graph`.
   - Wyciąga tekst główny z kontenerów artykułu (`article`, `main`, `.wprm-recipe-container`, `.tasty-recipes` itp.), usuwając elementy nawigacji, stopki, komentarze i banery reklamowe.
   - Normalizuje linki wideo (`normalize_video_url`) dla platform YouTube (w tym Shorts), Instagram (`p`, `reel`, `tv`), TikTok oraz bezpośrednich plików `.mp4`.

### Warstwa 0, 1 i 2: Obsługa i weryfikacja zdjęć

Agent nigdy nie zmyśla adresów URL grafik. Proces wyboru zdjęcia składa się z trzech warstw:

1. **Warstwa 0 — filtracja kandydatów (`is_valid_image_candidate`, `_verify_image_candidates`):**
   - Odrzuca pliki `.svg`, `.ico`, elementy UI mediów społecznościowych (np. `static.xx.fbcdn.net/rsrc.php`, `facebook.com/images/`, `hads-*`), awatary, ikony, logotypy i miniatury poniżej `200×200` px.
   - Wstępnie pobiera nagłówek pliku (do 64 KB) poprzez `_probe_image_url`, odczytując wymiary bez zewnętrznych zależności z nagłówków PNG, GIF, WebP oraz JPEG oraz odrzucając pliki poniżej `5000` bajtów.
2. **Warstwa 1 — utrwalanie nietrwałych CDN (`_persist_ephemeral_images`):**
   - Adresy z domen wygasających lub podpisanych czasowo (`fbcdn.net`, `cdninstagram.com`, `tiktokcdn*.com` albo parametry `oe=` / `x-expires=`) są pobierane i zapisywane lokalnie w `public/images/recipes/<slug>-main.<ext>` (lub `-step-<n>.<ext>`), a odwołania w JSON i krokach są przepisywane na ścieżki lokalne.
3. **Warstwa 2 — wyszukiwanie zastępcze (`search_fallback_images`):**
   - Gdy źródło nie zawiera żadnego poprawnego zdjęcia (np. sam tekst w poście), prompt kieruje model LLM na wygenerowanie 3–4 zapytań w polu `imageSearchQueries` (po polsku i angielsku).
   - Skrypt przeszukuje bezkluczowe, publiczne API: **Wikipedia PageImages** (`pl` i `en`), **Wikimedia Commons**, a w razie braku wyników także **Openverse**, filtrując szum (np. mapy, ikony, halloweenowe dynie) i weryfikując rozmiar obrazu.

### 3-poziomowa kaskada AI w Pythonie (`call_ai_with_fallback`)

| Poziom | Dostawca | Zmienna środowiskowa | Uwagi techniczne |
| --- | --- | --- | --- |
| **1 (priorytet)** | Google Gemini Developer API | `GEMINI_API_KEY` | Domyślna kaskada `GEMINI_MODELS` (`gemini-2.5-flash,gemini-2.5-flash-lite`), timeout HTTP `25 000 ms` (`REQUEST_TIMEOUT_GEMINI_MS`), pamięć wyczerpanych modeli, *Throttling Guard* (4.5s dla `lite`, 12.5s dla `flash`), natywny `response_schema` |
| **2 (fallback 1)** | OpenRouter Free | `OPENROUTER_API_KEY` | Modele darmowe (`google/gemma-4-26b-a4b-it:free`, `google/gemma-3-27b-it:free`, `meta-llama/llama-3.3-70b-instruct:free`, `openrouter/free`), timeout `25s`, limit tekstu artykułu 20 000 znaków |
| **3 (fallback 2)** | Groq Cloud | `GROQ_API_KEY` | Dynamiczne odkrywanie aktywnych modeli tekstowych (`_get_groq_active_models`) z filtrowaniem modeli audio/vision/guard, timeout `25s`, kompaktowy prompt (pominięcie tekstu strony, jeśli istnieje JSON-LD, lub limit 6500 znaków) |

Po wygenerowaniu `finalize_recipe` przypisuje unikalny `slug` (`generate_unique_slug`), wymusza dokładnie jedno główne zdjęcie (`isMain: true` na indeksie 0), czyści kroki i grupy składników oraz zapisuje plik `src/content/recipes/<slug>.json`.

---

## 3. Usuwanie przepisu (`scripts/delete_recipe.py`)

Workflow `.github/workflows/delete-recipe.yml` uruchamia:

```bash
python scripts/delete_recipe.py --slug "<SLUG>"
```

Skrypt zapewnia następujące zabezpieczenia:

- **Walidacja sluga (`_is_safe_slug`)** — odrzuca puste wartości, `.` / `..`, ukośniki oraz białe znaki i znaki sterujące.
- **Dopasowanie pliku (`_find_matching_recipe_files`)** — szuka pliku `<slug>.json` oraz dopasowuje pola `slug` i `id` wewnątrz istniejących plików JSON.
- **Bezpieczne czyszczenie obrazów** — usuwa z `public/images/recipes/` wyłącznie te lokalne zdjęcia powiązane z usuwanym przepisem, które **nie są** używane przez żaden inny pozostały przepis (chroni także przed path traversal poza katalog `public/images/recipes/`).
- **Ochrona katalogu w Git** — jeżeli usunięto ostatni plik `.json`, tworzy pusty plik `.gitkeep`, aby loader Astro `glob` nie zgłaszał błędu brakującego katalogu.
