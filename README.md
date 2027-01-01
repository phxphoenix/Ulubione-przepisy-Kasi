# Ulubione przepisy Kasi

[![Testy i weryfikacja CI](https://github.com/phxphoenix/Ulubione-przepisy-Kasi/actions/workflows/ci.yml/badge.svg)](https://github.com/phxphoenix/Ulubione-przepisy-Kasi/actions/workflows/ci.yml)
[![Wdrożenie na GitHub Pages](https://github.com/phxphoenix/Ulubione-przepisy-Kasi/actions/workflows/deploy.yml/badge.svg)](https://github.com/phxphoenix/Ulubione-przepisy-Kasi/actions/workflows/deploy.yml)

**Ulubione przepisy Kasi** to statyczna aplikacja książki kucharskiej oparta o **Astro 5** i **Vercel Serverless API** (`POST /api/add-recipe`) z utwardzonym zapleczem **GitHub Actions** jako trybem awaryjnym. Na podstawie wklejonego adresu URL ze strony kulinarnej lub ręcznie wklejonego tekstu przepisu (**Wklej tekst przepisu**) backend pobiera dane, tłumaczy je na język polski, przelicza miary na system metryczny, równolegle weryfikuje multimedia i zapisuje gotowy plik JSON w repozytorium w ~4–8 sekund z natychmiastowym podglądem (**Instant Preview**).

- **Wersja produkcyjna (GitHub Pages):** https://phxphoenix.github.io/Ulubione-przepisy-Kasi/
- **Wersja Vercel:** https://ulubione-przepisy-kasi.vercel.app

---

## Najważniejsze funkcje

- **Katalog z inteligentnym wyszukiwaniem** (`RecipeCatalog.tsx`) — filtrowanie po tytule, tagach i składnikach bez rozróżniania polskich znaków diakrytycznych (np. `zurek` znajduje `Żurek`), dynamiczne liczniki dla 6 kategorii oraz sortowanie (najnowsze, najszybsze, alfabetyczne A–Z).
- **Interaktywna karta przepisu** (`RecipeDetailView.tsx`):
  - **Przelicznik porcji** (`IngredientsList.tsx`) — przyciski `+`/`-` oraz szybkie mnożniki (`0.5x`, `1x`, `2x`) z automatycznym zaokrąglaniem i polskim formatowaniem liczb.
  - **Lista zakupów i odhaczanie składników** — stan zaznaczenia zapisywany w `sessionStorage` oraz jednoklikowe kopiowanie sformatowanej listy zakupów do schowka.
  - **Tryb gotowania** (`RecipeSteps.tsx`) — zaznaczanie aktywnego i ukończonych kroków oraz blokada wygaszania ekranu (Screen Wake Lock API).
  - **Galeria zdjęć i osadzone wideo** (`RecipeGallery.tsx`, `VideoEmbeds.tsx`) — obsługa YouTube (w tym Shorts), Instagram Reels, TikTok oraz bezpośrednich plików MP4.
- **Dodawanie i usuwanie przepisów prosto z interfejsu** (`AddRecipeModal.tsx`, `DeleteRecipeModal.tsx`, `recipeApiClient.ts`, `RecipeGenerationTracker.tsx`):
  - **Szybki tryb Vercel API (`POST /api/add-recipe`, ~4–8 s)** — domyślna ścieżka bez odpytywania GitHub Actions, z czyszczeniem parametrów śledzących URL, równoległą weryfikacją zdjęć, atomowym commitem do GitHub oraz natychmiastowym **Instant Preview** w `localStorage`.
  - **Tryb „Wklej tekst przepisu”** — wklejenie skopiowanego tekstu przepisu (30–30 000 znaków) bez scrapingu strony, dostępne zarówno bezpośrednio w karcie modala, jak i jednym kliknięciem po wykryciu blokady antybotowej (`SCRAPE_BLOCKED`, np. Cloudflare).
  - **Awaryjny fallback GitHub Actions** (`add-recipe.yml`, limit `timeout-minutes: 5`) — dostępny jednym kliknięciem w razie awarii API/sieci oraz jako opcjonalny przełącznik silnika w ustawieniach modala; usuwanie przepisów nadal realizowane jest przez `delete-recipe.yml`.
- **Magic Link (parowanie urządzeń)** — generowanie linku z tokenem w fragmencie URL (`#token=...`), automatycznie zapisywanego w `localStorage` i usuwanego z paska adresu przez `history.replaceState`.

---

## Stos technologiczny

| Warstwa | Technologie |
| --- | --- |
| **Frontend & SSG** | Astro 5, React 19, TypeScript (strict), Tailwind CSS v4, Lucide Icons |
| **API Serverless (Primary)** | Vercel Functions (`api/add-recipe.ts`, `maxDuration: 60s`), `cheerio`, `zod` |
| **Walidacja danych** | Astro Content Collections (`astro/zod`), standalone `zod` (`src/server/recipeSchema.ts`), Pydantic v2 (Python) |
| **Kaskada AI (Vercel API)** | Poziom 1: Vercel AI Gateway (`google/gemini-2.5-flash`) · Poziom 2: OpenRouter `:free` · Poziom 3: Groq Cloud · Poziom 4: Direct Gemini API |
| **Fallback GitHub Actions** | Python 3.12+, BeautifulSoup4, Requests, `r.jina.ai`, `python-slugify` (`add-recipe.yml` z `timeout-minutes: 5`) |
| **Automatyzacja i hosting** | Vercel (główny host + `/api/add-recipe`), GitHub Pages (`GITHUB_ACTIONS=true`), GitHub Actions (`add-recipe.yml`, `delete-recipe.yml`, `deploy.yml`, `ci.yml`) |
| **Testy** | Vitest, React Testing Library, `jsdom`, Python `unittest` |

---

## Szybki start (lokalnie)

### Wymagania wstępne

- **Node.js** `>= 20` (zalecane `22` zgodnie z CI) i `npm`
- **Python** `>= 3.12` oraz `pip` (do uruchamiania skryptów agenta AI i testów Pythona)

### Instalacja i uruchomienie frontendu

```bash
npm install
npm run dev
```

Aplikacja będzie dostępna pod adresem `http://localhost:4321`.

### Budowanie wersji produkcyjnej

```bash
npm run build
```

Polecenie wykonuje kolejno `astro check` (kontrola typów TypeScript i plików Astro) oraz `astro build` (generowanie statycznego serwisu w katalogu `dist/`).

> **Wskazówka dla systemu Windows (PowerShell):** jeśli polityka wykonywania skryptów blokuje `npm.ps1`, używaj `npm.cmd` (np. `npm.cmd run build`, `npm.cmd test`).

---

## Konfiguracja Vercel API, GitHub Actions i tokenu z UI

### 1. Zmienne środowiskowe Vercel (`POST /api/add-recipe`)

Aby uruchomić szybką ścieżkę serverless na Vercel (**Project Settings → Environment Variables**), skonfiguruj poniższe zmienne:

| Zmienna | Wymagana | Domyślna wartość / opis |
| --- | :---: | --- |
| `AI_GATEWAY_API_KEY` | Zalecana (Poziom 1) | Klucz Vercel AI Gateway (`https://ai-gateway.vercel.sh/v1`); na wdrożeniach Vercel akceptowany jest też `VERCEL_OIDC_TOKEN`. Przy HTTP `402`/`403` następuje natychmiastowy failover bez retry (~150 ms) |
| `AI_GATEWAY_ENABLED` | Opcjonalna | `true` — ustaw `false`, aby całkowicie pominąć Poziom 1 z narzutem `0 ms` i oszczędzać kredyt AI Gateway |
| `AI_GATEWAY_MODEL` | Opcjonalna | `google/gemini-2.5-flash` |
| `OPENROUTER_API_KEY` | Opcjonalna (Poziom 2) | Klucz OpenRouter (`https://openrouter.ai/api/v1`) dla darmowych modeli `:free` |
| `OPENROUTER_MODELS` | Opcjonalna | `google/gemma-4-26b-a4b-it:free,google/gemma-3-27b-it:free,meta-llama/llama-3.3-70b-instruct:free,openrouter/free` |
| `GROQ_API_KEY` | Opcjonalna (Poziom 3) | Klucz Groq Cloud (`https://api.groq.com/openai/v1`) |
| `GROQ_MODEL` | Opcjonalna | `llama-3.3-70b-versatile` |
| `GEMINI_API_KEY` | Opcjonalna (Poziom 4) | Klucz bezpośredniego Google Gemini Developer API (`gemini-2.5-flash`) |
| `GITHUB_TOKEN` | Zalecana | Fine-Grained PAT ograniczony do `phxphoenix/Ulubione-przepisy-Kasi` z uprawnieniem `Contents: Read and write` (jeśli brak, zapis używa zweryfikowanego PAT użytkownika) |
| `JINA_API_KEY` | Opcjonalna | Wysyłany jako `Authorization: Bearer` tylko wtedy, gdy uruchamia się fallback `r.jina.ai` |
| `ALLOWED_GITHUB_USERS` | Opcjonalna | `phxphoenix` (rozdzielana przecinkami lista dozwolonych loginów GitHub dla autoryzacji PAT) |
| `RECIPE_API_KEY` | Opcjonalna | Opcjonalny współdzielony sekret API alternatywny dla GitHub PAT (porównanie `timingSafeEqual`) |
| `ALLOWED_ORIGINS` | Opcjonalna | Dodatkowe domeny CORS dopisywane do domyślnych `https://ulubione-przepisy-kasi.vercel.app,https://phxphoenix.github.io` |

*(Wymagany jest co najmniej jeden klucz AI: `AI_GATEWAY_API_KEY`, `OPENROUTER_API_KEY`, `GROQ_API_KEY` lub `GEMINI_API_KEY`.)*

### 2. Sekrety repozytorium GitHub (dla awaryjnego workflow `add-recipe.yml`)

W ustawieniach repozytorium GitHub (**Settings → Secrets and variables → Actions**) warto utrzymać darmowe klucze dla trybu awaryjnego:

- `GEMINI_API_KEY` — klucz Google Gemini Developer API (Poziom 1 w Pythonie; domyślnie `gemini-2.5-flash,gemini-2.5-flash-lite`)
- `OPENROUTER_API_KEY` — klucz OpenRouter (Poziom 2, modele `:free`)
- `GROQ_API_KEY` — klucz Groq Cloud (Poziom 3)
- `JINA_API_KEY` *(opcjonalny)* — darmowy klucz Jina Reader (`Authorization: Bearer`) dla fallbacku `r.jina.ai`

### 3. Token dostępu w przeglądarce (Fine-Grained PAT)

Aby uruchamiać dodawanie i usuwanie przepisów bezpośrednio z aplikacji webowej, utwórz na GitHubie **Fine-Grained Personal Access Token** ograniczony wyłącznie do tego repozytorium z uprawnieniami:

- **Actions:** `Read and write` (wymagane dla usuwania oraz awaryjnego trybu GitHub Actions)
- **Contents:** `Read-only` (wystarczające przy skonfigurowanym `GITHUB_TOKEN` na Vercel; `Read and write`, jeśli zapis na GitHub ma korzystać bezpośrednio z PAT użytkownika)

Token zapisujesz w oknie ustawień przycisku **Dodaj przepis**, a następnie możesz wygenerować **Magic Link**, aby wygodnie sparować telefon. Istniejące urządzenia z zapisanym tokenem działają z `POST /api/add-recipe` bez ponownego parowania.

---

## Uruchamianie testów

```bash
# Testy jednostkowe, komponentów React i integralności plików JSON przepisów
npm test

# Kontrola typów Astro + TypeScript
npm run check

# Testy jednostkowe skryptów Pythona (generate_recipe.py i delete_recipe.py)
npm run test:py
```

Więcej szczegółów znajduje się w [docs/TESTING.md](docs/TESTING.md).

---

## Struktura projektu

```text
├── .github/workflows/
│   ├── add-recipe.yml          # Awaryjny workflow AI (timeout 5 min): pobranie przepisu i commit JSON + zdjęć
│   ├── delete-recipe.yml       # Workflow bezpiecznego usuwania przepisu i osieroconych zdjęć
│   ├── deploy.yml              # Budowanie i wdrażanie Astro na GitHub Pages
│   └── ci.yml                  # Automatyczne testy Vitest, Astro check/build i Python unittest
├── api/
│   └── add-recipe.ts           # Główny endpoint Vercel Serverless POST/OPTIONS /api/add-recipe
├── docs/
│   ├── ARCHITECTURE.md         # Architektura, przepływ danych i schemat JSON przepisu
│   ├── AI_AGENT.md             # Szczegóły API serverless, scrapera, kaskady AI i fallbacku Python
│   └── TESTING.md              # Dokumentacja zestawu testów i konfiguracji CI
├── public/
│   └── images/recipes/         # Lokalne kopie zdjęć z tymczasowych CDN (np. Facebook)
├── scripts/
│   ├── generate_recipe.py      # Awaryjny agent AI w Pythonie (GitHub Actions / CLI)
│   ├── delete_recipe.py        # Skrypt bezpiecznego usuwania przepisu i czyszczenia grafik
│   ├── requirements.txt        # Zależności Pythona
│   ├── test_generate_recipe.py # Testy jednostkowe agenta AI w Pythonie
│   └── test_delete_recipe.py   # Testy jednostkowe skryptu usuwania
├── src/
│   ├── components/             # Interaktywne komponenty React (katalog, szczegóły, modale, tracker)
│   ├── constants/              # Definicje 6 kategorii i metadanych wizualnych
│   ├── content/recipes/        # Kolekcja przepisów w formacie JSON (źródło prawdy)
│   ├── layouts/                # Główny layout HTML/Astro (MainLayout.astro)
│   ├── pages/                  # Strona główna i dynamiczne trasy /przepis/[slug]
│   ├── schemas/                # Schemat Zod dla Astro Content Collections
│   ├── server/                 # Moduły backendowe API (security, scraper, aiCascade, images, githubWriter)
│   ├── types/                  # Typy TypeScript przepisu oraz kontraktu API (addRecipeApi.ts)
│   └── utils/                  # Klient API/GitHub, cleaner URL, localStorage/Instant Preview, formatery
├── tests/
│   ├── components/             # Testy komponentów React (Testing Library)
│   └── unit/                   # Testy narzędzi, schematu, modułów server/ i integralności treści
├── astro.config.mjs            # Konfiguracja Astro (automatyczne site/base dla GitHub Actions)
├── vercel.json                 # Konfiguracja Vercel Functions (maxDuration: 60s dla api/add-recipe.ts)
├── vitest.config.ts            # Konfiguracja środowiska testowego Vitest + jsdom
└── package.json
```

---

## Dokumentacja szczegółowa

- [Architektura aplikacji i model danych](docs/ARCHITECTURE.md)
- [Agent AI, scraping i obsługa multimediów](docs/AI_AGENT.md)
- [Zestaw testów i weryfikacja CI](docs/TESTING.md)
