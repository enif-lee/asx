import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const buttonVariants = cva(
  'inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        default:
          'bg-primary text-primary-foreground shadow-[0_0.5px_1.5px_rgba(0,0,0,0.2),inset_0_0.5px_0_rgba(255,255,255,0.25)] hover:brightness-105 active:brightness-95',
        destructive:
          'bg-destructive text-white shadow-[0_0.5px_1.5px_rgba(0,0,0,0.2),inset_0_0.5px_0_rgba(255,255,255,0.2)] hover:brightness-105 active:brightness-95',
        outline:
          'border border-input bg-control text-foreground shadow-[0_0.5px_1px_rgba(0,0,0,0.08),inset_0_0.5px_0_rgba(255,255,255,0.08)] hover:bg-secondary/60 active:opacity-80',
        secondary:
          'bg-secondary text-secondary-foreground shadow-[0_0.5px_1px_rgba(0,0,0,0.05)] hover:bg-secondary/80 active:opacity-85',
        ghost: 'hover:bg-secondary active:opacity-80',
        link: 'text-primary underline-offset-4 hover:underline',
      },
      size: {
        default: 'h-9 px-4 py-2',
        sm: 'h-8 rounded-md px-3 text-xs',
        xs: 'h-[22px] gap-1.5 rounded-[5px] px-2.5 text-[11px] [&_svg]:size-3',
        lg: 'h-10 rounded-md px-8',
        icon: 'size-9',
        'icon-xs': 'size-6 [&_svg]:size-3.5',
      },
    },
    defaultVariants: { variant: 'default', size: 'default' },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : 'button';
    return <Comp className={cn(buttonVariants({ variant, size, className }))} ref={ref} {...props} />;
  },
);
Button.displayName = 'Button';

export { Button, buttonVariants };
