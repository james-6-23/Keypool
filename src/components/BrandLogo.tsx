import brandLogoUrl from '@/assets/brand-logo.png';
import { cn } from '@/lib/utils';

/**
 * Full-bleed macOS Liquid Glass brand mark (AI Neural Keypool), cropped
 * directly to the squircle bounds with zero outer Dock padding so sidebar
 * and header placements stay razor-sharp at 2x/3x Retina DPI.
 */
export function BrandLogo({ className }: { className?: string }) {
  return (
    <img
      src={brandLogoUrl}
      alt="Keypool"
      draggable={false}
      className={cn(
        'select-none drop-shadow-[0_2px_6px_rgba(2,6,23,0.28)]',
        className,
      )}
    />
  );
}
