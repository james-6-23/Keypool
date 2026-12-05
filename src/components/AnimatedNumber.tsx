import { useEffect, useRef, useState } from 'react';

function prefersReducedMotion(): boolean {
  return (
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/**
 * Eases from the previous value to the new one. The first value renders as-is
 * so screens never "count up" on mount; only live changes animate.
 */
export function AnimatedNumber({
  value,
  format = (n) => String(Math.round(n)),
  duration = 500,
}: {
  value: number;
  format?: (value: number) => string;
  duration?: number;
}) {
  const [display, setDisplay] = useState(value);
  const shown = useRef(value);

  useEffect(() => {
    const from = shown.current;
    if (
      from === value ||
      typeof window.requestAnimationFrame !== 'function' ||
      prefersReducedMotion()
    ) {
      shown.current = value;
      setDisplay(value);
      return;
    }

    let frame = 0;
    const start = performance.now();
    const tick = (now: number) => {
      const progress = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - progress, 3);
      const next = from + (value - from) * eased;
      shown.current = next;
      setDisplay(progress === 1 ? value : next);
      if (progress < 1) frame = window.requestAnimationFrame(tick);
    };
    frame = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frame);
  }, [value, duration]);

  return <>{format(display)}</>;
}
