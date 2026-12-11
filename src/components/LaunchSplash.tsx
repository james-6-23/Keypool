import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { BrandLogo } from '@/components/BrandLogo';
import { useTranslation } from '@/lib/i18n';
import { cn } from '@/lib/utils';

const BOOT_DURATION_MS = 2250;
const REDUCED_MOTION_DURATION_MS = 280;
const EXIT_FAILSAFE_MS = 720;

const WORDMARK_LETTERS = ['K', 'E', 'Y', 'P', 'O', 'O', 'L'] as const;

const STAGE_KEYS = [
  'app.splash.stagePool',
  'app.splash.stageProxy',
  'app.splash.stageReady',
] as const;

const SUBSYSTEM_CHIPS = [
  { key: 'app.splash.chipPool', readyAtStage: 0 },
  { key: 'app.splash.chipProxy', readyAtStage: 1 },
  { key: 'app.splash.chipProbe', readyAtStage: 2 },
] as const;

/** Deterministic floating photon particles around the neural core. */
const PHOTON_PARTICLES: ReadonlyArray<{
  x: string;
  y: string;
  size: number;
  delayMs: number;
  durationMs: number;
  tone: 'cyan' | 'violet' | 'ice';
}> = [
  { x: '18%', y: '28%', size: 2.5, delayMs: 80, durationMs: 2600, tone: 'cyan' },
  { x: '26%', y: '68%', size: 2, delayMs: 260, durationMs: 2900, tone: 'violet' },
  { x: '34%', y: '22%', size: 3, delayMs: 140, durationMs: 2400, tone: 'ice' },
  { x: '67%', y: '24%', size: 2.5, delayMs: 200, durationMs: 2700, tone: 'cyan' },
  { x: '78%', y: '34%', size: 2, delayMs: 360, durationMs: 2500, tone: 'violet' },
  { x: '82%', y: '64%', size: 3, delayMs: 110, durationMs: 2800, tone: 'cyan' },
  { x: '72%', y: '76%', size: 2, delayMs: 300, durationMs: 2600, tone: 'ice' },
  { x: '22%', y: '50%', size: 2, delayMs: 420, durationMs: 2400, tone: 'cyan' },
  { x: '58%', y: '18%', size: 2, delayMs: 180, durationMs: 2700, tone: 'violet' },
  { x: '42%', y: '78%', size: 2.5, delayMs: 240, durationMs: 2500, tone: 'cyan' },
  { x: '86%', y: '48%', size: 2, delayMs: 90, durationMs: 2900, tone: 'ice' },
  { x: '14%', y: '72%', size: 2.5, delayMs: 340, durationMs: 2700, tone: 'violet' },
];

/** 60 compass ticks on the outer calibration ring (every 6°). */
const COMPASS_TICKS = Array.from({ length: 60 }, (_, idx) => {
  const angleDeg = idx * 6;
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  const isMajor = idx % 5 === 0;
  const rInner = isMajor ? 123 : 127;
  const rOuter = 132;
  return {
    idx,
    isMajor,
    x1: 140 + Math.cos(rad) * rInner,
    y1: 140 + Math.sin(rad) * rInner,
    x2: 140 + Math.cos(rad) * rOuter,
    y2: 140 + Math.sin(rad) * rOuter,
  };
});

/** 6 neural satellite nodes arranged hexagonally around the core. */
const NEURAL_NODES = Array.from({ length: 6 }, (_, idx) => {
  const angleDeg = idx * 60 - 90;
  const rad = (angleDeg * Math.PI) / 180;
  return {
    idx,
    angleDeg,
    x: 140 + Math.cos(rad) * 90,
    y: 140 + Math.sin(rad) * 90,
    innerX: 140 + Math.cos(rad) * 56,
    innerY: 140 + Math.sin(rad) * 56,
  };
});

let hasPlayedThisLaunch = false;

export interface LaunchSplashProps {
  /** Override auto-skip in test environments or replay on demand. */
  forceShow?: boolean;
  /** Incrementing token to replay the splash animation from outside. */
  replayKey?: number;
  /** Optional port shown in the HUD corner telemetry. */
  port?: number;
  onFinished?: () => void;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/**
 * Cinematic high-tech neural orbital splash screen for Keypool desktop launch.
 *
 * Layers:
 * 1. Deep obsidian/crystal backdrop + 3D perspective cyber floor grid + photon dust + scan beam
 * 2. 4-tier kinetic gyroscope (60-tick compass dial, dual 3D tilted plasma orbits,
 *    6-node hexagonal neural filaments, twin shockwave ripples, rotating conic Liquid Glass core)
 * 3. Staggered per-letter KEYPOOL wordmark + live subsystem readiness chips + laser progress bar
 *
 * Strictly compositor-only animations (`transform`, `opacity`, `clip-path`, SVG stroke-dashoffset),
 * `@starting-style` + `data-closing` exit synchronization, and full `prefers-reduced-motion` support.
 */
export function LaunchSplash({
  forceShow = false,
  replayKey = 0,
  port = 3100,
  onFinished,
}: LaunchSplashProps) {
  const { t } = useTranslation();
  const uid = useId();
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const closingRef = useRef(false);
  const onFinishedRef = useRef(onFinished);
  onFinishedRef.current = onFinished;

  const [visible, setVisible] = useState<boolean>(() => {
    if (forceShow) return true;
    if (import.meta.env.MODE === 'test') return false;
    if (hasPlayedThisLaunch) return false;
    hasPlayedThisLaunch = true;
    return true;
  });
  const [closing, setClosing] = useState(false);
  const [stageIndex, setStageIndex] = useState(0);
  const [progressPct, setProgressPct] = useState(12);

  // Replay support when user clicks the sidebar brand identity.
  useEffect(() => {
    if (replayKey === 0) return;
    closingRef.current = false;
    setClosing(false);
    setStageIndex(0);
    setProgressPct(12);
    setVisible(true);
  }, [replayKey]);

  const beginDismiss = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    setClosing(true);

    const finish = () => {
      setVisible(false);
      setClosing(false);
      closingRef.current = false;
      onFinishedRef.current?.();
    };

    const el = overlayRef.current;
    if (!el || typeof el.getAnimations !== 'function') {
      window.setTimeout(finish, prefersReducedMotion() ? 180 : 520);
      return;
    }

    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      finish();
    };

    const failsafe = window.setTimeout(done, EXIT_FAILSAFE_MS);
    window.requestAnimationFrame(() => {
      const animations = el.getAnimations();
      if (animations.length === 0) {
        window.clearTimeout(failsafe);
        done();
        return;
      }
      void Promise.allSettled(animations.map((a) => a.finished)).then(() => {
        window.clearTimeout(failsafe);
        done();
      });
    });
  }, []);

  useEffect(() => {
    if (!visible) return;
    const reduced = prefersReducedMotion();
    if (reduced) {
      setStageIndex(2);
      setProgressPct(100);
      const timer = window.setTimeout(beginDismiss, REDUCED_MOTION_DURATION_MS);
      return () => window.clearTimeout(timer);
    }

    const tPct1 = window.setTimeout(() => setProgressPct(44), 340);
    const t1 = window.setTimeout(() => {
      setStageIndex(1);
      setProgressPct(72);
    }, 740);
    const tPct2 = window.setTimeout(() => setProgressPct(89), 1180);
    const t2 = window.setTimeout(() => {
      setStageIndex(2);
      setProgressPct(100);
    }, 1520);
    const tEnd = window.setTimeout(beginDismiss, BOOT_DURATION_MS);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === ' ' || e.key === 'Enter') {
        e.preventDefault();
        beginDismiss();
      }
    };
    window.addEventListener('keydown', onKeyDown);

    return () => {
      window.clearTimeout(tPct1);
      window.clearTimeout(t1);
      window.clearTimeout(tPct2);
      window.clearTimeout(t2);
      window.clearTimeout(tEnd);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [visible, replayKey, beginDismiss]);

  if (!visible) return null;

  const arcGradCyanId = `${uid}-cyan`;
  const arcGradVioletId = `${uid}-violet`;
  const filamentGradId = `${uid}-filament`;
  const stageLabel = t(STAGE_KEYS[stageIndex] ?? STAGE_KEYS[2]);

  return (
    <div
      ref={overlayRef}
      role="status"
      aria-live="polite"
      aria-label={t('app.splash.aria')}
      data-closing={closing ? '' : undefined}
      onClick={beginDismiss}
      className="launch-splash fixed inset-0 z-50 flex select-none flex-col items-center justify-center overflow-hidden"
    >
      {/* Keep top titlebar draggable over macOS traffic lights */}
      <div
        data-tauri-drag-region
        className="titlebar-drag pointer-events-auto absolute inset-x-0 top-0 h-11"
      />

      {/* Layer 1: Flat cyber micro-grid + 3D holographic perspective floor + nebula + scan beam */}
      <div className="launch-splash-grid pointer-events-none absolute inset-0" />
      <div
        aria-hidden
        className="launch-splash-floor-stage pointer-events-none absolute inset-x-0 bottom-0 h-[44vh] overflow-hidden"
      >
        <div className="launch-splash-floor-grid absolute inset-x-[-20%] -top-[10%] h-[160%]" />
      </div>
      <div className="launch-splash-nebula launch-splash-nebula-cyan pointer-events-none" />
      <div className="launch-splash-nebula launch-splash-nebula-violet pointer-events-none" />
      <div className="launch-splash-starburst pointer-events-none" />
      <div className="launch-splash-scanbeam pointer-events-none" />

      {/* Floating ambient photon particles */}
      <div aria-hidden className="pointer-events-none absolute inset-0">
        {PHOTON_PARTICLES.map((p, idx) => (
          <span
            key={idx}
            className={cn(
              'launch-splash-particle absolute rounded-full',
              p.tone === 'cyan' && 'launch-splash-particle-cyan',
              p.tone === 'violet' && 'launch-splash-particle-violet',
              p.tone === 'ice' && 'launch-splash-particle-ice',
            )}
            style={{
              left: p.x,
              top: p.y,
              width: p.size,
              height: p.size,
              animationDelay: `${p.delayMs}ms`,
              animationDuration: `${p.durationMs}ms`,
            }}
          />
        ))}
      </div>

      {/* Layer 2: Precision corner HUD brackets & live telemetry */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-6 flex flex-col justify-between"
      >
        <div className="flex items-start justify-between pt-4">
          <div className="launch-splash-hud flex items-center gap-2">
            <span className="launch-splash-corner launch-splash-corner-tl" />
            <span className="font-mono text-[10px] tracking-[0.22em] text-foreground/45">
              KEYPOOL // NEURAL PROXY
            </span>
          </div>
          <div className="launch-splash-hud flex items-center gap-2">
            <span className="h-1.5 w-1.5 rounded-full bg-[#38d6ff] shadow-[0_0_8px_rgba(56,214,255,0.8)]" />
            <span className="tabular font-mono text-[10px] tracking-[0.18em] text-foreground/45">
              127.0.0.1:{port}
            </span>
            <span className="launch-splash-corner launch-splash-corner-tr" />
          </div>
        </div>

        <div className="flex items-end justify-between">
          <div className="launch-splash-hud flex items-center gap-2">
            <span className="launch-splash-corner launch-splash-corner-bl" />
            <span className="font-mono text-[10px] tracking-[0.18em] text-foreground/40">
              LOCAL-FIRST · ZERO-LEAK · MULTI-POOL
            </span>
          </div>
          <div className="launch-splash-hud flex items-center gap-2">
            <span className="font-mono text-[10px] tracking-[0.14em] text-foreground/40">
              {t('app.splash.skipHint')}
            </span>
            <span className="launch-splash-corner launch-splash-corner-br" />
          </div>
        </div>
      </div>

      {/* Layer 3: Multi-tier Kinetic Gyroscope + Liquid Glass Core + Typography */}
      <div className="launch-splash-stage relative z-10 flex flex-col items-center">
        <div className="relative flex h-[272px] w-[272px] items-center justify-center">
          {/* Twin staggered radar shockwave pulses */}
          <div
            aria-hidden
            className="launch-splash-pulse launch-splash-pulse-cyan pointer-events-none absolute h-[138px] w-[138px] rounded-full"
          />
          <div
            aria-hidden
            className="launch-splash-pulse launch-splash-pulse-violet pointer-events-none absolute h-[138px] w-[138px] rounded-full"
          />

          {/* Dual 3D tilted holographic orbital rings (echoing Keypool's swirling glass ribbons) */}
          <div
            aria-hidden
            className="launch-splash-orbit-3d launch-splash-orbit-3d-a pointer-events-none absolute h-[228px] w-[228px]"
          >
            <div className="launch-splash-orbit-track launch-splash-orbit-track-cyan h-full w-full rounded-full">
              <span className="launch-splash-comet launch-splash-comet-cyan" />
            </div>
          </div>
          <div
            aria-hidden
            className="launch-splash-orbit-3d launch-splash-orbit-3d-b pointer-events-none absolute h-[228px] w-[228px]"
          >
            <div className="launch-splash-orbit-track launch-splash-orbit-track-violet h-full w-full rounded-full">
              <span className="launch-splash-comet launch-splash-comet-violet" />
            </div>
          </div>

          {/* Precision SVG Gyroscope: 60-tick compass, counter-rotating arcs, 6 neural filaments */}
          <svg
            aria-hidden
            viewBox="0 0 280 280"
            className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
          >
            <defs>
              <linearGradient
                id={arcGradCyanId}
                x1="0%"
                y1="0%"
                x2="100%"
                y2="100%"
              >
                <stop offset="0%" stopColor="#38d6ff" stopOpacity="0.98" />
                <stop offset="52%" stopColor="#3b82f6" stopOpacity="0.58" />
                <stop offset="100%" stopColor="#6366f1" stopOpacity="0" />
              </linearGradient>
              <linearGradient
                id={arcGradVioletId}
                x1="100%"
                y1="0%"
                x2="0%"
                y2="100%"
              >
                <stop offset="0%" stopColor="#c084fc" stopOpacity="0.95" />
                <stop offset="52%" stopColor="#6366f1" stopOpacity="0.52" />
                <stop offset="100%" stopColor="#38d6ff" stopOpacity="0" />
              </linearGradient>
              <linearGradient
                id={filamentGradId}
                x1="0%"
                y1="0%"
                x2="100%"
                y2="100%"
              >
                <stop offset="0%" stopColor="#38d6ff" stopOpacity="0.7" />
                <stop offset="100%" stopColor="#818cf8" stopOpacity="0.2" />
              </linearGradient>
            </defs>

            {/* Outer 60-tick compass dial */}
            <g className="launch-splash-ring-compass origin-center">
              {COMPASS_TICKS.map((tick) => (
                <line
                  key={tick.idx}
                  x1={tick.x1}
                  y1={tick.y1}
                  x2={tick.x2}
                  y2={tick.y2}
                  stroke="currentColor"
                  strokeOpacity={tick.isMajor ? 0.34 : 0.13}
                  strokeWidth={tick.isMajor ? 1.4 : 0.9}
                  strokeLinecap="round"
                />
              ))}
            </g>

            {/* Primary glowing cyan orbital arc */}
            <g className="launch-splash-ring-outer origin-center">
              <circle
                cx="140"
                cy="140"
                r="114"
                fill="none"
                stroke={`url(#${arcGradCyanId})`}
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeDasharray="88 220 34 260"
              />
              <circle cx="140" cy="26" r="3" fill="#38d6ff" />
            </g>

            {/* Counter-rotating indigo/violet orbital arc */}
            <g className="launch-splash-ring-inner origin-center">
              <circle
                cx="140"
                cy="140"
                r="96"
                fill="none"
                stroke={`url(#${arcGradVioletId})`}
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeDasharray="116 170 42 210"
              />
              <circle cx="236" cy="140" r="2.8" fill="#c084fc" />
              <circle
                cx="44"
                cy="140"
                r="2"
                fill="#38d6ff"
                fillOpacity="0.9"
              />
            </g>

            {/* 6 hexagonal neural key-pool filaments converging into the core */}
            <g className="launch-splash-neural origin-center">
              {NEURAL_NODES.map((node) => (
                <g key={node.idx}>
                  <line
                    x1={node.x}
                    y1={node.y}
                    x2={node.innerX}
                    y2={node.innerY}
                    stroke={`url(#${filamentGradId})`}
                    strokeWidth="1.15"
                    strokeDasharray="36"
                    className="launch-splash-filament"
                    style={{ animationDelay: `${180 + node.idx * 75}ms` }}
                  />
                  <circle
                    cx={node.x}
                    cy={node.y}
                    r="2.6"
                    fill={node.idx % 2 === 0 ? '#38d6ff' : '#a78bfa'}
                    className="launch-splash-node-dot"
                    style={{ animationDelay: `${120 + node.idx * 75}ms` }}
                  />
                </g>
              ))}
            </g>

            {/* Cardinal diamond reticle pointers */}
            <g fill="currentColor" fillOpacity="0.32">
              <polygon points="140,1 143,6 140,11 137,6" />
              <polygon points="140,269 143,274 140,279 137,274" />
              <polygon points="1,140 6,137 11,140 6,143" />
              <polygon points="269,140 274,137 279,140 274,143" />
            </g>
          </svg>

          {/* Multi-layered core aura + rotating conic Liquid Glass border + BrandLogo */}
          <div className="launch-splash-core-glow pointer-events-none absolute h-[132px] w-[132px] rounded-full" />
          <div className="launch-splash-logo-shell relative flex h-[104px] w-[104px] items-center justify-center overflow-hidden rounded-[26px] p-[2px]">
            {/* Rotating iridescent conic border (compositor-accelerated) */}
            <span
              aria-hidden
              className="launch-splash-conic-rim pointer-events-none absolute inset-[-45%]"
            />
            <div className="launch-splash-logo-inner relative flex h-full w-full items-center justify-center overflow-hidden rounded-[24px]">
              <BrandLogo className="h-[90px] w-[90px] rounded-[20px]" />
              <span
                aria-hidden
                className="launch-splash-sheen pointer-events-none absolute inset-0"
              />
            </div>
          </div>
        </div>

        {/* Staggered Per-Letter Kinetic Wordmark & Tagline */}
        <div className="mt-1 flex flex-col items-center text-center">
          <div
            aria-label="KEYPOOL"
            className="launch-splash-wordmark-row flex items-center justify-center"
          >
            {WORDMARK_LETTERS.map((ch, idx) => (
              <span
                key={idx}
                aria-hidden
                className="launch-splash-letter launch-splash-title inline-block px-[3.5px] text-[29px] font-bold leading-none"
                style={{ animationDelay: `${180 + idx * 42}ms` }}
              >
                {ch}
              </span>
            ))}
          </div>
          <div className="launch-splash-tagline mt-2 text-[12px] font-medium tracking-[0.14em] text-muted-foreground">
            {t('app.tagline')}
          </div>
        </div>

        {/* Live Subsystem Readiness Pills */}
        <div className="launch-splash-chips mt-5 flex items-center gap-2">
          {SUBSYSTEM_CHIPS.map((chip) => {
            const active = stageIndex >= chip.readyAtStage;
            const locked = stageIndex > chip.readyAtStage || stageIndex >= 2;
            return (
              <span
                key={chip.key}
                data-state={locked ? 'ready' : active ? 'active' : 'pending'}
                className={cn(
                  'launch-splash-chip inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[10px] font-medium tracking-[0.08em] transition-colors duration-300',
                  locked
                    ? 'border-status-active/35 bg-status-active/10 text-foreground/90'
                    : active
                      ? 'border-[#38d6ff]/40 bg-[#38d6ff]/10 text-foreground/85'
                      : 'border-border/50 bg-foreground/[0.03] text-muted-foreground/65',
                )}
              >
                <span
                  aria-hidden
                  className={cn(
                    'h-1.5 w-1.5 rounded-full transition-colors duration-300',
                    locked
                      ? 'bg-status-active shadow-[0_0_7px_hsl(var(--status-active)/0.85)]'
                      : active
                        ? 'bg-[#38d6ff] shadow-[0_0_7px_rgba(56,214,255,0.85)]'
                        : 'bg-muted-foreground/35',
                  )}
                />
                <span>{t(chip.key)}</span>
              </span>
            );
          })}
        </div>

        {/* Dual-layer laser progress track + percentage & live telemetry */}
        <div className="launch-splash-telemetry mt-5 flex w-[272px] flex-col items-center gap-2">
          <div className="relative h-[3px] w-full overflow-hidden rounded-full bg-foreground/[0.09]">
            <div className="launch-splash-bar h-full w-full origin-left rounded-full" />
            <div
              aria-hidden
              className="launch-splash-bar-spark pointer-events-none absolute inset-y-0 left-0 w-16 rounded-full"
            />
          </div>
          <div className="flex w-full items-center justify-between gap-2 font-mono text-[10.5px] tracking-[0.1em] text-muted-foreground">
            <span className="flex min-w-0 items-center gap-1.5 truncate">
              <span
                aria-hidden
                className={cn(
                  'h-1.5 w-1.5 shrink-0 rounded-full transition-colors duration-300',
                  stageIndex >= 2
                    ? 'bg-status-active shadow-[0_0_8px_hsl(var(--status-active)/0.85)]'
                    : 'bg-[#38d6ff] shadow-[0_0_8px_rgba(56,214,255,0.85)]',
                )}
              />
              <span className="truncate">{stageLabel}</span>
            </span>
            <span className="tabular shrink-0 text-foreground/65">
              {String(progressPct).padStart(2, '0')}%
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
