import { describe, expect, it } from 'vitest';
import {
  cleanRecipeUrl,
  isTrackingQueryParam,
  TRACKING_QUERY_PARAMS,
} from '../../src/utils/urlCleaner';

describe('urlCleaner', () => {
  it('identifies known tracking parameters and case-insensitive utm_* parameters', () => {
    expect(TRACKING_QUERY_PARAMS).toContain('fbclid');
    expect(TRACKING_QUERY_PARAMS).toContain('gclid');
    expect(TRACKING_QUERY_PARAMS).toContain('igsh');
    expect(TRACKING_QUERY_PARAMS).toContain('igshid');
    expect(TRACKING_QUERY_PARAMS).toContain('si');
    expect(TRACKING_QUERY_PARAMS).toContain('ref');
    expect(TRACKING_QUERY_PARAMS).toContain('mc_cid');
    expect(TRACKING_QUERY_PARAMS).toContain('mc_eid');

    expect(isTrackingQueryParam('fbclid')).toBe(true);
    expect(isTrackingQueryParam('FBCLID')).toBe(true);
    expect(isTrackingQueryParam('utm_source')).toBe(true);
    expect(isTrackingQueryParam('UTM_CAMPAIGN')).toBe(true);
    expect(isTrackingQueryParam('igsh')).toBe(true);
    expect(isTrackingQueryParam('keep')).toBe(false);
    expect(isTrackingQueryParam('page')).toBe(false);
  });

  it('strips tracking query parameters while preserving meaningful parameters', () => {
    const result = cleanRecipeUrl(
      'https://example.com/przepis?fbclid=abc123&utm_source=ig&UTM_MEDIUM=social&igsh=xyz&gclid=999&si=111&ref=share&mc_cid=1&mc_eid=2&keep=1&servings=4'
    );

    expect(result.valid).toBe(true);
    expect(result.normalizedUrl).toBe('https://example.com/przepis?keep=1&servings=4');
    expect(result.strippedParams).toEqual(
      expect.arrayContaining([
        'fbclid',
        'utm_source',
        'UTM_MEDIUM',
        'igsh',
        'gclid',
        'si',
        'ref',
        'mc_cid',
        'mc_eid',
      ])
    );
  });

  it('removes query string completely when all parameters were tracking params', () => {
    const result = cleanRecipeUrl(
      '  https://www.kwestiasmaku.com/przepis/churros?fbclid=IwAR0123&utm_source=facebook  '
    );

    expect(result.valid).toBe(true);
    expect(result.normalizedUrl).toBe('https://www.kwestiasmaku.com/przepis/churros');
    expect(result.strippedParams).toEqual(['fbclid', 'utm_source']);
  });

  it('collapses accidentally concatenated identical duplicate URLs (with or without tracking params)', () => {
    const exactDuplicate = cleanRecipeUrl(
      'https://example.com/przepis/zupahttps://example.com/przepis/zupa'
    );
    expect(exactDuplicate.valid).toBe(true);
    expect(exactDuplicate.normalizedUrl).toBe('https://example.com/przepis/zupa');

    const trackedDuplicate = cleanRecipeUrl(
      'https://example.com/przepis/zupa?fbclid=111&keep=2https://example.com/przepis/zupa?utm_source=ig&keep=2'
    );
    expect(trackedDuplicate.valid).toBe(true);
    expect(trackedDuplicate.normalizedUrl).toBe('https://example.com/przepis/zupa?keep=2');

    const spaceSeparatedDuplicate = cleanRecipeUrl(
      'https://example.com/przepis/zupa https://example.com/przepis/zupa'
    );
    expect(spaceSeparatedDuplicate.valid).toBe(true);
    expect(spaceSeparatedDuplicate.normalizedUrl).toBe('https://example.com/przepis/zupa');
  });

  it('rejects distinct concatenated URLs', () => {
    const distinctConcat = cleanRecipeUrl(
      'https://a.example.com/przepis-1https://b.example.com/przepis-2'
    );
    expect(distinctConcat.valid).toBe(false);
    expect(distinctConcat.reason).toBe('MULTIPLE_URLS');
    expect(distinctConcat.error).toBeTruthy();

    const distinctSpaced = cleanRecipeUrl(
      'https://a.example.com/przepis-1 https://a.example.com/przepis-2'
    );
    expect(distinctSpaced.valid).toBe(false);
    expect(distinctSpaced.reason).toBe('MULTIPLE_URLS');
  });

  it('rejects empty, missing protocol, and non-HTTP(S) URLs', () => {
    expect(cleanRecipeUrl('')).toMatchObject({ valid: false, reason: 'EMPTY' });
    expect(cleanRecipeUrl('   ')).toMatchObject({ valid: false, reason: 'EMPTY' });
    expect(cleanRecipeUrl('kwestiasmaku.com/przepis')).toMatchObject({
      valid: false,
      reason: 'INVALID_FORMAT',
    });
    expect(cleanRecipeUrl('ftp://example.com/recipe')).toMatchObject({
      valid: false,
      reason: 'UNSUPPORTED_PROTOCOL',
    });
    expect(cleanRecipeUrl('javascript:alert(1)')).toMatchObject({
      valid: false,
      reason: 'UNSUPPORTED_PROTOCOL',
    });
    expect(cleanRecipeUrl('file:///etc/passwd')).toMatchObject({
      valid: false,
      reason: 'UNSUPPORTED_PROTOCOL',
    });
    expect(cleanRecipeUrl('https://localhost/recipe')).toMatchObject({
      valid: false,
      reason: 'INVALID_HOST',
    });
  });
});
