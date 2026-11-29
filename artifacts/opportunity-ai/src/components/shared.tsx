import { useEffect, useId, useRef, useState, type ReactNode, type ButtonHTMLAttributes, type HTMLAttributes, type ComponentType } from 'react';
import { Link, useLocation } from 'wouter';
import { useQueryClient } from '@tanstack/react-query';
import { useClerk } from '@clerk/react';
import { ApiError, getGetNotificationsQueryKey, useGetCurrentAuthUser, useGetNotifications, useSaveOpportunity, useUnsaveOpportunity, getGetDashboardQueryKey, getGetOpportunityQueryKey, getGetSavedOpportunitiesQueryKey, type Opportunity } from '@workspace/api-client-react';
import { ArrowRight, Bell, Bookmark, CalendarDays, Check, ChevronRight, CircleHelp, Compass, FileCheck2, FlaskConical, Home, Loader2, LogOut as LogOutIcon, Menu, Search, Settings2, ShieldCheck, Sparkles, UserRound, X } from 'lucide-react';
import { useToast } from '@/hooks/use-toast';
import { APPLICATION_STATUSES, locationLabel, programTitle } from '@/lib/opportunity-display';
import { useI18n, type Locale, type TranslationKey } from '@/lib/i18n';

type Translate = ReturnType<typeof useI18n>['t'];

const opportunityTypeKeys: Record<string, TranslationKey> = {
  internship: 'opportunityType.internship',
  fellowship: 'opportunityType.fellowship',
  scholarship: 'opportunityType.scholarship',
  grant: 'opportunityType.grant',
  procurement: 'opportunityType.procurement',
  hackathon: 'opportunityType.hackathon',
  competition: 'opportunityType.competition',
  summer_school: 'opportunityType.summerSchool',
  research_program: 'opportunityType.researchProgram',
  olympiad: 'opportunityType.olympiad',
  volunteering: 'opportunityType.volunteering',
  other: 'opportunityType.other',
};

const matchEligibilityKeys: Record<string, TranslationKey> = {
  eligible: 'match.eligibility.eligible',
  potentially_eligible: 'match.eligibility.potentiallyEligible',
  not_eligible: 'match.eligibility.notEligible',
  insufficient_information: 'match.eligibility.insufficientInformation',
};

function knownValueLabel(value: string, keys: Record<string, TranslationKey>, t: Translate): string {
  const key = keys[value];
  return key ? t(key) : value;
}

export function opportunityTypeLabel(value: string, t: Translate): string {
  return knownValueLabel(value, opportunityTypeKeys, t);
}

export function matchEligibilityLabel(value: string | null | undefined, t: Translate): string {
  return knownValueLabel(value || 'insufficient_information', matchEligibilityKeys, t);
}

export function matchEligibilityTone(value: string | null | undefined): 'teal' | 'amber' | 'red' | 'muted' {
  if (value === 'eligible') return 'teal';
  if (value === 'potentially_eligible') return 'amber';
  if (value === 'not_eligible') return 'red';
  return 'muted';
}

const availabilityStatusKeys: Record<string, TranslationKey> = {
  OPEN_NOW: 'availability.openNow',
  ROLLING_ADMISSIONS: 'availability.rollingAdmissions',
  OPENING_SOON: 'availability.openingSoon',
  UPCOMING_CYCLE: 'availability.upcomingCycle',
  CLOSED: 'availability.exactClosed',
  EXPIRED: 'availability.expired',
  UNVERIFIED: 'availability.sourceOnly',
  NOT_AN_OPPORTUNITY: 'availability.notAnOpportunity',
};

const availabilityNoteKeys: Record<string, TranslationKey> = {
  OPEN_NOW: 'availabilityNote.openNow',
  ROLLING_ADMISSIONS: 'availabilityNote.rollingAdmissions',
  OPENING_SOON: 'availabilityNote.openingSoon',
  UPCOMING_CYCLE: 'availabilityNote.upcomingCycle',
  CLOSED: 'availabilityNote.exactClosed',
  EXPIRED: 'availabilityNote.expired',
  NOT_AN_OPPORTUNITY: 'availabilityNote.notAnOpportunity',
};

export function availabilityStatusLabel(value: string, t: Translate): string {
  if (value === 'open') return t('availability.open');
  if (value === 'closed') return t('availability.closed');
  return t(availabilityStatusKeys[value] ?? 'availability.sourceOnly');
}

export function availabilityStatusTone(value: string): 'teal' | 'amber' | 'red' | 'blue' | 'muted' {
  if (value === 'open' || value === 'OPEN_NOW' || value === 'ROLLING_ADMISSIONS') return 'teal';
  if (value === 'OPENING_SOON' || value === 'UPCOMING_CYCLE') return 'blue';
  if (value === 'EXPIRED') return 'red';
  if (value === 'UNVERIFIED' || value === 'unverified') return 'amber';
  return 'muted';
}

export function eligibilityStatusLabel(value: string, t: Translate): string {
  if (value === 'verified') return t('eligibility.verified');
  if (value === 'unverified') return t('eligibility.unverified');
  return t('eligibility.none');
}

export function availabilityNoteText(value: string, t: Translate): string {
  if (value === 'open') return t('availabilityNote.open');
  if (value === 'closed') return t('availabilityNote.closed');
  return t(availabilityNoteKeys[value] ?? 'availabilityNote.sourceOnly');
}

export function sourcePageLinkLabel(value: string, t: Translate): string {
  if (value === 'open' || value === 'closed') return t('sourcePage.official');
  return (APPLICATION_STATUSES as readonly string[]).includes(value)
    ? t('sourcePage.application')
    : t('sourcePage.retrieved');
}

export function opportunityLocationLabel(countries: string[] | null | undefined, t: Translate): string {
  return countries?.some(country => country.trim())
    ? locationLabel(countries)
    : t('opportunity.locationUnknown');
}

export function opportunityTitleLabel(rawTitle: string, t: Translate): string {
  return rawTitle.trim() ? programTitle(rawTitle) : t('opportunity.untitled');
}

export function cx(...classes: Array<string | false | undefined>) { return classes.filter(Boolean).join(' '); }

export function isMissingProfileError(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}

export function Mark({ small = false }: { small?: boolean }) {
  return <div className={cx('flex items-center gap-2 font-semibold tracking-tight', small && 'text-sm')}><span className="grid h-8 w-8 place-items-center rounded-[10px] bg-primary text-primary-foreground shadow-sm"><span className="font-display text-xl leading-none">o</span></span><span>Opportunity<span className="text-accent">AI</span></span></div>;
}

export function LanguageSwitcher({ showLabel = false, className, testId = 'select-language' }: { showLabel?: boolean; className?: string; testId?: string }) {
  const { locale, setLocale, t } = useI18n();
  const id = useId();
  const options: Array<{ value: Locale; label: string }> = [
    { value: 'en', label: t('settings.languageEnglish') },
    { value: 'ru', label: t('settings.languageRussian') },
    { value: 'kk', label: t('settings.languageKazakh') },
  ];
  return <label htmlFor={id} className={cx('inline-flex min-h-11 items-center gap-2 text-xs font-semibold text-muted-foreground', className)}>{showLabel && <span>{t('settings.language')}</span>}<select id={id} aria-label={t('settings.language')} data-testid={testId} value={locale} onChange={event => setLocale(event.target.value as Locale)} className="interactive-control min-h-11 rounded-lg border border-border bg-background px-2 py-1.5 text-xs font-semibold text-foreground outline-none focus:border-tertiary focus:ring-2 focus:ring-tertiary/10">{options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>;
}

export function Button({ children, className, variant = 'primary', ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'quiet' | 'outline' | 'danger' }) {
  return <button className={cx('interactive-control press-feedback ring-1 ring-inset ring-transparent inline-flex min-h-11 items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-50 disabled:transform-none', variant === 'primary' && 'bg-primary text-primary-foreground shadow-sm hover:-translate-y-0.5 hover:ring-tertiary/30 hover:shadow-md', variant === 'quiet' && 'bg-transparent text-foreground hover:bg-tertiary/10', variant === 'outline' && 'border border-border bg-card text-foreground hover:border-tertiary/50 hover:bg-tertiary/5', variant === 'danger' && 'bg-destructive/10 text-destructive hover:bg-destructive/15', className)} {...props}>{children}</button>;
}

export function Card({ children, className = '', ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cx('min-w-0 rounded-2xl border border-card-border bg-card shadow-[0_12px_30px_hsl(198_38%_16%/0.04)]', className)} {...props}>{children}</div>;
}

export function Pill({ children, tone = 'muted' }: { children: ReactNode; tone?: 'muted' | 'teal' | 'amber' | 'red' | 'blue' }) {
  const tones = { muted: 'bg-muted text-muted-foreground', teal: 'bg-primary/10 text-primary', amber: 'bg-accent/20 text-foreground', red: 'bg-destructive/10 text-destructive', blue: 'bg-secondary text-secondary-foreground' };
  return <span className={cx('inline-flex max-w-full items-center rounded-full px-2.5 py-1 text-[11px] font-semibold uppercase tracking-[.08em]', tones[tone])}>{children}</span>;
}

export function ProgressBar({ value, className = '', label }: { value: number; className?: string; label?: string }) {
  const normalized = Math.max(0, Math.min(100, value));
  return <div className={cx('h-2 overflow-hidden rounded-full bg-muted', className)} role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(normalized)}><div className="h-full rounded-full bg-primary transition-all duration-500" style={{ width: `${normalized}%` }} /></div>;
}

export function LoadingState({ label }: { label?: string }) {
  const { t } = useI18n();
  return <div className="space-y-4" role="status"><div className="h-28 animate-pulse rounded-2xl bg-muted" /><div className="h-5 w-2/3 animate-pulse rounded bg-muted" /><div className="h-4 w-1/2 animate-pulse rounded bg-muted" /><p className="text-center text-sm text-muted-foreground">{label ?? t('common.gatheringDetails')}</p></div>;
}

export function ErrorState({ onRetry, title }: { onRetry?: () => void; title?: string }) {
  const { t } = useI18n();
  return <Card role="alert" className="flex flex-col items-center justify-center gap-3 border-destructive/20 bg-destructive/5 px-6 py-12 text-center"><CircleHelp aria-hidden="true" className="h-8 w-8 text-destructive" /><h3 className="font-display text-xl">{title ?? t('common.errorTitle')}</h3><p className="max-w-sm text-sm text-muted-foreground">{t('common.errorCopy')}</p>{onRetry && <Button variant="outline" onClick={onRetry}>{t('common.tryAgain')}</Button>}</Card>;
}

export function EmptyState({ icon: Icon = Compass, title, copy, action }: { icon?: ComponentType<{ className?: string }>; title: string; copy: string; action?: ReactNode }) {
  return <Card className="flex flex-col items-center justify-center gap-3 border-dashed px-6 py-14 text-center"><span className="grid h-12 w-12 place-items-center rounded-2xl bg-secondary text-primary"><Icon className="h-5 w-5" /></span><h3 className="font-display text-2xl">{title}</h3><p className="max-w-sm text-sm leading-6 text-muted-foreground">{copy}</p>{action}</Card>;
}

export function SaveButton({ opportunity, compact = false }: { opportunity: Opportunity; compact?: boolean }) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { t } = useI18n();
  const save = useSaveOpportunity();
  const unsave = useUnsaveOpportunity();
  const [confirmed, setConfirmed] = useState(false);
  const confirmationTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saved = Boolean(opportunity.isSaved);
  useEffect(() => () => { if (confirmationTimer.current) clearTimeout(confirmationTimer.current); }, []);
  const onClick = (event: React.MouseEvent) => {
    event.preventDefault(); event.stopPropagation();
    const mutation = saved ? unsave : save;
    mutation.mutate({ id: opportunity.id }, { onSuccess: () => {
      setConfirmed(true);
      if (confirmationTimer.current) clearTimeout(confirmationTimer.current);
      confirmationTimer.current = setTimeout(() => setConfirmed(false), 900);
      // Generated list keys include the parameter object. Invalidate the path
      // prefix so every filtered, sorted, and paginated list is refreshed.
      void queryClient.invalidateQueries({ predicate: query => query.queryKey[0] === '/api/opportunities' });
      void queryClient.invalidateQueries({ queryKey: getGetSavedOpportunitiesQueryKey() });
      void queryClient.invalidateQueries({ queryKey: getGetDashboardQueryKey() });
      void queryClient.invalidateQueries({ queryKey: getGetOpportunityQueryKey(opportunity.id) });
    }, onError: () => { setConfirmed(false); toast({ variant: 'destructive', title: saved ? t('save.couldNotRemove') : t('save.couldNotSave'), description: t('save.shortlistUnchanged') }); } });
  };
  return <Button type="button" data-testid={`button-save-${opportunity.id}`} aria-label={saved ? t('save.removeAria') : t('save.saveAria')} aria-pressed={saved} variant={saved ? 'outline' : 'quiet'} className={cx(compact ? 'h-11 w-11 p-0' : 'px-3', saved && 'border-tertiary/40 text-tertiary', confirmed && 'bg-tertiary/15 text-tertiary')} onClick={onClick} disabled={save.isPending || unsave.isPending}>{(confirmed || saved) ? <Check aria-hidden="true" className="h-4 w-4" /> : <Bookmark aria-hidden="true" className="h-4 w-4" />} {!compact && (saved ? t('save.saved') : t('save.save'))}</Button>;
}

export function OpportunityCard({ opportunity, compact = false }: { opportunity: Opportunity; compact?: boolean }) {
  const { t, formatDate } = useI18n();
  const deadline = opportunity.deadline
    ? t('opportunity.dueDate', { date: formatDate(opportunity.deadline, { month: 'short', day: 'numeric' }) })
    : opportunity.deadlineType === 'rolling'
      ? t('opportunity.rollingDeadline')
      : t('opportunity.deadlineUnknown');
  const match = opportunity.match;
  const eligibility = match?.eligibility || 'insufficient_information';
  const explanation = match?.explanations?.find(item => item.trim());
  return <div className={cx('group relative h-full min-w-0', compact && 'h-full')}><Card className={cx('opportunity-card interactive-card relative flex h-full min-w-0 flex-col p-5')}><SaveButton opportunity={opportunity} compact /><Link href={`/opportunities/${opportunity.id}`} data-testid={`card-opportunity-${opportunity.id}`} className="block min-w-0 flex-1"><div className="mb-5 flex flex-wrap items-center gap-2 pr-12"><Pill tone="blue">{opportunityTypeLabel(opportunity.type, t)}</Pill>{opportunity.availabilityStatus && <Pill tone={availabilityStatusTone(opportunity.availabilityStatus)}>{availabilityStatusLabel(opportunity.availabilityStatus, t)}</Pill>}</div><h3 className="break-words font-display text-[22px] leading-tight tracking-[-.02em]">{opportunityTitleLabel(opportunity.title, t)}</h3><p className="mt-2 break-words text-sm font-medium text-muted-foreground">{opportunity.availabilityStatus === 'unverified' || opportunity.availabilityStatus === 'UNVERIFIED' ? t('opportunity.sourceHost', { name: opportunity.organizerName }) : opportunity.organizerName}</p><p className="mt-4 line-clamp-2 text-sm leading-6 text-muted-foreground">{opportunity.description}</p><div className="mt-4 min-w-0 rounded-xl border border-border/70 bg-secondary/40 p-3" data-testid={`match-summary-${opportunity.id}`}><div className="flex flex-wrap items-center gap-2"><span className="text-[10px] font-semibold uppercase tracking-[.13em] text-muted-foreground">{t('opportunity.yourMatch')}</span><Pill tone={matchEligibilityTone(eligibility)}>{matchEligibilityLabel(eligibility, t)}</Pill></div>{explanation && <p className="mt-2 line-clamp-2 text-xs leading-5 text-muted-foreground">{explanation}</p>}{Boolean(match?.evidenceIds?.length) && <p className="mt-2 flex items-center gap-1.5 text-[11px] font-medium text-primary"><ShieldCheck aria-hidden="true" className="h-3.5 w-3.5" />{t('match.evidenceLinked')}</p>}</div><div className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border/70 pt-4 text-xs text-muted-foreground"><span className="min-w-0 break-words">{opportunityLocationLabel(opportunity.countries, t)}</span><span className="text-foreground">{deadline}</span></div></Link></Card></div>;
}

const nav: Array<{ href: string; labelKey: TranslationKey; testId: string; icon: typeof Home }> = [
  { href: '/dashboard', labelKey: 'nav.overview', testId: 'overview', icon: Home },
  { href: '/discover', labelKey: 'nav.discover', testId: 'discover', icon: Compass },
  { href: '/saved', labelKey: 'nav.saved', testId: 'saved', icon: Bookmark },
  { href: '/applications', labelKey: 'nav.applications', testId: 'applications', icon: FileCheck2 },
  { href: '/calendar', labelKey: 'nav.calendar', testId: 'calendar', icon: CalendarDays },
  { href: '/notifications', labelKey: 'nav.notifications', testId: 'notifications', icon: Bell },
  { href: '/agent', labelKey: 'nav.researchAgent', testId: 'research-agent', icon: FlaskConical },
];

export function AppShell({ children }: { children: ReactNode }) {
  const [location] = useLocation();
  const [open, setOpen] = useState(false);
  const { data: user } = useGetCurrentAuthUser();
  const { t, formatNumber } = useI18n();
  const notificationParams = { limit: 100 };
  const { data: notifications } = useGetNotifications(notificationParams, { query: { queryKey: getGetNotificationsQueryKey(notificationParams), refetchInterval: 60_000 } });
  const unreadCount = notifications?.filter(item => !item.readAt).length ?? 0;
  const displayName = user?.name || t('common.researcher');
  useEffect(() => {
    if (!open) return;
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [open]);
  return <div className="min-h-[100dvh] min-w-0 bg-background">{open && <button type="button" aria-label={t('common.closeNavigation')} onClick={() => setOpen(false)} className="fixed inset-0 z-30 bg-foreground/25 lg:hidden" />}<aside className={cx('sidebar-surface fixed inset-y-0 left-0 z-40 flex w-[252px] max-w-[calc(100vw-3rem)] flex-col bg-[hsl(var(--sidebar))] px-5 py-6 text-[hsl(var(--sidebar-foreground))] transition-[transform,translate] duration-[var(--motion-nav)] ease-[var(--ease-out)] lg:translate-x-0', open ? 'translate-x-0' : '-translate-x-full')}><div className="mb-12 flex items-center justify-between px-2"><Link href="/" data-testid="link-brand" className="interactive-control press-feedback inline-flex min-h-11 items-center rounded-xl"><Mark /></Link><button type="button" className="interactive-control press-feedback grid h-11 w-11 place-items-center rounded-lg hover:bg-[hsl(var(--sidebar-accent))] hover:text-[hsl(var(--sidebar-foreground))] lg:hidden" onClick={() => setOpen(false)} aria-label={t('common.closeNavigation')} data-testid="button-close-navigation"><X aria-hidden="true" className="h-4 w-4" /></button></div><div className="px-2 text-[10px] font-semibold uppercase tracking-[.18em] text-[hsl(var(--sidebar-foreground)/.55)]">{t('common.yourWorkspace')}</div><nav className="mt-3 min-h-0 flex-1 space-y-1 overflow-y-auto">{nav.map(item => { const active = location === item.href || (item.href !== '/dashboard' && location.startsWith(item.href)); return <Link key={item.href} href={item.href} onClick={() => setOpen(false)} data-testid={`link-nav-${item.testId}`} aria-current={active ? 'page' : undefined} className={cx('interactive-control relative flex min-h-11 items-center gap-3 rounded-xl px-3 py-3 text-sm font-medium before:absolute before:inset-y-2 before:left-0 before:w-0.5 before:rounded-full before:bg-tertiary-on-dark before:opacity-0 before:transition-opacity before:duration-[var(--motion-hover)] before:ease-[var(--ease-out)]', active ? 'bg-[hsl(var(--sidebar-accent))] text-[hsl(var(--sidebar-foreground))] before:opacity-100' : 'text-[hsl(var(--sidebar-foreground)/.68)] hover:bg-[hsl(var(--sidebar-accent)/.7)] hover:text-[hsl(var(--sidebar-foreground))] hover:before:opacity-50')}><item.icon aria-hidden="true" className="h-[17px] w-[17px]" />{t(item.labelKey)}</Link>; })}</nav><div className="mt-auto space-y-1"><Link href="/settings" data-testid="link-nav-settings" className={cx('interactive-control relative flex min-h-11 items-center gap-3 rounded-xl px-3 py-3 text-sm before:absolute before:inset-y-2 before:left-0 before:w-0.5 before:rounded-full before:bg-tertiary-on-dark before:opacity-0 before:transition-opacity before:duration-[var(--motion-hover)] before:ease-[var(--ease-out)]', location === '/settings' ? 'bg-[hsl(var(--sidebar-accent))] text-[hsl(var(--sidebar-foreground))] before:opacity-100' : 'text-[hsl(var(--sidebar-foreground)/.68)] hover:bg-[hsl(var(--sidebar-accent)/.7)] hover:text-[hsl(var(--sidebar-foreground))] hover:before:opacity-50')}><Settings2 aria-hidden="true" className="h-[17px] w-[17px]" />{t('nav.settings')}</Link><div className="mt-5 border-t border-[hsl(var(--sidebar-foreground)/.12)] pt-5"><div className="flex items-center gap-3 px-2"><span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[hsl(var(--sidebar-primary))] font-semibold text-[hsl(var(--sidebar))]">{displayName.slice(0, 1).toUpperCase()}</span><div className="min-w-0"><div className="truncate text-sm font-semibold">{displayName}</div><div className="truncate text-xs text-[hsl(var(--sidebar-foreground)/.55)]">{user?.email || t('common.personalWorkspace')}</div></div><LogOut className="ml-auto h-4 w-4 text-[hsl(var(--sidebar-foreground)/.45)]" /></div></div></div></aside><div className="min-w-0 lg:pl-[252px]"><header className="sticky top-0 z-30 flex h-[72px] items-center justify-between border-b border-border/70 bg-background/90 px-5 backdrop-blur-md transition-colors duration-[var(--motion-hover)] ease-[var(--ease-out)] lg:px-10"><button type="button" className="interactive-control press-feedback grid h-11 w-11 place-items-center rounded-lg hover:bg-tertiary/10 hover:text-tertiary lg:hidden" onClick={() => setOpen(true)} aria-label={t('common.openNavigation')} aria-expanded={open} data-testid="button-open-navigation"><Menu aria-hidden="true" className="h-5 w-5" /></button><div className="hidden items-center gap-2 text-sm text-muted-foreground lg:flex"><span className="h-2 w-2 rounded-full bg-accent pulse-dot" />{t('common.quietTagline')}</div><div className="ml-auto flex min-w-0 items-center gap-2 sm:gap-3"><LanguageSwitcher className="hidden sm:inline-flex" /><Link href="/discover" className="interactive-control hidden min-h-11 items-center gap-2 rounded-xl border border-border px-3 py-2 text-sm text-muted-foreground hover:border-tertiary/40 hover:bg-tertiary/5 hover:text-foreground sm:flex" data-testid="link-header-search"><Search aria-hidden="true" className="h-4 w-4" />{t('common.searchOpportunities')}</Link><Link href="/notifications" className="interactive-control press-feedback relative grid h-11 w-11 shrink-0 place-items-center rounded-full bg-secondary text-primary hover:bg-tertiary/15 hover:text-tertiary" aria-label={unreadCount ? t('notifications.bellUnread', { count: formatNumber(unreadCount) }) : t('nav.notifications')} data-testid="link-header-notifications"><Bell aria-hidden="true" className="h-4 w-4" />{unreadCount > 0 && <span aria-hidden="true" className="absolute right-0.5 top-0.5 min-w-4 rounded-full bg-accent px-1 text-center font-data text-[9px] leading-4 text-foreground">{formatNumber(unreadCount)}</span>}</Link><Link href="/settings" className="interactive-control press-feedback grid h-11 w-11 shrink-0 place-items-center rounded-full bg-secondary text-primary hover:bg-tertiary/15 hover:text-tertiary" aria-label={t('common.openSettings')} data-testid="link-header-settings"><UserRound aria-hidden="true" className="h-4 w-4" /></Link></div></header><main className="mx-auto min-w-0 max-w-[1360px] px-5 py-8 lg:px-10 lg:py-10">{children}</main></div></div>;
}

export function PageHeader({ eyebrow, title, copy, action }: { eyebrow?: string; title: string; copy?: string; action?: ReactNode }) {
  return <div className="mb-8 flex min-w-0 flex-col gap-5 sm:flex-row sm:items-end sm:justify-between"><div className="min-w-0"><div className="mb-3 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[.18em] text-primary">{eyebrow && <><span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />{eyebrow}</>}</div><h1 className="break-words font-display text-4xl leading-none tracking-[-.035em] sm:text-5xl">{title}</h1>{copy && <p className="mt-3 max-w-2xl text-sm leading-6 text-muted-foreground">{copy}</p>}</div>{action}</div>;
}

export function SectionLabel({ children, href, testId }: { children: ReactNode; href?: string; testId?: string }) {
  const { t } = useI18n();
  return <div className="mb-4 flex min-w-0 items-center justify-between gap-3"><h2 className="min-w-0 text-[11px] font-semibold uppercase tracking-[.16em] text-muted-foreground">{children}</h2>{href && <Link href={href} className="interactive-control press-feedback group inline-flex min-h-11 shrink-0 items-center gap-1 text-xs font-semibold text-primary hover:text-tertiary" data-testid={testId ?? 'link-see-all'}>{t('common.seeAll')} <ArrowRight aria-hidden="true" className="h-3.5 w-3.5 transition-[transform,translate] duration-[var(--motion-hover)] ease-[var(--ease-out)] group-hover:translate-x-0.5" /></Link>}</div>;
}

export function DateLine({ date }: { date?: string | null }) {
  const { t, formatDate } = useI18n();
  return <span>{date ? formatDate(date, { month: 'short', day: 'numeric', year: 'numeric' }) : t('common.dateUnconfirmed')}</span>;
}

function LogOut({ className }: { className?: string }) {
  const { signOut } = useClerk();
  const { t } = useI18n();
  const [isPending, setIsPending] = useState(false);
  const [hasError, setHasError] = useState(false);
  const errorId = useId();
  const basePath = import.meta.env.BASE_URL.replace(/\/$/, '');
  const signOutNow = async () => {
    setHasError(false);
    setIsPending(true);
    try {
      await signOut({ redirectUrl: basePath || '/' });
    } catch {
      setHasError(true);
    } finally {
      setIsPending(false);
    }
  };
  return (
    <div className="flex flex-col items-end gap-1">
      <button
        type="button"
        aria-label={isPending ? t('common.signingOut') : t('common.signOut')}
        aria-busy={isPending}
        aria-describedby={hasError ? errorId : undefined}
        title={isPending ? t('common.signingOut') : t('common.signOut')}
        data-testid="button-sign-out"
        className={cx('interactive-control press-feedback grid h-11 w-11 cursor-pointer place-items-center rounded-md hover:bg-[hsl(var(--sidebar-accent))] hover:text-[hsl(var(--sidebar-foreground))]', className)}
        onClick={() => { void signOutNow(); }}
        disabled={isPending}
      >
        {isPending ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : <LogOutIcon aria-hidden="true" className="h-4 w-4" />}
      </button>
      {isPending && <span role="status" className="sr-only">{t('common.signingOut')}</span>}
      {hasError && <span id={errorId} role="alert" className="max-w-28 text-right text-[11px] leading-4 text-[hsl(var(--sidebar-foreground))]">{t('common.signOutError')}</span>}
    </div>
  );
}
