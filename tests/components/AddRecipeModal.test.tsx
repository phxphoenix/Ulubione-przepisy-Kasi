import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AddRecipeModal from '../../src/components/AddRecipeModal';
import RecipeWorkflowController from '../../src/components/RecipeWorkflowController';
import type { AddRecipeApiSuccessResponse } from '../../src/types/addRecipeApi';
import type { Recipe } from '../../src/types/recipe';
import {
  getRecipeEngineMode,
  GITHUB_CONFIG,
  RECIPE_ENGINE_MODE_STORAGE_KEY,
  setGitHubToken,
} from '../../src/utils/githubClient';
import {
  getStoredInstantRecipes,
  getStoredTrackerJob,
  OPEN_ADD_RECIPE_EVENT,
} from '../../src/utils/instantRecipes';

const MOCK_RECIPE: Recipe = {
  id: 'ciasto-marchewkowe',
  slug: 'ciasto-marchewkowe',
  title: 'Wilgotne ciasto marchewkowe',
  summary: 'Korzenne ciasto marchewkowe z kremem z serka.',
  category: 'Desery i wypieki',
  tags: ['ciasto', 'marchewka'],
  totalTimeMinutes: 65,
  servings: 12,
  difficulty: 'Łatwy',
  images: [{ url: '/images/recipes/ciasto-marchewkowe-main.jpg', isMain: true }],
  videos: [],
  ingredientGroups: [
    {
      items: [
        { name: 'Marchewka starta', amount: 300, unit: 'g' },
        { name: 'Mąka pszenna', amount: 250, unit: 'g' },
      ],
    },
  ],
  steps: [{ stepNumber: 1, instruction: 'Wymieszaj składniki i piecz 45 minut.' }],
  chefTips: [],
  sourceUrl: 'https://example.com/ciasto-marchewkowe',
  sourceDomain: 'example.com',
  originalLanguage: 'pl',
  createdAt: '2027-01-01T12:00:00.000Z',
};

const MOCK_PREVIEW_RECIPE: Recipe = {
  ...MOCK_RECIPE,
  images: [
    {
      url: 'https://raw.githubusercontent.com/phxphoenix/Ulubione-przepisy-Kasi/sha123/public/images/recipes/ciasto-marchewkowe-main.jpg',
      isMain: true,
    },
  ],
};

function createSuccessPayload(): AddRecipeApiSuccessResponse {
  return {
    recipe: MOCK_RECIPE,
    previewRecipe: MOCK_PREVIEW_RECIPE,
    commitSha: 'sha123',
    provider: 'vercel-ai-gateway',
    model: 'google/gemini-2.5-flash',
    scrapeStrategy: 'direct_jsonld',
    durationMs: 3900,
    imagesPersistedCount: 1,
    fallbackImageUsed: false,
  };
}

describe('AddRecipeModal', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('characterization tests (existing modal contracts)', () => {
    it('renders mobile FAB when closed and dialog when open, closing on Escape', () => {
      const onClose = vi.fn();
      const onOpenModal = vi.fn();

      const { rerender } = render(
        <AddRecipeModal
          isOpen={false}
          onClose={onClose}
          onOpenModal={onOpenModal}
          showMobileFab
        />
      );

      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      const fab = screen.getByRole('button', {
        name: 'Dodaj nowy przepis z linku',
      });
      fireEvent.click(fab);
      expect(onOpenModal).toHaveBeenCalledTimes(1);

      rerender(
        <AddRecipeModal
          isOpen
          onClose={onClose}
          onOpenModal={onOpenModal}
          showMobileFab
        />
      );

      expect(screen.getByRole('dialog')).toBeInTheDocument();
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('shows missing token warning and allows switching to Settings and saving token with Magic Link', async () => {
      render(<AddRecipeModal isOpen onClose={vi.fn()} />);

      expect(
        screen.getByText(/nie ma jeszcze zapisanego tokenu GitHub/i)
      ).toBeInTheDocument();

      fireEvent.click(
        screen.getByRole('button', {
          name: /Wklej token lub wygeneruj Magic Link/i,
        })
      );

      expect(
        screen.getByRole('heading', { name: /Ustawienia GitHub i Magic Link/i })
      ).toBeInTheDocument();

      const tokenInput = screen.getByLabelText('GitHub Personal Access Token');
      fireEvent.change(tokenInput, {
        target: { value: 'github_pat_test_1234567890' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Zapisz token' }));

      await waitFor(() => {
        expect(
          screen.getByText(/Token został zapisany w pamięci tego urządzenia/i)
        ).toBeInTheDocument();
      });

      expect(screen.getByText('Gotowy Magic Link')).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: /Kopiuj Magic Link na telefon/i })
      ).toBeInTheDocument();
    });

    it('validates invalid URLs (empty, missing protocol, ftp, localhost) before submitting', () => {
      setGitHubToken('github_pat_valid');
      render(<AddRecipeModal isOpen onClose={vi.fn()} />);

      const submitBtn = screen.getByRole('button', {
        name: /Wyciągnij przepis przez AI/i,
      });
      const urlInput = screen.getByLabelText('Adres URL przepisu');

      fireEvent.click(submitBtn);
      expect(screen.getByRole('alert')).toHaveTextContent(/Wklej adres URL/i);

      fireEvent.change(urlInput, {
        target: { value: 'kwestiasmaku.com/przepis' },
      });
      fireEvent.click(submitBtn);
      expect(screen.getByRole('alert')).toHaveTextContent(
        /Nieprawidłowy format/i
      );

      fireEvent.change(urlInput, {
        target: { value: 'ftp://example.com/recipe' },
      });
      fireEvent.click(submitBtn);
      expect(screen.getByRole('alert')).toHaveTextContent(
        /http:\/\/ oraz https:\/\//i
      );

      fireEvent.change(urlInput, {
        target: { value: 'https://localhost/recipe' },
      });
      fireEvent.click(submitBtn);
      expect(screen.getByRole('alert')).toHaveTextContent(
        /Podaj pełny adres strony/i
      );
    });
  });

  describe('segmented tabs, fast API flow, Paste Text mode & recovery UX', () => {
    it('switches between Z linku and Wklej tekst przepisu tabs with accessible ARIA attributes and validates text length', () => {
      setGitHubToken('github_pat_valid');
      render(<AddRecipeModal isOpen onClose={vi.fn()} />);

      const tablist = screen.getByRole('tablist', {
        name: 'Tryb dodawania przepisu',
      });
      expect(tablist).toBeInTheDocument();

      const urlTab = screen.getByRole('tab', { name: 'Z linku' });
      const textTab = screen.getByRole('tab', { name: 'Wklej tekst przepisu' });

      expect(urlTab).toHaveAttribute('aria-selected', 'true');
      expect(textTab).toHaveAttribute('aria-selected', 'false');

      fireEvent.click(textTab);
      expect(urlTab).toHaveAttribute('aria-selected', 'false');
      expect(textTab).toHaveAttribute('aria-selected', 'true');

      const textarea = screen.getByLabelText('Treść przepisu');
      expect(textarea).toBeInTheDocument();
      expect(
        screen.getByLabelText('Link źródłowy (opcjonalnie)')
      ).toBeInTheDocument();

      fireEvent.change(textarea, { target: { value: 'Za krótki tekst' } });
      fireEvent.click(
        screen.getByRole('button', { name: /Wyciągnij przepis przez AI/i })
      );
      expect(screen.getByRole('alert')).toHaveTextContent(/minimum 30 znaków/i);

      // Keyboard navigation switches back to URL tab
      fireEvent.keyDown(textTab, { key: 'ArrowLeft' });
      expect(urlTab).toHaveAttribute('aria-selected', 'true');
    });

    it('submits Paste Text mode to /api/add-recipe, saves instant preview recipe, and triggers zero GHA dispatch', async () => {
      setGitHubToken('github_pat_fast');
      const onClose = vi.fn();
      const onRecipeCreated = vi.fn();
      const onJobDispatched = vi.fn();

      const fetchMock = vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify(createSuccessPayload()), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        })
      );
      vi.stubGlobal('fetch', fetchMock);

      render(
        <AddRecipeModal
          isOpen
          onClose={onClose}
          onRecipeCreated={onRecipeCreated}
          onJobDispatched={onJobDispatched}
        />
      );

      fireEvent.click(screen.getByRole('tab', { name: 'Wklej tekst przepisu' }));

      const recipeText =
        'Składniki: 300g marchewki, 250g mąki pszennej, 3 jajka, cynamon. Wymieszaj wszystko i piecz przez 45 minut w 180 stopniach.';
      fireEvent.change(screen.getByLabelText('Treść przepisu'), {
        target: { value: recipeText },
      });
      fireEvent.change(screen.getByLabelText('Link źródłowy (opcjonalnie)'), {
        target: {
          value: 'https://example.com/ciasto-marchewkowe?fbclid=track123',
        },
      });

      fireEvent.click(
        screen.getByRole('button', { name: /Wyciągnij przepis przez AI/i })
      );

      await waitFor(() => {
        expect(onRecipeCreated).toHaveBeenCalledWith(MOCK_PREVIEW_RECIPE);
      });

      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onJobDispatched).not.toHaveBeenCalled();
      expect(getStoredTrackerJob()).toBeNull();

      const savedInstant = getStoredInstantRecipes();
      expect(savedInstant).toHaveLength(1);
      expect(savedInstant[0]?.recipe).toEqual(MOCK_PREVIEW_RECIPE);

      // Verify exactly 1 fetch call to /api/add-recipe (zero GitHub Actions dispatches)
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [calledUrl, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(calledUrl).toBe('/api/add-recipe');
      expect(JSON.parse(String(init.body))).toEqual({
        mode: 'text',
        recipeText,
        sourceUrl: 'https://example.com/ciasto-marchewkowe',
      });
    });

    it('shows inline progress banner and blocks Escape while fast API request is in flight', async () => {
      setGitHubToken('github_pat_fast');
      const onClose = vi.fn();
      const onRecipeCreated = vi.fn();

      let resolveResponse!: (value: Response) => void;
      const fetchMock = vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveResponse = resolve;
          })
      );
      vi.stubGlobal('fetch', fetchMock);

      render(
        <AddRecipeModal
          isOpen
          onClose={onClose}
          onRecipeCreated={onRecipeCreated}
        />
      );

      fireEvent.change(screen.getByLabelText('Adres URL przepisu'), {
        target: { value: 'https://example.com/ciasto-marchewkowe?utm_source=ig' },
      });
      fireEvent.click(
        screen.getByRole('button', { name: /Wyciągnij przepis przez AI/i })
      );

      expect(
        await screen.findByText(/Pobieram i przetwarzam przepis/i)
      ).toBeInTheDocument();

      // Escape key must NOT close the modal while request is in flight
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(onClose).not.toHaveBeenCalled();

      resolveResponse(
        new Response(JSON.stringify(createSuccessPayload()), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      await waitFor(() => {
        expect(onClose).toHaveBeenCalledTimes(1);
      });
      expect(onRecipeCreated).toHaveBeenCalledWith(MOCK_PREVIEW_RECIPE);
    });

    it('handles SCRAPE_BLOCKED with one-click switch to Paste Text mode pre-filling sourceUrl and focusing textarea', async () => {
      setGitHubToken('github_pat_fast');
      const blockedUrl = 'https://simplehomeedit.com/recipe/creamy-pasta/';

      const fetchMock = vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            code: 'SCRAPE_BLOCKED',
            message:
              'Ta strona blokuje automatyczne pobieranie (Cloudflare). Wklej tekst przepisu ręcznie.',
            sourceUrl: blockedUrl,
          }),
          { status: 422, headers: { 'Content-Type': 'application/json' } }
        )
      );
      vi.stubGlobal('fetch', fetchMock);

      render(<AddRecipeModal isOpen onClose={vi.fn()} />);

      fireEvent.change(screen.getByLabelText('Adres URL przepisu'), {
        target: { value: `${blockedUrl}?fbclid=xyz` },
      });
      fireEvent.click(
        screen.getByRole('button', { name: /Wyciągnij przepis przez AI/i })
      );

      const switchBtn = await screen.findByRole('button', {
        name: /Wklej tekst przepisu ręcznie/i,
      });
      expect(screen.getByRole('alert')).toHaveTextContent(/Cloudflare/i);

      fireEvent.click(switchBtn);

      expect(
        screen.getByRole('tab', { name: 'Wklej tekst przepisu' })
      ).toHaveAttribute('aria-selected', 'true');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(screen.getByLabelText('Link źródłowy (opcjonalnie)')).toHaveValue(
        blockedUrl
      );

      const textarea = screen.getByLabelText('Treść przepisu');
      await waitFor(() => {
        expect(document.activeElement).toBe(textarea);
      });
    });

    it('offers one-click GitHub Actions fallback on API outage error (502/503/network) and dispatches workflow', async () => {
      setGitHubToken('github_pat_fallback');
      const onClose = vi.fn();
      const onJobDispatched = vi.fn();

      const fetchMock = vi.fn((url: string) => {
        if (url === '/api/add-recipe') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                code: 'AI_PROVIDER_FAILED',
                message: 'Wszystkie modele AI są chwilowo niedostępne.',
                retryable: true,
              }),
              { status: 502, headers: { 'Content-Type': 'application/json' } }
            )
          );
        }
        if (url.includes('/runs?')) {
          return Promise.resolve(
            new Response(JSON.stringify({ workflow_runs: [{ id: 101 }] }), {
              status: 200,
            })
          );
        }
        if (url.includes('/contents/')) {
          return Promise.resolve(
            new Response(JSON.stringify([]), { status: 200 })
          );
        }
        if (url.includes('/dispatches')) {
          return Promise.resolve(new Response(null, { status: 204 }));
        }
        return Promise.resolve(new Response(null, { status: 404 }));
      });
      vi.stubGlobal('fetch', fetchMock);

      render(
        <AddRecipeModal
          isOpen
          onClose={onClose}
          onJobDispatched={onJobDispatched}
        />
      );

      fireEvent.change(screen.getByLabelText('Adres URL przepisu'), {
        target: { value: 'https://example.com/awaryjny-przepis' },
      });
      fireEvent.click(
        screen.getByRole('button', { name: /Wyciągnij przepis przez AI/i })
      );

      const fallbackBtn = await screen.findByRole('button', {
        name: /Uruchom w tle przez GitHub Actions \(tryb awaryjny\)/i,
      });
      fireEvent.click(fallbackBtn);

      await waitFor(() => {
        expect(onJobDispatched).toHaveBeenCalledTimes(1);
      });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(getStoredTrackerJob()).toMatchObject({
        recipeUrl: 'https://example.com/awaryjny-przepis',
        stage: 'queued',
      });
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining(
          `/actions/workflows/${GITHUB_CONFIG.workflowFile}/dispatches`
        ),
        expect.objectContaining({ method: 'POST' })
      );
    });

    it('persists Settings engine mode toggle and routes URL submission directly to GitHub Actions when enabled', async () => {
      setGitHubToken('github_pat_gha_mode');
      const onClose = vi.fn();
      const onJobDispatched = vi.fn();

      const fetchMock = vi.fn((url: string) => {
        if (url.includes('/runs?')) {
          return Promise.resolve(
            new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 })
          );
        }
        if (url.includes('/contents/')) {
          return Promise.resolve(
            new Response(JSON.stringify([]), { status: 200 })
          );
        }
        if (url.includes('/dispatches')) {
          return Promise.resolve(new Response(null, { status: 204 }));
        }
        return Promise.reject(new Error(`Unexpected URL called: ${url}`));
      });
      vi.stubGlobal('fetch', fetchMock);

      render(
        <AddRecipeModal
          isOpen
          onClose={onClose}
          onJobDispatched={onJobDispatched}
        />
      );

      // Open Settings and toggle to Awaryjny GitHub Actions
      fireEvent.click(
        screen.getByRole('button', {
          name: /Otwórz ustawienia tokenu i Magic Linka/i,
        })
      );

      const apiRadio = screen.getByRole('radio', {
        name: /Szybki Vercel API \(domyślny\)/i,
      });
      const ghaRadio = screen.getByRole('radio', {
        name: /Awaryjny GitHub Actions/i,
      });
      expect(apiRadio).toHaveAttribute('aria-checked', 'true');
      expect(ghaRadio).toHaveAttribute('aria-checked', 'false');

      fireEvent.click(ghaRadio);
      expect(ghaRadio).toHaveAttribute('aria-checked', 'true');
      expect(getRecipeEngineMode()).toBe('github_actions');
      expect(window.localStorage.getItem(RECIPE_ENGINE_MODE_STORAGE_KEY)).toBe(
        'github_actions'
      );

      // Return to form and submit URL -> must dispatch GHA directly, never call /api/add-recipe
      fireEvent.click(
        screen.getByRole('button', { name: /Wróć do dodawania przepisu/i })
      );
      fireEvent.change(screen.getByLabelText('Adres URL przepisu'), {
        target: { value: 'https://example.com/klasyczny-tryb' },
      });
      fireEvent.click(
        screen.getByRole('button', { name: /Wyciągnij przepis przez AI/i })
      );

      await waitFor(() => {
        expect(onJobDispatched).toHaveBeenCalledTimes(1);
      });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(
        fetchMock.mock.calls.some(([calledUrl]) => calledUrl === '/api/add-recipe')
      ).toBe(false);
    });
  });

  describe('RecipeWorkflowController fast-API success toast integration', () => {
    it('shows non-blocking success toast with "Otwórz przepis" button after fast API creation', async () => {
      setGitHubToken('github_pat_ctrl');
      const fetchMock = vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify(createSuccessPayload()), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        })
      );
      vi.stubGlobal('fetch', fetchMock);
      window.scrollTo = vi.fn();

      render(<RecipeWorkflowController staticSlugs={[]} />);

      // Open modal via custom event
      fireEvent(window, new CustomEvent(OPEN_ADD_RECIPE_EVENT, { detail: {} }));

      const urlInput = await screen.findByLabelText('Adres URL przepisu');
      fireEvent.change(urlInput, {
        target: { value: 'https://example.com/ciasto-marchewkowe' },
      });
      fireEvent.click(
        screen.getByRole('button', { name: /Wyciągnij przepis przez AI/i })
      );

      // Toast appears with direct button to open Instant Preview
      const openBtn = await screen.findByRole('button', {
        name: /Otwórz przepis/i,
      });
      expect(
        screen.getByText(/Dodano przepis „Wilgotne ciasto marchewkowe”!/i)
      ).toBeInTheDocument();

      fireEvent.click(openBtn);
      expect(
        await screen.findByRole('heading', {
          name: 'Wilgotne ciasto marchewkowe',
        })
      ).toBeInTheDocument();
    });
  });
});
