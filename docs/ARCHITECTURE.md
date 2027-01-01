# Architektura aplikacji i model danych

## Przegląd architektury

Projekt łączy statycznie generowaną aplikację **Astro 5** (hostowaną równolegle na **Vercel** oraz **GitHub Pages**) z szybkim, bezserwerowym API na Vercel (**`POST /api/add-recipe`**, `maxDuration: 60s`) oraz utwardzonym zapleczem **GitHub Actions** jako awaryjnym trybem fallback. Repozytorium Git pełni jednocześnie rolę bazy danych (pliki JSON w `src/content/recipes/` oraz lokalne zdjęcia w `public/images/recipes/`).

```mermaid
flowchart LR
    U["Użytkownik (Przeglądarka / iPhone)"] -->|"1. URL lub Wklej tekst przepisu"| UI["AddRecipeModal + recipeApiClient.ts"]
    UI -->|"2. POST /api/add-recipe (Bearer PAT lub API Key)"| API["Vercel Serverless API (api/add-recipe.ts)"]
    API -->|"3a. Opcjonalny scraping (8s, pomin r.jina.ai dla JSON-LD)"| SRC["Strona źródłowa / Facebook / r.jina.ai"]
    API -->|"3b. 4-stopniowa kaskada AI (15s)"| AI["AI Gateway -> OpenRouter :free -> Groq -> Gemini"]
    API -->|"3c. Atomowy commit (JSON + obrazy)"| REPO["Repozytorium Git (main)"]
    API -->|"4. HTTP 201 (recipe + previewRecipe, ~4-8s)"| UI
    UI -->|"5. Natychmiastowy Instant Preview (localStorage)"| U
    UI -.->|"Fallback Poziomu 2 (awaria / przełącznik)"| GHA["GitHub Actions: add-recipe.yml (timeout 5 min)"]
    GHA -.->|"scripts/generate_recipe.py"| REPO
    REPO -->|"Deploy statyczny"| HOST["Vercel + GitHub Pages (dist/)"]
```

---

## Kluczowe mechanizmy frontendowe i API

### 1. Szybka ścieżka Vercel Serverless (`POST /api/add-recipe`)

Główny przepływ dodawania przepisów działa bezpośrednio z funkcji bezserwerowej Node.js (`api/add-recipe.ts`, limit `maxDuration: 60` s w `vercel.json`):

1. **Uwierzytelnianie fail-fast i bezpieczeństwo (`src/server/security.ts`)**: przed jakimkolwiek pobraniem strony czy wywołaniem AI serwer weryfikuje nagłówek `Authorization: Bearer <token>` (porównanie `RECIPE_API_KEY` przez `timingSafeEqual` lub weryfikacja PAT przez GitHub `/user` przeciw liście `ALLOWED_GITHUB_USERS` / uprawnieniom `push`), sprawdza ścisłą listę CORS (`ALLOWED_ORIGINS` + `Vary: Origin`), ogranicza rozmiar JSON-a (`64 KB`) i blokuje adresy prywatne/wewnętrzne przed SSRF (DNS + kontrola przekierowań).
2. **Czyszczenie URL i tryb wklejania tekstu (`src/utils/urlCleaner.ts`, `AddRecipeModal.tsx`)**:
   - W trybie **Z linku** czyszczone są parametry śledzące (`fbclid`, `utm_*`, `igsh`, `igshid`, `gclid` itp.) i odzyskiwane przypadkowo zdublowane adresy URL.
   - W trybie **Wklej tekst przepisu** (`mode: "text"`, 30–30 000 znaków) scraping jest całkowicie pomijany — użytkownik może wkleić skopiowany przepis ręcznie (z opcjonalnym `sourceUrl`) lub przełączyć się tu jednym kliknięciem po błędzie `422 SCRAPE_BLOCKED` (np. blokada Cloudflare).
3. **Atomowy zapis i natychmiastowy podgląd (`src/server/githubWriter.ts`, `instantRecipes.ts`)**:
   - Endpoint generuje unikalny `slug`, zapisuje plik `src/content/recipes/<slug>.json` (wraz z utrwalonymi obrazami w `public/images/recipes/` w jednym atomowym commicie Git Data API) i zwraca gotowy przepis w odpowiedzi `HTTP 201` w ok. **4–8 s**.
   - `AddRecipeModal.tsx` natychmiast wywołuje `saveInstantRecipe(previewRecipe ?? recipe)` bez odpytywania GitHub Actions co 4 sekundy. Dla zdjęć dopiero co zapisanych w repozytorium `previewRecipe` wskazuje bezpośrednio na `https://raw.githubusercontent.com/.../<commitSha>/public/images/recipes/...`, aby podgląd działał przed kolejnym wdrożeniem statycznym.

### 2. Obsługa ścieżki bazowej i dwu-celowego buildu (`astro.config.mjs`, `withBase`)

Aplikacja wspiera równolegle hosting Vercel (katalog główny `/` + funkcja serverless `api/add-recipe.ts`) oraz lustrzany build statyczny GitHub Pages (`/Ulubione-przepisy-Kasi/`):

- `astro.config.mjs` wykrywa zmienną `GITHUB_ACTIONS === 'true'` i ustawia `site: 'https://phxphoenix.github.io'` oraz `base: '/Ulubione-przepisy-Kasi'`, dzięki czemu `GITHUB_ACTIONS=true npm run build` buduje czysty statyczny katalog `dist/`.
- Funkcja `withBase(path)` w `src/utils/paths.ts` prefiksuje wszystkie wewnętrzne linki i zasoby (`import.meta.env.BASE_URL`), pozostawiając adresy zewnętrzne (`http://`, `https://`, `mailto:`, `tel:`, `//`, `#`) bez zmian.

### 3. Instant Preview, synchronizacja i awaryjny fallback GitHub Actions

- **Instant Preview (`instantRecipes.ts`)**: `RecipeCatalog.tsx` łączy statycznie zbudowane przepisy z kolekcją w `localStorage` (`kasia_instant_recipes`, limit 15 wpisów), oznaczając nowości etykietą **„Nowość – właśnie dodano!”**. Funkcja `pruneBuiltInstantRecipes` usuwa wpisy z `localStorage`, gdy przepis trafi już do statycznego buildu (z 10-minutowym oknem na wyświetlenie odznaki nowości). Analogicznie `markRecipeAsDeleted(slug)` natychmiast ukrywa kartę w przeglądarce (`kasia_deleted_recipes`), zanim workflow `delete-recipe.yml` zakończy przebudowę strony.
- **Awaryjny fallback Poziomu 2 (`add-recipe.yml` + `RecipeGenerationTracker.tsx`)**: gdy `POST /api/add-recipe` w trybie URL zawiedzie z powodu sieci, limitu czasu lub awarii dostawcy (`402`/`502`/`503`/`504`/`AI_PROVIDER_FAILED`/`AI_NOT_CONFIGURED`/`GITHUB_NOT_CONFIGURED`), modal oferuje jednoklikowe uruchomienie utwardzonego workflow `add-recipe.yml` (`timeout-minutes: 5`). W zakładce **Ustawienia** modala dostępny jest także opcjonalny przełącznik silnika (*Szybki Vercel API* [domyślny] / *Awaryjny GitHub Actions*).

### 4. Magic Link i uwierzytelnianie GitHub

`src/utils/githubClient.ts` obsługuje:

- zapisywanie i odczyt Fine-Grained PAT pod kluczem `kasia_gh_token` w `localStorage` wraz z powiadamianiem komponentów zdarzeniem `kasia:token-changed`,
- budowanie linku parującego (`buildMagicLink`) z tokenem w fragmencie hash `#token=...`,
- odczyt i natychmiastowe czyszczenie tokenu z URL przy starcie aplikacji (`consumeMagicLinkFromUrl`) za pomocą `window.history.replaceState`.

Istniejące urządzenia sparowane przez Magic Link wysyłają ten sam token jako `Authorization: Bearer <token>` do `POST /api/add-recipe` bez konieczności ponownego parowania.

---

## Model danych przepisu (`Recipe`)

Schemat jest zdefiniowany podwójnie — w TypeScript/Zod (`src/schemas/recipe.ts`) na potrzeby Astro Content Collections oraz w Pydantic (`scripts/generate_recipe.py`), aby gwarantować 100% zgodności przed zapisem do repozytorium.

| Pole | Typ | Wymagane | Opis i ograniczenia |
| --- | --- | --- | --- |
| `id` | `string` | opcjonalne | Identyfikator przepisu (zwykle równy `slug`) |
| `slug` | `string` | tak | Unikalny identyfikator URL bez polskich znaków |
| `title` | `string` | tak | Tytuł potrawy w języku polskim |
| `summary` | `string` | tak | Zwięzłe podsumowanie (1–2 zdania po polsku) |
| `category` | enum (6) | tak | `Śniadania`, `Zupy`, `Dania główne`, `Sałatki i przekąski`, `Desery i wypieki`, `Napoje i dodatki` |
| `tags` | `string[]` | domyślnie `[]` | Krótkie polskie tagi do wyszukiwania |
| `prepTimeMinutes` | `int >= 0` | opcjonalne | Czas przygotowania w minutach |
| `cookTimeMinutes` | `int >= 0` | opcjonalne | Czas obróbki cieplnej w minutach |
| `totalTimeMinutes` | `int >= 1` | tak | Całkowity czas wykonania w minutach |
| `servings` | `number > 0` | tak | Bazowa liczba porcji używana przez przelicznik |
| `difficulty` | enum (3) | tak | `Łatwy`, `Średni`, `Wymagający` |
| `images` | `RecipeImage[]` | tak (min. 1) | Lista zdjęć (`url`, opcjonalne `caption`, `isMain`) |
| `videos` | `RecipeVideo[]` | domyślnie `[]` | Lista materiałów wideo (`youtube`, `instagram`, `tiktok`, `mp4`) |
| `ingredientGroups` | `IngredientGroup[]` | tak (min. 1) | Grupy składników; każda zawiera min. 1 element z `name` i opcjonalnymi `amount`, `unit`, `notes` |
| `steps` | `RecipeStep[]` | tak (min. 1) | Kolejne kroki (`stepNumber >= 1`, `instruction`, opcjonalne `title`, `tip`, `imageUrl`) |
| `chefTips` | `string[]` | domyślnie `[]` | Dodatkowe wskazówki Szefa Kuchni |
| `sourceUrl` | `URL` | tak | Pełny adres URL źródła |
| `sourceDomain` | `string` | tak | Domena bez prefiksu `www.` |
| `originalLanguage` | `string` | tak | Kod języka źródłowego (min. 2 znaki, np. `pl`, `en`) |
| `createdAt` | `string (ISO)` | tak | Data utworzenia w formacie ISO 8601 |
