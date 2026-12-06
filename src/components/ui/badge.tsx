import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const badgeVariants = cva(
  'inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-[3px] text-[11px] font-medium leading-none transition-colors',
  {
    variants: {
      variant: {
        default: 'bg-secondary/80 text-secondary-foreground border border-border/40',
        outline: 'border border-[hsl(var(--glass-border-strong))] text-foreground',
        active: 'bg-status-active/14 text-status-active border border-status-active/20',
        cooling: 'bg-status-cooling/14 text-status-cooling border border-status-cooling/20',
        dead: 'bg-status-dead/14 text-status-dead border border-status-dead/20',
        disabled: 'bg-status-disabled/14 text-status-disabled border border-status-disabled/20',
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
