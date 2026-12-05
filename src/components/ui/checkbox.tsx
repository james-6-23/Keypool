import * as React from 'react';
import { Check, Minus } from 'lucide-react';
import { cn } from '@/lib/utils';

export interface CheckboxProps extends Omit<
  React.ButtonHTMLAttributes<HTMLButtonElement>,
  'onChange'
> {
  checked: boolean;
  indeterminate?: boolean;
  onCheckedChange: (checked: boolean) => void;
}

/**
 * Plain button rather than @radix-ui/react-checkbox: that package is not in
 * the pinned dependency set, and a tri-state checkbox is small enough that
 * adding a dependency for it is not worth it.
 */
const Checkbox = React.forwardRef<HTMLButtonElement, CheckboxProps>(
  (
    { className, checked, indeterminate = false, onCheckedChange, ...props },
    ref,
  ) => (
    <button
      ref={ref}
      type="button"
      role="checkbox"
      aria-checked={indeterminate ? 'mixed' : checked}
      onClick={(event) => {
        event.stopPropagation();
        onCheckedChange(!checked);
      }}
      className={cn(
        'flex h-[15px] w-[15px] shrink-0 items-center justify-center rounded-[4px] border border-input bg-card shadow-[inset_0_1px_1px_hsl(var(--foreground)/0.05)] transition-colors hover:border-primary/60 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-40 dark:border-white/[0.18] dark:bg-white/[0.05]',
        (checked || indeterminate) &&
          'border-primary bg-primary shadow-[inset_0_1px_0_hsl(0_0%_100%/0.18)] dark:border-primary dark:bg-primary',
        className,
      )}
      {...props}
    >
      {indeterminate ? (
        <Minus className="h-3 w-3 text-primary-foreground" strokeWidth={3} />
      ) : checked ? (
        <Check className="h-3 w-3 text-primary-foreground" strokeWidth={3} />
      ) : null}
    </button>
  ),
);
Checkbox.displayName = 'Checkbox';

export { Checkbox };
