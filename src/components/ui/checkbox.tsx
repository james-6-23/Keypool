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
        'flex h-4 w-4 shrink-0 items-center justify-center rounded-[5px] border border-input bg-card/50 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        (checked || indeterminate) && 'border-primary bg-primary shadow-soft',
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
