import * as React from 'react';
import * as SwitchPrimitives from '@radix-ui/react-switch';
import { cn } from '@/lib/utils';

const Switch = React.forwardRef<
  React.ElementRef<typeof SwitchPrimitives.Root>,
  React.ComponentPropsWithoutRef<typeof SwitchPrimitives.Root>
>(({ className, ...props }, ref) => (
  <SwitchPrimitives.Root
    className={cn(
      'peer inline-flex h-[20px] w-[36px] shrink-0 cursor-pointer items-center rounded-full border border-transparent shadow-[inset_0_1px_2px_hsl(0_0%_0%/0.18)] transition-all duration-200 ease-apple focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:bg-primary data-[state=checked]:shadow-[inset_0_1px_1px_hsl(0_0%_0%/0.1),0_0_10px_hsl(var(--primary)/0.35)] data-[state=unchecked]:border-border/50 data-[state=unchecked]:bg-foreground/[0.15] dark:data-[state=unchecked]:bg-white/[0.16]',
      className,
    )}
    {...props}
    ref={ref}
  >
    <SwitchPrimitives.Thumb
      className={cn(
        'pointer-events-none block h-[16px] w-[16px] rounded-full bg-white shadow-[0_1px_3px_hsl(0_0%_0%/0.32),inset_0_1px_0_hsl(0_0%_100%/0.9)] ring-0 transition-transform duration-200 ease-apple data-[state=checked]:translate-x-[17px] data-[state=unchecked]:translate-x-[1px] dark:data-[state=unchecked]:bg-white/85',
      )}
    />
  </SwitchPrimitives.Root>
));
Switch.displayName = SwitchPrimitives.Root.displayName;

export { Switch };
