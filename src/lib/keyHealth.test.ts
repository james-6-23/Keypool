import { describe, expect, it } from 'vitest';
import { creditsHttpStatus, isUnauthorizedCreditsKey } from './keyHealth';

describe('creditsHttpStatus', () => {
  it('reads the structured HTTP prefix from a credits refresh error', () => {
    expect(
      creditsHttpStatus(
        'HTTP 401: Authentication Fails, Your api key: ****b975 is invalid',
      ),
    ).toBe(401);
    expect(creditsHttpStatus('HTTP 429: Rate limited')).toBe(429);
  });

  it('ignores free-text failures that are not an HTTP status', () => {
    expect(creditsHttpStatus('quota endpoint unavailable')).toBeNull();
    expect(
      creditsHttpStatus('could not reach the upstream: timeout'),
    ).toBeNull();
    expect(creditsHttpStatus(null)).toBeNull();
  });
});

describe('isUnauthorizedCreditsKey', () => {
  it('is true only for an explicit HTTP 401 credits error', () => {
    expect(
      isUnauthorizedCreditsKey({
        creditsError:
          'HTTP 401: Authentication Fails, Your api key: ****b975 is invalid',
      }),
    ).toBe(true);
    expect(
      isUnauthorizedCreditsKey({ creditsError: 'HTTP 402: Payment required' }),
    ).toBe(false);
    expect(
      isUnauthorizedCreditsKey({ creditsError: 'quota endpoint unavailable' }),
    ).toBe(false);
    expect(isUnauthorizedCreditsKey({ creditsError: null })).toBe(false);
  });
});
