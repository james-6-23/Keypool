import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const badgeVariants = cva(
  'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-2xs font-medium transition-colors',
  {
    variants: {
      variant: {
        default:
          'border-transparent bg-secondary text-secondary-foreground shadow-soft',
        outline: 'border-border/80 text-foreground',
        active:
          'border-status-active/15 bg-status-active/12 text-status-active',
        cooling:
          'border-status-cooling/15 bg-status-cooling/12 text-status-cooling',
        dead: 'border-status-dead/15 bg-status-dead/12 text-status-dead',
        disabled:
          'border-status-disabled/15 bg-status-disabled/12 text-status-disabled',
      },
    },
    defaultVariants: { variant: 'default' },
  },
);

export interface BadgeProps
  extends
    React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

// forwardRef is required: Radix's `TooltipTrigger asChild` passes a ref down.
const Badge = React.forwardRef<HTMLSpanElement, BadgeProps>(
  ({ className, variant, ...props }, ref) => (
    <span
      ref={ref}
      className={cn(badgeVariants({ variant }), className)}
      {...props}
    />
  ),
);
Badge.displayName = 'Badge';

export { Badge, badgeVariants };
