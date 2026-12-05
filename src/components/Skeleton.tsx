import { cn } from '@/lib/utils';

export function Skeleton({ className }: { className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        'block animate-pulse rounded-md bg-foreground/[0.07] motion-reduce:animate-none',
        className,
      )}
    />
  );
}

/** Placeholder rows for a data table while the first page loads. */
export function TableSkeleton({
  label,
  rows = 8,
  rowHeight = 46,
}: {
  label: string;
  rows?: number;
  rowHeight?: number;
}) {
  return (
    <div role="status" aria-label={label}>
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, index) => (
        <div
          key={index}
          className={cn(
            'flex items-center gap-4 px-3',
            index % 2 === 1 && 'row-stripe',
          )}
          style={{ height: rowHeight, opacity: 1 - index * 0.09 }}
        >
          <Skeleton className="h-[15px] w-[15px] rounded-[4px]" />
          <Skeleton className="h-3 w-44" />
          <Skeleton className="h-4 w-14" />
          <Skeleton className="h-4 w-16" />
          <Skeleton className="ml-auto h-3 w-16" />
          <Skeleton className="h-3 w-24" />
          <Skeleton className="h-3 w-20" />
        </div>
      ))}
    </div>
  );
}

/** Placeholder for a grouped settings form. */
export function FormSkeleton({ label }: { label: string }) {
  return (
    <div
      role="status"
      aria-label={label}
      className="mx-auto w-full max-w-[60rem] space-y-6 px-6 pt-5 lg:pl-[13rem]"
    >
      <span className="sr-only">{label}</span>
      {[4, 3].map((count, group) => (
        <div key={group} className="space-y-2">
          <Skeleton className="ml-1 h-3.5 w-28" />
          <Skeleton className="ml-1 h-3 w-64" />
          <div className="panel">
            {Array.from({ length: count }, (_, index) => (
              <div
                key={index}
                className="inset-row flex items-center gap-6 px-4 py-4"
              >
                <div className="flex-1 space-y-2">
                  <Skeleton className="h-3.5 w-32" />
                  <Skeleton className="h-3 w-3/4" />
                </div>
                <Skeleton className="h-8 w-56 rounded-[7px]" />
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
