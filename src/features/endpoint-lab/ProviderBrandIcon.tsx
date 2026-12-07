import { Sparkles } from 'lucide-react';
import { BrandIcon, matchVendorIconId } from '@/components/PoolIcon';
import type { ProviderIconId } from '@/lib/tester/providerCatalog';

export function ProviderBrandIcon({
  icon,
  size = 15,
}: {
  icon: ProviderIconId;
  size?: number;
}) {
  return <BrandIcon icon={icon} size={size} />;
}

export function VendorIcon({
  vendorHint,
  baseUrl,
  size = 15,
}: {
  vendorHint: string | null;
  baseUrl: string;
  size?: number;
}) {
  const matched = matchVendorIconId(baseUrl) ?? matchVendorIconId(vendorHint);
  if (matched !== null) {
    return <BrandIcon icon={matched} size={size} />;
  }
  return <Sparkles className="h-3.5 w-3.5 text-primary" aria-hidden />;
}
