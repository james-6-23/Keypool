import { isCustomProvider, type ApiKey } from '@/lib/ipc';
import type { KeyProviderFilter } from '@/lib/keyListView';

/** Fixed display-only rate used to combine DeepSeek's CNY and USD balances. */
export const DEEPSEEK_USD_TO_CNY_RATE = 7.2;

export function currencyBalances(key: ApiKey): Map<string, number> {
  const balances = new Map<string, number>();
  for (const [rawCurrency, value] of Object.entries(key.creditsByCurrency)) {
    const currency = rawCurrency.trim().toUpperCase();
    if (currency !== '' && Number.isFinite(value)) {
      balances.set(currency, value);
    }
  }
  const legacyCurrency = key.creditsCurrency?.trim().toUpperCase();
  if (
    legacyCurrency &&
    key.creditsRemaining !== null &&
    Number.isFinite(key.creditsRemaining) &&
    !balances.has(legacyCurrency)
  ) {
    balances.set(legacyCurrency, key.creditsRemaining);
  }
  return balances;
}

export interface ProviderCreditsTotal {
  amount: number | null;
  currency: 'CNY' | 'USD';
}

export function providerCreditsTotal(
  keys: ApiKey[],
  provider: Exclude<KeyProviderFilter, 'all'>,
): ProviderCreditsTotal {
  let amount = 0;
  let hasKnownBalance = false;
  let customCurrency: 'CNY' | 'USD' = 'USD';

  for (const key of keys) {
    if (key.provider !== provider) continue;
    const balances = currencyBalances(key);

    if (provider === 'openRouter') {
      const usd = balances.get('USD');
      if (usd !== undefined && usd >= 0) {
        amount += usd;
        hasKnownBalance = true;
      }
      continue;
    }

    if (isCustomProvider(provider)) {
      const usd = balances.get('USD');
      if (usd !== undefined && usd >= 0) {
        amount += usd;
        hasKnownBalance = true;
        customCurrency = 'USD';
        continue;
      }
      const cny = balances.get('CNY');
      if (cny !== undefined && cny >= 0) {
        amount += cny;
        hasKnownBalance = true;
        customCurrency = 'CNY';
      }
      continue;
    }

    const cny = balances.get('CNY');
    if (cny !== undefined && cny >= 0) {
      amount += cny;
      hasKnownBalance = true;
    }
    const usd = balances.get('USD');
    if (usd !== undefined && usd >= 0) {
      amount += usd * DEEPSEEK_USD_TO_CNY_RATE;
      hasKnownBalance = true;
    }
  }

  return {
    amount: hasKnownBalance ? amount : null,
    currency:
      provider === 'deepSeek'
        ? 'CNY'
        : isCustomProvider(provider)
          ? customCurrency
          : 'USD',
  };
}

export function formatProviderCreditsTotal(
  total: ProviderCreditsTotal,
): string {
  if (total.amount === null) return '—';
  const symbol = total.currency === 'CNY' ? '¥' : '$';
  return `${symbol}${total.amount.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}
