import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  ArrowUpCircle,
  BarChart3,
  ClipboardPaste,
  Copy,
  FlaskConical,
  History,
  KeyRound,
  Languages,
  Moon,
  Play,
  RefreshCw,
  ScrollText,
  Search,
  Settings2,
  Square,
  Stethoscope,
  Sun,
  Upload,
  Zap,
} from 'lucide-react';
import { toast } from 'sonner';
import { PoolIcon } from '@/components/PoolIcon';
import {
  Dialog,
  DialogContent,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  useKeys,
  usePools,
  useServerStatus,
  useServerToggle,
  useSettings,
  useUpdateSettings,
} from '@/hooks/useIpc';
import { customProviderId } from '@/lib/ipc';
import {
  buildProxyClientSnippet,
  getProviderDisplayName,
  providerSupportsClient,
} from '@/lib/providers';
import { useKeyCreditRefreshTask } from '@/hooks/useKeyCreditRefreshTask';
import { useKeyProbeTask } from '@/hooks/useKeyProbeTask';
import { useOptionalUpdater } from '@/hooks/useUpdater';
import { useTheme } from '@/hooks/useTheme';
import { setLanguage, useTranslation } from '@/lib/i18n';
import {
  extractHost,
  isLocalEndpointUrl,
  parseEndpointInput,
} from '@/lib/tester/parser';
import { useWorkbench, type ScreenId } from '@/stores/workbenchStore';
import { cn } from '@/lib/utils';

interface CommandItem {
  id: string;
  group: 'quickTest' | 'nav' | 'actions' | 'connect' | 'keys';
  label: string;
  subtitle?: string;
  shortcut?: string;
  keywords: string;
  icon: React.ReactNode;
  run: () => void;
}

export function CommandPalette() {
  const { t, i18n } = useTranslation();
  const wb = useWorkbench('commandPaletteOpen');
  const status = useServerStatus();
  const toggleServer = useServerToggle();
  const keys = useKeys();
  const poolsQuery = usePools();
  const customPools = poolsQuery.data ?? [];
  const settings = useSettings();
  const updateSettings = useUpdateSettings();
  const probeTask = useKeyProbeTask();
  const creditTask = useKeyCreditRefreshTask();
  const updater = useOptionalUpdater();
  const [theme, toggleTheme] = useTheme();

  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);

  useEffect(() => {
    if (wb.commandPaletteOpen) {
      setQuery('');
      setSelectedIndex(0);
    }
  }, [wb.commandPaletteOpen]);

  const port = status.data?.port ?? settings.data?.port ?? 3100;
  const proxyApiKey = settings.data?.proxyApiKey ?? '';
  const running = status.data?.running ?? false;

  const items = useMemo<CommandItem[]>(() => {
    const close = () => wb.setCommandPaletteOpen(false);
    const navItems: Array<{ id: ScreenId; icon: React.ReactNode; shortcut: string }> = [
      { id: 'dashboard', icon: <Activity className="h-3.5 w-3.5" />, shortcut: '⌘1' },
      { id: 'keys', icon: <KeyRound className="h-3.5 w-3.5" />, shortcut: '⌘2' },
      { id: 'lab', icon: <FlaskConical className="h-3.5 w-3.5" />, shortcut: '⌘3' },
      { id: 'history', icon: <History className="h-3.5 w-3.5" />, shortcut: '⌘4' },
      { id: 'logs', icon: <ScrollText className="h-3.5 w-3.5" />, shortcut: '⌘5' },
      { id: 'usage', icon: <BarChart3 className="h-3.5 w-3.5" />, shortcut: '⌘6' },
      { id: 'settings', icon: <Settings2 className="h-3.5 w-3.5" />, shortcut: '⌘7' },
    ];

    const rawTrimmed = query.trim();
    const directPasteItem: CommandItem[] = [];
    if (rawTrimmed.length > 0) {
      const parsed = parseEndpointInput(rawTrimmed);
      const host = extractHost(parsed.baseUrl);
      if (
        parsed.baseUrl &&
        host &&
        (parsed.apiKeys.length > 0 || isLocalEndpointUrl(parsed.baseUrl))
      ) {
        directPasteItem.push({
          id: 'lab:direct-paste',
          group: 'quickTest',
          label: t('workbench.command.quickTestDirect', { host }),
          subtitle:
            parsed.apiKeys.length > 0
              ? `${parsed.vendorHint ? `${parsed.vendorHint} · ` : ''}${t('workbench.command.keyCount', { count: parsed.apiKeys.length })}`
              : parsed.vendorHint ?? parsed.baseUrl,
          keywords: rawTrimmed,
          icon: <Zap className="h-3.5 w-3.5 text-primary" />,
          run: () => {
            wb.openLabWithAction({ kind: 'pasteText', text: rawTrimmed });
            close();
          },
        });
      } else if (parsed.apiKeys.length > 0) {
        directPasteItem.push({
          id: 'lab:direct-paste-key',
          group: 'quickTest',
          label: t('workbench.command.quickTestKeyOnly'),
          subtitle: t('workbench.command.keyCount', {
            count: parsed.apiKeys.length,
          }),
          keywords: rawTrimmed,
          icon: <Zap className="h-3.5 w-3.5 text-primary" />,
          run: () => {
            wb.openLabWithAction({ kind: 'pasteText', text: rawTrimmed });
            close();
          },
        });
      }
    }

    const list: CommandItem[] = [
      ...directPasteItem,
      ...navItems.map((n) => ({
        id: `nav:${n.id}`,
        group: 'nav' as const,
        label: t(`app.nav.${n.id}`),
        shortcut: n.shortcut,
        keywords: `${n.id} ${t(`app.nav.${n.id}`)} ${n.id === 'lab' ? 'endpoint lab tester 验真 测活' : n.id === 'history' ? 'probe history records 验真历史 记录' : ''}`,
        icon: n.icon,
        run: () => {
          wb.navigate(n.id);
          close();
        },
      })),
      {
        id: 'scope:all',
        group: 'nav',
        label: t('workbench.scope.all'),
        shortcut: '⌥1',
        keywords: 'all provider scope 全部',
        icon: <KeyRound className="h-3.5 w-3.5" />,
        run: () => {
          wb.setProviderScope('all');
          close();
        },
      },
      {
        id: 'scope:openRouter',
        group: 'nav',
        label: 'OpenRouter',
        shortcut: '⌥2',
        keywords: 'openrouter provider scope',
        icon: <PoolIcon provider="openRouter" size={14} />,
        run: () => {
          wb.setProviderScope('openRouter');
          close();
        },
      },
      {
        id: 'scope:deepSeek',
        group: 'nav',
        label: 'DeepSeek',
        shortcut: '⌥3',
        keywords: 'deepseek provider scope',
        icon: <PoolIcon provider="deepSeek" size={14} />,
        run: () => {
          wb.setProviderScope('deepSeek');
          close();
        },
      },
      ...customPools.map((pool) => ({
        id: `scope:custom:${pool.slug}`,
        group: 'nav' as const,
        label: pool.displayName,
        subtitle: `/p/${pool.slug}/v1`,
        keywords: `custom pool provider scope ${pool.slug} ${pool.displayName}`,
        icon: <PoolIcon pool={pool} size={14} />,
        run: () => {
          wb.setProviderScope(customProviderId(pool.slug));
          close();
        },
      })),
      {
        id: 'act:toggle-server',
        group: 'actions',
        label: running
          ? t('workbench.command.stopProxy')
          : t('workbench.command.startProxy'),
        keywords: 'proxy server start stop 启动 停止',
        icon: running ? (
          <Square className="h-3.5 w-3.5 text-destructive" />
        ) : (
          <Play className="h-3.5 w-3.5 text-status-active" />
        ),
        run: () => {
          toggleServer.mutate(!running);
          close();
        },
      },
      {
        id: 'act:lab-clipboard',
        group: 'actions',
        label: t('workbench.command.quickTestClipboard'),
        shortcut: '⌘⇧V',
        keywords: 'clipboard test endpoint lab paste 剪贴板 秒测 验真',
        icon: <ClipboardPaste className="h-3.5 w-3.5 text-primary" />,
        run: () => {
          wb.openLabWithAction({ kind: 'consumeClipboard' });
          close();
        },
      },
      {
        id: 'act:import',
        group: 'actions',
        label: t('workbench.command.importKeys'),
        shortcut: '⌘I',
        keywords: 'import keys bulk add 导入',
        icon: <Upload className="h-3.5 w-3.5" />,
        run: () => {
          close();
          wb.openImportDialog();
        },
      },
      {
        id: 'act:probe-all',
        group: 'actions',
        label: t('workbench.command.probeAll'),
        keywords: 'probe check health claude 探测 检测',
        icon: <Stethoscope className="h-3.5 w-3.5" />,
        run: () => {
          const allIds = (keys.data ?? []).map((k) => k.id);
          if (allIds.length > 0) probeTask.runProbe(allIds, 'all');
          close();
        },
      },
      {
        id: 'act:refresh-credits',
        group: 'actions',
        label: t('workbench.command.refreshAllCredits'),
        keywords: 'credits balance refresh 余额 刷新',
        icon: <RefreshCw className="h-3.5 w-3.5" />,
        run: () => {
          const allIds = (keys.data ?? []).map((k) => k.id);
          if (allIds.length > 0) creditTask.refreshCredits(allIds, 'all');
          close();
        },
      },
      ...(updater
        ? [
            {
              id: 'act:check-updates',
              group: 'actions' as const,
              label: updater.available
                ? t('updater.viewUpdate', {
                    version: updater.available.version,
                  })
                : t('updater.checkNow'),
              keywords: 'update upgrade version changelog 检查 更新 升级 版本',
              icon: <ArrowUpCircle className="h-3.5 w-3.5 text-primary" />,
              run: () => {
                close();
                if (updater.available) {
                  updater.setDialogOpen(true);
                } else {
                  void updater.checkForUpdates({ silent: false });
                }
              },
            },
          ]
        : []),
      {
        id: 'act:theme',
        group: 'actions',
        label: t('workbench.command.toggleTheme'),
        keywords: 'theme dark light 主题 暗色 浅色',
        icon:
          theme === 'dark' ? (
            <Sun className="h-3.5 w-3.5" />
          ) : (
            <Moon className="h-3.5 w-3.5" />
          ),
        run: () => {
          toggleTheme();
          close();
        },
      },
      {
        id: 'act:lang',
        group: 'actions',
        label: t('workbench.command.toggleLang'),
        keywords: 'language chinese english 语言 中文 英文',
        icon: <Languages className="h-3.5 w-3.5" />,
        run: () => {
          const nextLang = i18n.language === 'zh-CN' ? 'en' : 'zh-CN';
          setLanguage(nextLang);
          updateSettings.mutate({ language: nextLang });
          close();
        },
      },
    ];

    const allProviders = [
      'openRouter' as const,
      'deepSeek' as const,
      ...customPools.map((p) => customProviderId(p.slug)),
    ];
    for (const provider of allProviders) {
      const providerName = getProviderDisplayName(provider, customPools, t);
      for (const client of ['claude', 'openai'] as const) {
        if (!providerSupportsClient(provider, client, customPools)) continue;
        const clientName = client === 'claude' ? 'Claude Code' : 'OpenAI SDK';
        list.push({
          id: `copy:${provider}:${client}`,
          group: 'connect',
          label: t('workbench.command.copyClient', {
            provider: providerName,
            client: clientName,
          }),
          keywords: `copy env config ${providerName} ${clientName} 复制 配置`,
          icon: <Copy className="h-3.5 w-3.5" />,
          run: () => {
            const text = buildProxyClientSnippet(
              provider,
              client,
              port,
              proxyApiKey,
            );
            void navigator.clipboard?.writeText(text);
            toast.success(
              t('workbench.command.copiedSnippet', {
                provider: providerName,
                client: clientName,
              }),
            );
            close();
          },
        });
      }
    }

    const q = query.trim().toLowerCase();
    if (q.length > 0) {
      for (const key of (keys.data ?? []).slice(0, 200)) {
        if (
          key.keyMasked.toLowerCase().includes(q) ||
          key.label.toLowerCase().includes(q)
        ) {
          list.push({
            id: `key:${key.id}`,
            group: 'keys',
            label: key.label || key.keyMasked,
            subtitle: key.label
              ? key.keyMasked
              : getProviderDisplayName(key.provider, customPools, t),
            keywords: `${key.label} ${key.keyMasked} ${key.provider}`,
            icon: (
              <PoolIcon
                provider={key.provider}
                pools={customPools}
                size={14}
              />
            ),
            run: () => {
              wb.openKeyInspector(key.id, key.provider);
              close();
            },
          });
        }
      }
    }

    if (!q) return list;
    return list.filter(
      (item) =>
        item.group === 'quickTest' ||
        item.label.toLowerCase().includes(q) ||
        item.keywords.toLowerCase().includes(q) ||
        (item.subtitle?.toLowerCase().includes(q) ?? false),
    );
  }, [
    wb,
    t,
    running,
    toggleServer,
    keys.data,
    customPools,
    probeTask,
    creditTask,
    theme,
    toggleTheme,
    i18n.language,
    updateSettings,
    port,
    proxyApiKey,
    query,
  ]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  // Keep the keyboard-highlighted row visible while arrowing through a long list.
  useEffect(() => {
    if (!wb.commandPaletteOpen) return;
    document
      .querySelector<HTMLElement>(`[data-cmd-index="${selectedIndex}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex, wb.commandPaletteOpen]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex((i) => (items.length === 0 ? 0 : (i + 1) % items.length));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex((i) =>
        items.length === 0 ? 0 : (i - 1 + items.length) % items.length,
      );
    } else if (e.key === 'Enter') {
      e.preventDefault();
      items[selectedIndex]?.run();
    }
  };

  const groups: Array<{ id: CommandItem['group']; title: string }> = [
    { id: 'quickTest', title: t('workbench.command.groupQuickTest') },
    { id: 'nav', title: t('workbench.command.groupNav') },
    { id: 'actions', title: t('workbench.command.groupActions') },
    { id: 'connect', title: t('workbench.command.groupConnect') },
    { id: 'keys', title: t('workbench.command.groupKeys') },
  ];

  let flatCursor = 0;

  return (
    <Dialog
      open={wb.commandPaletteOpen}
      onOpenChange={wb.setCommandPaletteOpen}
    >
      <DialogContent
        hideClose
        aria-describedby={undefined}
        className="top-[18%] max-w-[35rem] translate-y-0 gap-0 overflow-hidden rounded-[22px] p-0"
        onKeyDown={onKeyDown}
      >
        <DialogTitle className="sr-only">
          {t('workbench.command.trigger')}
        </DialogTitle>
        <div className="flex items-center gap-2.5 border-b border-border/50 px-4 py-3">
          <Search className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
          <input
            type="text"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('workbench.command.placeholder')}
            className="h-7 w-full bg-transparent text-[13.5px] text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          <kbd className="rounded-full border border-border/60 bg-foreground/[0.05] px-2 py-0.5 font-mono text-[10px] text-muted-foreground">
            ESC
          </kbd>
        </div>

        <div className="max-h-[min(24rem,60vh)] overflow-y-auto p-2">
          {items.length === 0 ? (
            <div className="py-10 text-center text-[12.5px] text-muted-foreground">
              {t('workbench.command.empty')}
            </div>
          ) : (
            groups.map((group) => {
              const groupItems = items.filter((item) => item.group === group.id);
              if (groupItems.length === 0) return null;
              return (
                <div key={group.id} className="mb-2 last:mb-0">
                  <div className="px-2.5 py-1 text-[10.5px] font-medium uppercase tracking-wider text-muted-foreground/80">
                    {group.title}
                  </div>
                  {groupItems.map((item) => {
                    const idx = flatCursor++;
                    const active = idx === selectedIndex;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        data-cmd-index={idx}
                        onMouseEnter={() => setSelectedIndex(idx)}
                        onClick={item.run}
                        className={cn(
                          'flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[12.5px] transition-all duration-150',
                          active
                            ? 'bg-primary/[0.13] text-foreground dark:bg-primary/[0.2]'
                            : 'text-foreground/85 hover:bg-foreground/[0.045]',
                        )}
                      >
                        <span
                          className={cn(
                            'flex h-5 w-5 shrink-0 items-center justify-center',
                            active ? 'text-primary' : 'text-muted-foreground',
                          )}
                        >
                          {item.icon}
                        </span>
                        <span className="min-w-0 flex-1 truncate font-medium">
                          {item.label}
                        </span>
                        {item.subtitle && (
                          <span className="truncate font-mono text-[11px] text-muted-foreground">
                            {item.subtitle}
                          </span>
                        )}
                        {item.shortcut && (
                          <kbd className="rounded-full border border-border/60 bg-foreground/[0.05] px-2 py-0.5 font-mono text-[10px] text-muted-foreground">
                            {item.shortcut}
                          </kbd>
                        )}
                      </button>
                    );
                  })}
                </div>
              );
            })
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
