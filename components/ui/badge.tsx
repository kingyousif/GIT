import * as React from 'react';
import { cn } from '@/lib/utils';

const variants = {
  default: 'bg-primary/15 text-primary border-primary/25',
  secondary: 'bg-muted text-muted-foreground border-card-border',
  outline: 'bg-card text-foreground border-card-border',
  destructive: 'bg-rose-500/15 text-rose-700 dark:text-rose-400 border-rose-500/25',
  success: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border-emerald-500/25',
  warning: 'bg-amber-500/15 text-amber-700 dark:text-amber-400 border-amber-500/25',
  info: 'bg-blue-500/15 text-blue-700 dark:text-blue-400 border-blue-500/25',
} as const;

export function Badge({
  className,
  variant = 'default',
  ...props
}: React.HTMLAttributes<HTMLDivElement> & { variant?: keyof typeof variants }) {
  return (
    <div
      className={cn('inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium', variants[variant], className)}
      {...props}
    />
  );
}
