import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const buttonVariants = cva(
  'inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-[10px] text-[13px] font-medium transition-[background-color,border-color,color,box-shadow,transform,filter] duration-150 ease-apple focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-45 active:scale-[0.975] motion-reduce:active:scale-100',
  {
    variants: {
      variant: {
        default:
          'bg-primary text-primary-foreground shadow-[inset_0_1px_0.5px_hsl(0_0%_100%/0.28),inset_0_-1px_0_hsl(211_100%_30%/0.25),0_2px_8px_-1px_hsl(var(--primary)/0.42)] hover:brightness-[1.05] disabled:bg-foreground/[0.07] disabled:text-muted-foreground/80 disabled:opacity-100 disabled:shadow-none',
        destructive:
          'bg-destructive text-destructive-foreground shadow-[inset_0_1px_0.5px_hsl(0_0%_100%/0.24),0_2px_8px_-1px_hsl(var(--destructive)/0.38)] hover:brightness-[1.05]',
        outline:
          'glass-pill text-foreground hover:brightness-[1.03] dark:hover:bg-white/[0.11]',
        secondary:
          'bg-secondary/85 text-secondary-foreground backdrop-blur-md hover:bg-secondary',
        ghost: 'hover:bg-foreground/[0.06] hover:text-foreground',
        link: 'text-primary underline-offset-4 hover:underline',
      },
      size: {
        default: 'h-8 px-3.5',
        sm: 'h-7 rounded-full px-3 text-[12px]',
        xs: 'h-6 rounded-full px-2.5 text-2xs',
        lg: 'h-9 rounded-xl px-4 text-[13px]',
        icon: 'h-7 w-7 rounded-full',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
);

export interface ButtonProps
  extends
    React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : 'button';
    return (
      <Comp
        className={cn(buttonVariants({ variant, size, className }))}
        ref={ref}
        {...props}
      />
    );
  },
);
Button.displayName = 'Button';

export { Button, buttonVariants };
