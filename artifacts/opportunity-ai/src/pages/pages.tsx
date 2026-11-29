import { useEffect, useMemo, useRef, useState, type ComponentType } from 'react';
import { Link, useLocation, useParams } from 'wouter';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { ArrowLeft, ArrowUpRight, BarChart3, Bell, BookOpen, Bookmark, CalendarDays, Check, CheckCircle2, ChevronDown, Circle, ClipboardCheck, Clock3, ExternalLink, FileText, FileSearch, Filter, FlaskConical, Globe2, ListChecks, Loader2, LockKeyhole, Pencil, Plus, Search, ShieldCheck, Sparkles, Trash2, X } from 'lucide-react';
import { getCalculateMatchQueryKey, getGetApplicationCalendarQueryKey, getGetApplicationPlanQueryKey, getGetApplicationPlansQueryKey, getGetDashboardQueryKey, getGetNotificationPreferencesQueryKey, getGetNotificationsQueryKey, getGetOpportunityQueryKey, getGetProfileQueryKey, getGetResearchEventsQueryKey, getGetResearchRunQueryKey, getGetSavedOpportunitiesQueryKey, getListOpportunitiesQueryKey, getListResearchRunsQueryKey, useCalculateMatch, useCancelResearchRun, useCreateApplicationDocument, useCreateApplicationPlan, useCreateApplicationTask, useDeleteApplicationDocument, useDeleteApplicationTask, useGetApplicationCalendar, useGetApplicationPlan, useGetApplicationPlans, useGetCurrentAuthUser, useGetDashboard, useGetNotificationPreferences, useGetNotifications, useGetOpportunity, useGetProfile, useGetResearchEvents, useGetResearchRun, useGetSavedOpportunities, useListOpportunities, useListResearchRuns, useMarkNotificationRead, useStartResearch, useUpdateApplicationDocument, useUpdateApplicationPlan, useUpdateApplicationTask, useUpdateNotificationPreferences, useUpsertProfile, type ApplicationDocument, type ApplicationPlan, type ApplicationPlanUpdate, type ApplicationTask, type CalendarEvent, type DocumentCreate, type DocumentUpdate, type Evidence, type MatchResult, type Notification, type NotificationPreferences, type NotificationPreferencesInput, type OpportunityDetails, type ProfileInput, type TaskCreate, type TaskUpdate, type UserProfile } from '@workspace/api-client-react';
import { AppShell, Button, Card, DateLine, EmptyState, ErrorState, LanguageSwitcher, LoadingState, Mark, OpportunityCard, PageHeader, Pill, ProgressBar, SaveButton, SectionLabel, availabilityNoteText, availabilityStatusLabel, availabilityStatusTone, cx, isMissingProfileError, matchEligibilityLabel, matchEligibilityTone, opportunityLocationLabel, opportunityTitleLabel, opportunityTypeLabel, sourcePageLinkLabel } from '@/components/shared';
import { useToast } from '@/hooks/use-toast';
import { ScrollReveal } from '@/components/scroll-reveal';
import { cancellationError, cancelControls, eventsView, localizedResearchEvent, providerMessageKey, runPanelView } from '@/lib/research-state';
import { applicationPlanTitle } from '@/lib/opportunity-display';
import { commitTagValues, tagDraftToValues } from '@/lib/tag-values';
import { useI18n, type TranslationKey } from '@/lib/i18n';

type Translate = ReturnType<typeof useI18n>['t'];

const opportunityTypeValues = [
  'internship',
  'fellowship',
  'scholarship',
  'grant',
  'procurement',
  'hackathon',
  'competition',
  'summer_school',
  'research_program',
  'olympiad',
  'volunteering',
  'other',
] as const;

const defaultDiscoveryStatuses = 'OPEN_NOW,ROLLING_ADMISSIONS';
const discoveryStatusValues = [
  'OPEN_NOW',
  'ROLLING_ADMISSIONS',
  'OPENING_SOON',
  'UPCOMING_CYCLE',
  'CLOSED',
  'EXPIRED',
  'UNVERIFIED',
] as const;

const discoveryCategoryValues: Array<{ value: string; key: TranslationKey }> = [
  { value: 'Hackathons & Startup Programs', key: 'category.hackathonsStartup' },
  { value: 'Summer Schools & Educational Programs', key: 'category.summerSchools' },
  { value: 'Research & Internships', key: 'category.researchInternships' },
  { value: 'Olympiads & Competitions', key: 'category.olympiadsCompetitions' },
  { value: 'Scholarships & Grants', key: 'category.scholarshipsGrants' },
  { value: 'Volunteering & Leadership', key: 'category.volunteeringLeadership' },
  { value: 'Educational Resources & Communities', key: 'category.educationalResources' },
  { value: 'Jobs & Team Recruitment', key: 'category.jobsRecruitment' },
];

const runStatusKeys: Record<string, TranslationKey> = {
  queued: 'research.status.queued',
  running: 'research.status.running',
  completed: 'research.status.completed',
  partial: 'research.status.partial',
  failed: 'research.status.failed',
  cancelled: 'research.status.cancelled',
};

const sourceStatusKeys: Record<string, TranslationKey> = {
  queued: 'research.sourceStatus.queued',
  running: 'research.sourceStatus.running',
  completed: 'research.sourceStatus.completed',
  partial: 'research.sourceStatus.partial',
  failed: 'research.sourceStatus.failed',
  cancelled: 'research.sourceStatus.cancelled',
  skipped: 'research.sourceStatus.skipped',
};

const priorityKeys: Record<string, TranslationKey> = {
  high: 'plans.priorityHigh',
  medium: 'plans.priorityMedium',
  low: 'plans.priorityLow',
};

const applicationStatusValues = ['interested', 'preparing', 'ready_to_submit', 'submitted', 'interview', 'accepted', 'rejected', 'withdrawn'] as const;
const applicationStatusKeys: Record<string, TranslationKey> = {
  interested: 'plans.status.interested',
  preparing: 'plans.status.preparing',
  ready_to_submit: 'plans.status.readyToSubmit',
  submitted: 'plans.status.submitted',
  interview: 'plans.status.interview',
  accepted: 'plans.status.accepted',
  rejected: 'plans.status.rejected',
  withdrawn: 'plans.status.withdrawn',
};
const taskStatusValues = ['todo', 'in_progress', 'completed', 'blocked'] as const;
const taskStatusKeys: Record<string, TranslationKey> = {
  todo: 'plans.taskStatus.todo',
  in_progress: 'plans.taskStatus.inProgress',
  completed: 'plans.taskStatus.completed',
  blocked: 'plans.taskStatus.blocked',
};
const calendarKindKeys: Record<string, TranslationKey> = {
  deadline: 'calendar.kind.deadline',
  task: 'calendar.kind.task',
  interview: 'calendar.kind.interview',
  program_start: 'calendar.kind.programStart',
  program_end: 'calendar.kind.programEnd',
  reminder: 'calendar.kind.reminder',
};
const notificationKindKeys: Record<string, TranslationKey> = {
  deadline_reminder: 'notifications.kind.deadlineReminder',
  deadline_changed: 'notifications.kind.deadlineChanged',
  reopened: 'notifications.kind.reopened',
  task_due: 'notifications.kind.taskDue',
  interview_reminder: 'notifications.kind.interviewReminder',
  new_matching: 'notifications.kind.newMatching',
  application_status: 'notifications.kind.applicationStatus',
};
const notificationCategoryKeys: Record<string, TranslationKey> = {
  deadlines: 'notifications.category.deadlines',
  applications: 'notifications.category.applications',
  tasks: 'notifications.category.tasks',
  opportunities: 'notifications.category.opportunities',
};
const notificationCategoryValues = ['deadlines', 'applications', 'tasks', 'opportunities'] as const;
const proficiencyValues = ['basic', 'intermediate', 'advanced', 'native'] as const;
const proficiencyKeys: Record<string, TranslationKey> = {
  basic: 'proficiency.basic',
  intermediate: 'proficiency.intermediate',
  advanced: 'proficiency.advanced',
  native: 'proficiency.native',
};
const participationValues = ['no_preference', 'online', 'offline', 'hybrid'] as const;
const participationKeys: Record<string, TranslationKey> = {
  no_preference: 'profile.participation.noPreference',
  online: 'profile.participation.online',
  offline: 'profile.participation.offline',
  hybrid: 'profile.participation.hybrid',
};
const fundingPreferenceValues = ['no_preference', 'fully_funded', 'partially_funded', 'tuition_free', 'paid', 'funding_required'] as const;
const fundingPreferenceKeys: Record<string, TranslationKey> = {
  no_preference: 'profile.funding.noPreference',
  fully_funded: 'profile.funding.fullyFunded',
  partially_funded: 'profile.funding.partiallyFunded',
  tuition_free: 'profile.funding.tuitionFree',
  paid: 'profile.funding.paid',
  funding_required: 'profile.funding.fundingRequired',
};
const discoverySortValues = ['newest', 'deadline', 'recommended'] as const;
const discoverySortKeys: Record<string, TranslationKey> = {
  newest: 'discovery.sortNewest',
  deadline: 'discovery.sortDeadline',
  recommended: 'discovery.sortRecommended',
};
const APP_TIMEZONE = 'Asia/Almaty';
const iconButtonClass = 'interactive-control press-feedback grid h-11 w-11 shrink-0 place-items-center rounded-xl border border-border bg-card text-muted-foreground hover:border-tertiary/50 hover:bg-tertiary/5 hover:text-tertiary focus:border-tertiary focus:outline-none focus:ring-2 focus:ring-tertiary/10 disabled:cursor-not-allowed disabled:opacity-50';

function knownValueLabel(value: string, keys: Record<string, TranslationKey>, t: Translate): string {
  const key = keys[value];
  return key ? t(key) : value;
}

function PublicHeader() {
  const { t } = useI18n();
  return (
    <header className="mx-auto flex max-w-7xl items-center justify-between px-6 py-6 lg:px-10">
      <Link href="/" data-testid="link-public-brand" className="interactive-control press-feedback inline-flex rounded-xl"><Mark /></Link>
      <div className="flex items-center gap-3">
        <LanguageSwitcher className="hidden sm:inline-flex" />
        <Link href="/dashboard" className="interactive-control hidden px-3 py-2 text-sm font-medium text-muted-foreground hover:text-foreground sm:block" data-testid="link-public-dashboard">{t('nav.openWorkspace')}</Link>
        <Link href="/onboarding" className="interactive-control press-feedback ring-1 ring-inset ring-transparent rounded-xl bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground shadow-sm hover:-translate-y-0.5 hover:ring-tertiary/30 hover:shadow-md" data-testid="link-public-start">{t('nav.beginProfile')} <ArrowUpRight className="ml-1 inline h-4 w-4" /></Link>
      </div>
    </header>
  );
}

export function LandingPage() {
  const { t } = useI18n();
  return (
    <div className="min-h-[100dvh] overflow-hidden bg-background">
      <PublicHeader />
      <main>
        <section className="relative mx-auto grid max-w-7xl items-center gap-16 px-6 pb-24 pt-16 lg:grid-cols-[1.03fr_.97fr] lg:px-10 lg:pb-32 lg:pt-24">
          <div className="relative z-10 rise-in">
            <Pill tone="amber">{t('landing.researchWithReceipts')}</Pill>
            <h1 className="mt-6 max-w-3xl font-display text-6xl leading-[.95] tracking-[-.055em] text-balance sm:text-7xl lg:text-[92px]">{t('landing.heroTitle')} <em className="text-primary">{t('landing.heroTitleAccent')}</em></h1>
            <p className="mt-7 max-w-xl text-lg leading-8 text-muted-foreground">{t('landing.heroCopy')}</p>
            <div className="mt-9 flex flex-wrap items-center gap-3">
              <Link href="/onboarding" className="interactive-control press-feedback ring-1 ring-inset ring-transparent inline-flex items-center gap-2 rounded-xl bg-primary px-5 py-3.5 text-sm font-semibold text-primary-foreground shadow-lg shadow-primary/15 hover:-translate-y-0.5 hover:ring-tertiary/30 hover:shadow-primary/25" data-testid="link-hero-cta">{t('landing.startProfile')} <ArrowRightIcon /></Link>
              <a href="#how-it-works" className="interactive-control press-feedback rounded-xl px-4 py-3.5 text-sm font-semibold text-muted-foreground hover:bg-tertiary/10 hover:text-tertiary" data-testid="link-how-it-works">{t('landing.seeHowItWorks')}</a>
            </div>
            <div className="mt-12 flex items-center gap-8 border-t border-border/80 pt-5 text-xs text-muted-foreground">
              <span><strong className="font-data text-foreground">01</strong> {t('landing.stepTell')}</span>
              <span><strong className="font-data text-foreground">02</strong> {t('landing.stepInspect')}</span>
              <span><strong className="font-data text-foreground">03</strong> {t('landing.stepMove')}</span>
            </div>
          </div>
          <div className="relative rise-in stagger-2">
            <div className="absolute -right-12 -top-12 h-48 w-48 rounded-full bg-accent/20 blur-3xl" />
            <div className="relative rotate-[2deg] rounded-[28px] border border-primary/20 bg-[hsl(var(--sidebar))] p-3 shadow-2xl shadow-primary/20">
              <div className="rounded-[20px] bg-card p-5 sm:p-7">
                <div className="flex items-center justify-between border-b border-border pb-5">
                  <div><p className="font-data text-[10px] uppercase tracking-[.16em] text-primary">{t('landing.evidenceWorkflow')}</p><h2 className="mt-2 font-display text-2xl">{t('landing.resultTitle')}</h2></div>
                  <div className="grid h-11 w-11 place-items-center rounded-xl bg-secondary text-primary"><ShieldCheck className="h-5 w-5" /></div>
                </div>
                <p className="mt-5 text-sm leading-6 text-muted-foreground">{t('landing.resultDisclaimer')}</p>
                <div className="mt-5 space-y-3 border-t border-border pt-5">
                  <div className="flex items-center justify-between gap-3 text-sm"><span className="text-muted-foreground">{t('landing.sourcePage')}</span><span className="font-medium">{t('landing.retrievedAndLinked')}</span></div>
                  <div className="flex items-center justify-between gap-3 text-sm"><span className="text-muted-foreground">{t('landing.eligibility')}</span><span className="font-medium">{t('landing.eligibilityUnknown')}</span></div>
                  <div className="flex items-center justify-between gap-3 text-sm"><span className="text-muted-foreground">{t('landing.deadlineAndCost')}</span><span className="font-medium">{t('landing.detailsUnknown')}</span></div>
                </div>
                <div className="mt-6 flex items-center gap-2 rounded-xl border border-primary/20 bg-primary/5 p-3 text-sm font-medium"><ShieldCheck className="h-4 w-4 shrink-0 text-primary" />{t('landing.everyFieldNeedsEvidence')}</div>
              </div>
            </div>
            <div className="absolute -bottom-8 -left-8 w-52 rounded-2xl border border-border bg-card p-4 shadow-xl">
              <div className="flex items-center gap-2 text-xs font-semibold"><span className="grid h-6 w-6 place-items-center rounded-full bg-accent/30 text-primary"><Check className="h-3.5 w-3.5" /></span>{t('landing.prepareThenVerify')}</div>
              <p className="mt-2 text-xs leading-5 text-muted-foreground">{t('landing.researchStartingPoint')}</p>
            </div>
          </div>
        </section>
        <ScrollReveal>
          <section id="how-it-works" className="border-y border-border/70 bg-secondary/30">
            <div className="mx-auto grid max-w-7xl gap-px px-6 py-16 lg:grid-cols-3 lg:px-10 lg:py-20">
              <Step number="01" title={t('landing.howProfileTitle')} copy={t('landing.howProfileCopy')} icon={BookOpen} />
              <Step number="02" title={t('landing.howFitTitle')} copy={t('landing.howFitCopy')} icon={BarChart3} />
              <Step number="03" title={t('landing.howPlanTitle')} copy={t('landing.howPlanCopy')} icon={CheckCircle2} />
            </div>
          </section>
        </ScrollReveal>
        <ScrollReveal delay={60}>
          <section className="mx-auto max-w-7xl px-6 py-24 lg:px-10">
            <div className="grid gap-12 lg:grid-cols-[.7fr_1.3fr]">
              <div><Pill tone="teal">{t('landing.betterHabit')}</Pill><h2 className="mt-5 max-w-md font-display text-4xl leading-tight tracking-[-.035em]">{t('landing.informedYeses')}</h2></div>
              <div className="grid gap-4 sm:grid-cols-2">
                <Feature title={t('landing.realSourcesTitle')} copy={t('landing.realSourcesCopy')} />
                <Feature title={t('landing.honestUncertaintyTitle')} copy={t('landing.honestUncertaintyCopy')} />
                <Feature title={t('landing.boundedAgentTitle')} copy={t('landing.boundedAgentCopy')} />
                <Feature title={t('landing.yourPaceTitle')} copy={t('landing.yourPaceCopy')} />
              </div>
            </div>
          </section>
        </ScrollReveal>
        <ScrollReveal>
          <section className="mx-6 mb-10 rounded-[28px] bg-[hsl(var(--sidebar))] px-7 py-14 text-[hsl(var(--sidebar-foreground))] sm:px-12 lg:mx-10 lg:px-20">
            <div className="mx-auto flex max-w-5xl flex-col items-start justify-between gap-8 sm:flex-row sm:items-end">
              <div><p className="font-data text-xs uppercase tracking-[.18em] text-[hsl(var(--sidebar-primary))]">{t('landing.nextMoveEyebrow')}</p><h2 className="mt-4 max-w-xl font-display text-4xl leading-tight sm:text-5xl">{t('landing.futureTitle')}</h2></div>
              <Link href="/onboarding" className="interactive-control press-feedback inline-flex items-center gap-2 rounded-xl bg-[hsl(var(--sidebar-primary))] px-5 py-3.5 text-sm font-semibold text-[hsl(var(--sidebar))] hover:brightness-105" data-testid="link-bottom-cta">{t('nav.beginProfile')} <ArrowRightIcon /></Link>
            </div>
          </section>
        </ScrollReveal>
      </main>
      <footer className="mx-auto flex max-w-7xl items-center justify-between px-6 pb-8 text-xs text-muted-foreground lg:px-10"><Mark small /><span>{t('landing.footer')}</span></footer>
    </div>
  );
}

function ArrowRightIcon() { return <ArrowUpRight className="h-4 w-4" />; }
function Step({ number, title, copy, icon: Icon }: { number: string; title: string; copy: string; icon: ComponentType<{ className?: string }> }) {
  return <div className="bg-background/60 p-7 first:rounded-l-2xl last:rounded-r-2xl"><div className="flex items-center justify-between text-primary"><span className="font-data text-xs">{number}</span><Icon className="h-5 w-5" /></div><h3 className="mt-12 font-display text-2xl">{title}</h3><p className="mt-3 text-sm leading-6 text-muted-foreground">{copy}</p></div>;
}
function Feature({ title, copy }: { title: string; copy: string }) {
  return <div className="rounded-2xl border border-border bg-card p-6"><div className="mb-5 h-2 w-10 rounded-full bg-accent" /><h3 className="font-display text-xl">{title}</h3><p className="mt-2 text-sm leading-6 text-muted-foreground">{copy}</p></div>;
}

function emptyProfileInput(): ProfileInput {
  return {
    displayName: '',
    age: null,
    dateOfBirth: null,
    citizenship: null,
    country: '',
    graduationYear: null,
    educationLevel: '',
    fields: [],
    careerInterests: [],
    skills: [],
    languages: [],
    languageProficiency: [],
    goals: [],
    preferredTypes: [],
    preferredCountries: [],
    participationPreference: 'no_preference',
    fundingPreference: 'no_preference',
    budgetPreference: 'No preference',
    deadlinePreference: null,
    timezone: APP_TIMEZONE,
  };
}

function profileToForm(profile: UserProfile): ProfileInput {
  return {
    displayName: profile.displayName,
    age: profile.age,
    dateOfBirth: profile.dateOfBirth,
    citizenship: profile.citizenship,
    country: profile.country,
    graduationYear: profile.graduationYear,
    educationLevel: profile.educationLevel,
    fields: [...profile.fields],
    careerInterests: [...profile.careerInterests],
    skills: [...profile.skills],
    languages: [...profile.languages],
    languageProficiency: profile.languageProficiency.map(item => ({ ...item })),
    goals: [...profile.goals],
    preferredTypes: [...profile.preferredTypes],
    preferredCountries: [...profile.preferredCountries],
    participationPreference: profile.participationPreference,
    fundingPreference: profile.fundingPreference,
    budgetPreference: profile.budgetPreference,
    deadlinePreference: profile.deadlinePreference,
    timezone: profile.timezone || APP_TIMEZONE,
  };
}

export function OnboardingPage() {
  const [, setLocation] = useLocation();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { t } = useI18n();
  const { data: profile, isLoading, isError, error, refetch } = useGetProfile();
  const save = useUpsertProfile();
  const [form, setForm] = useState<ProfileInput>(emptyProfileInput);
  const [step, setStep] = useState(0);
  const [feedback, setFeedback] = useState<'idle' | 'saved' | 'error'>('idle');
  const steps: TranslationKey[] = ['onboarding.stepBasics', 'onboarding.stepSignal', 'onboarding.stepCompass'];
  useEffect(() => {
    if (profile) setForm(profileToForm(profile));
  }, [profile]);
  if (isLoading) return <div className="mx-auto max-w-xl px-6 py-20"><LoadingState label={t('onboarding.loadingProfile')} /></div>;
  if (isError && !isMissingProfileError(error)) return <div className="mx-auto max-w-xl px-6 py-20"><ErrorState title={t('errors.profileLoad')} onRetry={() => { void refetch(); }} /></div>;
  const submit = () => {
    setFeedback('idle');
    save.mutate({ data: profileInputWithCommittedTags(form) }, {
      onSuccess: () => {
        invalidateProfileQueries(queryClient);
        setFeedback('saved');
        toast({ title: t('onboarding.savedStatus') });
        setLocation('/dashboard');
      },
      onError: () => setFeedback('error'),
    });
  };
  return (
    <div className="min-h-[100dvh] bg-background paper-grid">
      <div className="mx-auto max-w-5xl px-6 py-8 lg:px-10">
        <div className="flex items-center justify-between gap-3">
          <Link href="/" data-testid="link-onboarding-brand" className="interactive-control press-feedback inline-flex rounded-xl"><Mark /></Link>
          <div className="flex items-center gap-3">
            <LanguageSwitcher className="hidden sm:inline-flex" />
            <Link href="/dashboard" className="interactive-control press-feedback relative rounded-lg px-2 py-1 text-sm text-muted-foreground after:absolute after:inset-[-8px] after:content-[''] hover:bg-tertiary/10 hover:text-tertiary" data-testid="link-skip-onboarding">{t('onboarding.skip')}</Link>
          </div>
        </div>
        <div className="mx-auto mt-16 max-w-3xl">
          <div className="mb-10 flex items-center gap-2">
            {steps.map((labelKey, index) => <div key={labelKey} className="flex flex-1 items-center gap-2"><span className={cx('grid h-8 w-8 shrink-0 place-items-center rounded-full border text-xs font-semibold', index <= step ? 'border-primary bg-primary text-primary-foreground' : 'border-border text-muted-foreground')}>{index < step ? <Check className="h-4 w-4" /> : index + 1}</span><span className={cx('hidden text-xs font-semibold sm:block', index <= step ? 'text-foreground' : 'text-muted-foreground')}>{t(labelKey)}</span>{index < 2 && <div className={cx('h-px flex-1', index < step ? 'bg-primary' : 'bg-border')} />}</div>)}
          </div>
          <Card className="p-7 sm:p-10">
            <div className="mb-8">
              <Pill tone="teal">{t('onboarding.profileEyebrow')}</Pill>
              <h1 className="mt-4 font-display text-4xl tracking-[-.035em]">{step === 0 ? t('onboarding.basicsTitle') : step === 1 ? t('onboarding.signalTitle') : t('onboarding.compassTitle')}</h1>
              <p className="mt-3 text-sm leading-6 text-muted-foreground">{step === 0 ? t('onboarding.basicsCopy') : step === 1 ? t('onboarding.signalCopy') : t('onboarding.compassCopy')}</p>
            </div>
            {step === 0 && <div className="grid gap-5 sm:grid-cols-2">
              <Field label={t('onboarding.nameLabel')} value={form.displayName} onChange={value => setForm({ ...form, displayName: value })} placeholder={t('common.yourNamePlaceholder')} testId="input-display-name" />
              <Field label={t('onboarding.locationLabel')} value={form.country} onChange={value => setForm({ ...form, country: value })} placeholder={t('common.countryPlaceholder')} testId="input-country" />
              <Field label={t('common.educationLevel')} value={form.educationLevel} onChange={value => setForm({ ...form, educationLevel: value })} placeholder={t('onboarding.educationPlaceholder')} testId="input-education" />
              <Field label={t('onboarding.ageOptionalLabel')} value={form.age?.toString() || ''} onChange={value => setForm({ ...form, age: value ? Number(value) : null })} placeholder={t('common.agePlaceholder')} type="number" min={10} max={100} testId="input-age" />
              <Field label={`${t('profile.citizenship')} (${t('common.optional')})`} value={form.citizenship || ''} onChange={value => setForm({ ...form, citizenship: value.trim() ? value : null })} placeholder={t('profile.citizenshipPlaceholder')} testId="input-citizenship" />
              <Field label={`${t('profile.graduationYear')} (${t('common.optional')})`} value={form.graduationYear?.toString() || ''} onChange={value => setForm({ ...form, graduationYear: value ? Number(value) : null })} placeholder={t('profile.graduationYearPlaceholder')} type="number" min={2020} max={2100} testId="input-graduation-year" />
            </div>}
            {step === 1 && <div className="space-y-5">
              <TagField label={t('onboarding.fieldsLabel')} value={form.fields} onChange={value => setForm({ ...form, fields: value })} placeholder={t('onboarding.fieldsPlaceholder')} testId="input-fields" />
              <TagField label={`${t('profile.careerInterests')} (${t('common.optional')})`} value={form.careerInterests || []} onChange={value => setForm({ ...form, careerInterests: value })} placeholder={t('profile.careerInterestsPlaceholder')} testId="input-career-interests" />
              <TagField label={t('onboarding.skillsLabel')} value={form.skills} onChange={value => setForm({ ...form, skills: value })} placeholder={t('onboarding.skillsPlaceholder')} testId="input-skills" />
              <TagField label={t('onboarding.languagesLabel')} value={form.languages} onChange={value => setForm({ ...form, languages: value })} placeholder={t('onboarding.languagesPlaceholder')} testId="input-languages" />
              <LanguageProficiencyField value={form.languageProficiency || []} onChange={value => setForm({ ...form, languageProficiency: value })} testId="onboarding-language-proficiency" />
              <TagField label={t('onboarding.goalsLabel')} value={form.goals} onChange={value => setForm({ ...form, goals: value })} placeholder={t('onboarding.goalsPlaceholder')} testId="input-goals" />
            </div>}
            {step === 2 && <div className="space-y-5">
              <TagField label={t('onboarding.typesLabel')} value={form.preferredTypes} onChange={value => setForm({ ...form, preferredTypes: value })} placeholder={t('onboarding.typesPlaceholder')} testId="input-preferred-types" />
              <TagField label={t('onboarding.countriesLabel')} value={form.preferredCountries} onChange={value => setForm({ ...form, preferredCountries: value })} placeholder={t('onboarding.countriesPlaceholder')} testId="input-preferred-countries" />
              <div className="grid gap-5 sm:grid-cols-2">
                <SelectField label={t('profile.participationPreference')} value={form.participationPreference || 'no_preference'} options={participationValues.map(value => ({ value, label: knownValueLabel(value, participationKeys, t) }))} onChange={value => setForm({ ...form, participationPreference: value as ProfileInput['participationPreference'] })} testId="select-participation" />
                <SelectField label={t('profile.fundingPreference')} value={form.fundingPreference || 'no_preference'} options={fundingPreferenceValues.map(value => ({ value, label: knownValueLabel(value, fundingPreferenceKeys, t) }))} onChange={value => setForm({ ...form, fundingPreference: value as ProfileInput['fundingPreference'] })} testId="select-funding" />
                <Field label={t('profile.timezone')} value={form.timezone || APP_TIMEZONE} onChange={value => setForm({ ...form, timezone: value })} placeholder={t('profile.timezonePlaceholder')} testId="input-timezone" />
                <SelectField label={t('onboarding.budgetLabel')} value={form.budgetPreference} options={[{ value: 'No preference', label: t('common.noPreference') }, { value: 'Free only', label: t('preference.freeOnly') }, { value: 'Paid preferred', label: t('preference.paidPreferred') }]} onChange={value => setForm({ ...form, budgetPreference: value })} testId="select-budget" />
                <SelectField label={t('onboarding.deadlineLabel')} value={form.deadlinePreference || 'No preference'} options={[{ value: 'No preference', label: t('common.noPreference') }, { value: 'Within 30 days', label: t('preference.within30Days') }, { value: 'Within 90 days', label: t('preference.within90Days') }]} onChange={value => setForm({ ...form, deadlinePreference: value === 'No preference' ? null : value })} testId="select-deadline" />
              </div>
            </div>}
            <div className="mt-10 flex items-center justify-between border-t border-border pt-6">
              <Button variant="quiet" disabled={step === 0} onClick={() => setStep(value => value - 1)} data-testid="button-onboarding-back">{t('common.back')}</Button>
              {step < 2 ? <Button onClick={() => setStep(value => value + 1)} data-testid="button-onboarding-next">{t('common.continue')} <ArrowUpRight className="h-4 w-4" /></Button> : <Button onClick={submit} disabled={save.isPending || !form.displayName || !form.country || !form.educationLevel} aria-busy={save.isPending} data-testid="button-save-profile">{save.isPending ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : <Check aria-hidden="true" className="h-4 w-4" />}{save.isPending ? t('common.saving') : t('onboarding.saveProfile')}</Button>}
            </div>
            {feedback === 'error' && <p role="alert" className="mt-5 rounded-xl border border-destructive/20 bg-destructive/5 p-3 text-sm leading-6 text-destructive">{t('onboarding.saveError')}</p>}
            {feedback === 'saved' && <p role="status" className="mt-5 rounded-xl border border-primary/20 bg-primary/5 p-3 text-sm leading-6 text-primary">{t('onboarding.savedStatus')}</p>}
          </Card>
        </div>
      </div>
    </div>
  );
}

function Field({ label, value, onChange, placeholder, type = 'text', testId, min, max }: { label: string; value: string; onChange: (value: string) => void; placeholder: string; type?: string; testId: string; min?: number; max?: number }) {
  return <label className="min-w-0 space-y-2 text-sm font-semibold"><span>{label}</span><input data-testid={testId} value={value} onChange={event => onChange(event.target.value)} placeholder={placeholder} type={type} min={min} max={max} className="interactive-control w-full rounded-xl border border-input bg-background px-3.5 py-3 font-normal outline-none focus:border-tertiary focus:ring-2 focus:ring-tertiary/10" /></label>;
}

function LanguageProficiencyField({ value, onChange, testId }: { value: NonNullable<ProfileInput['languageProficiency']>; onChange: (value: NonNullable<ProfileInput['languageProficiency']>) => void; testId: string }) {
  const { t } = useI18n();
  const update = (index: number, key: 'language' | 'level', next: string) => {
    onChange(value.map((item, itemIndex) => itemIndex === index ? { ...item, [key]: next } : item));
  };
  return (
    <fieldset className="min-w-0 space-y-3">
      <legend className="text-sm font-semibold">{t('profile.languageProficiency')}</legend>
      <p className="text-xs font-normal leading-5 text-muted-foreground">{t('profile.languageProficiencyHint')}</p>
      {value.map((item, index) => <div key={index} className="grid min-w-0 gap-3 rounded-xl border border-border bg-secondary/30 p-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_44px] sm:items-end">
        <Field label={t('profile.languageName')} value={item.language} onChange={next => update(index, 'language', next)} placeholder={t('profile.languageNamePlaceholder')} testId={`${testId}-language-${index}`} />
        <SelectField label={t('profile.proficiency')} value={item.level} options={proficiencyValues.map(level => ({ value: level, label: knownValueLabel(level, proficiencyKeys, t) }))} onChange={next => update(index, 'level', next)} testId={`${testId}-level-${index}`} />
        <button type="button" className={iconButtonClass} aria-label={`${t('profile.removeLanguage')} ${index + 1}`} onClick={() => onChange(value.filter((_, itemIndex) => itemIndex !== index))} data-testid={`${testId}-remove-${index}`}><Trash2 aria-hidden="true" className="h-4 w-4" /></button>
      </div>)}
      <Button type="button" variant="outline" onClick={() => onChange([...value, { language: '', level: 'basic' }])} data-testid={`${testId}-add`}><Plus aria-hidden="true" className="h-4 w-4" />{t('profile.addLanguage')}</Button>
    </fieldset>
  );
}

function profileInputWithCommittedTags(form: ProfileInput): ProfileInput {
  return {
    ...form,
    citizenship: form.citizenship?.trim() || null,
    fields: commitTagValues(form.fields),
    careerInterests: commitTagValues(form.careerInterests || []),
    skills: commitTagValues(form.skills),
    languages: commitTagValues(form.languages),
    languageProficiency: (form.languageProficiency || []).filter(item => item.language.trim()).map(item => ({ language: item.language.trim(), level: item.level })),
    goals: commitTagValues(form.goals),
    preferredTypes: commitTagValues(form.preferredTypes),
    preferredCountries: commitTagValues(form.preferredCountries),
    participationPreference: form.participationPreference || 'no_preference',
    timezone: form.timezone?.trim() || APP_TIMEZONE,
  };
}

function invalidateProfileQueries(queryClient: QueryClient) {
  void queryClient.invalidateQueries({ queryKey: getGetProfileQueryKey() });
  void queryClient.invalidateQueries({ queryKey: getGetDashboardQueryKey() });
  void queryClient.invalidateQueries({ queryKey: getGetSavedOpportunitiesQueryKey() });
  // Lists, details, and matches use distinct generated keys; cover all three.
  void queryClient.invalidateQueries({
    predicate: query => {
      const path = String(query.queryKey[0]);
      return path === '/api/opportunities'
        || /^\/api\/opportunities\/[^/]+$/.test(path)
        || /^\/api\/opportunities\/[^/]+\/match$/.test(path);
    },
  });
}

function TagField({ label, value, onChange, placeholder, testId }: { label: string; value: string[]; onChange: (value: string[]) => void; placeholder: string; testId: string }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(() => value.join(', '));
  const editing = useRef(false);
  useEffect(() => {
    if (!editing.current) setDraft(value.join(', '));
  }, [value]);
  const commit = () => {
    editing.current = false;
    const committed = commitTagValues(tagDraftToValues(draft));
    setDraft(committed.join(', '));
    onChange(committed);
  };
  return <label className="block space-y-2 text-sm font-semibold"><span>{label}</span><input data-testid={testId} value={draft} onFocus={() => { editing.current = true; }} onChange={event => { editing.current = true; const nextDraft = event.target.value; setDraft(nextDraft); onChange(tagDraftToValues(nextDraft)); }} onBlur={commit} placeholder={placeholder} className="interactive-control w-full rounded-xl border border-input bg-background px-3.5 py-3 font-normal outline-none focus:border-tertiary focus:ring-2 focus:ring-tertiary/10" /><span className="block text-xs font-normal text-muted-foreground">{t('common.separateItemsWithCommas')}</span></label>;
}

function SelectField({ label, value, options, onChange, testId }: { label: string; value: string; options: Array<{ value: string; label: string }>; onChange: (value: string) => void; testId: string }) {
  return <label className="space-y-2 text-sm font-semibold"><span>{label}</span><select data-testid={testId} value={value} onChange={event => onChange(event.target.value)} className="interactive-control w-full rounded-xl border border-input bg-background px-3.5 py-3 font-normal outline-none focus:border-tertiary focus:ring-2 focus:ring-tertiary/10">{options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>;
}

export function DashboardPage() {
  const { t, plural, formatDate, formatNumber } = useI18n();
  const { data, isLoading, isError, refetch } = useGetDashboard();
  const profile = data?.profile;
  if (isLoading) return <AppShell><LoadingState label={t('dashboard.loading')} /></AppShell>;
  if (isError || !data) return <AppShell><ErrorState onRetry={() => refetch()} /></AppShell>;
  const taskProgress = data.taskCount ? Math.round((data.completedTaskCount / data.taskCount) * 100) : 0;
  return (
    <AppShell>
      <PageHeader
        eyebrow={t('dashboard.eyebrow')}
        title={profile ? t('dashboard.greeting', { name: profile.displayName.split(' ')[0] }) : t('dashboard.title')}
        copy={t('dashboard.copy')}
        action={<Link href="/discover" className="interactive-control press-feedback ring-1 ring-inset ring-transparent inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-3 text-sm font-semibold text-primary-foreground hover:-translate-y-0.5 hover:ring-tertiary/30 hover:shadow-md" data-testid="link-dashboard-discover"><Search className="h-4 w-4" />{t('dashboard.findOpportunities')}</Link>}
      />
      <div className="grid gap-4 sm:grid-cols-3">
        <Metric label={t('dashboard.savedMetric')} value={formatNumber(data.savedCount)} detail={t('dashboard.savedMetricDetail')} icon={BookmarkIcon} />
        <Metric label={t('dashboard.deadlinesMetric')} value={formatNumber(data.upcomingCount)} detail={t('dashboard.deadlinesMetricDetail')} icon={Clock3} />
        <Metric label={t('dashboard.progressMetric')} value={`${formatNumber(taskProgress)}%`} detail={plural('dashboard.taskProgress', data.taskCount, { completed: formatNumber(data.completedTaskCount), total: formatNumber(data.taskCount) })} icon={CheckCircle2} />
      </div>
      <div className="mt-10 grid gap-10 lg:grid-cols-[1.35fr_.65fr]">
        <div>
          <SectionLabel href="/discover" testId="link-see-dashboard-research">{t('dashboard.fromResearch')}</SectionLabel>
          {data.recommended?.length ? <div className="grid gap-4 sm:grid-cols-2">{data.recommended.slice(0, 4).map(item => <OpportunityCard key={item.id} opportunity={item} compact />)}</div> : <EmptyState title={t('dashboard.emptyTitle')} copy={t('dashboard.emptyCopy')} action={<Link href="/onboarding" className="interactive-control press-feedback mt-2 inline-flex items-center gap-1 rounded-lg text-sm font-semibold text-primary hover:text-tertiary" data-testid="link-dashboard-profile">{t('dashboard.completeProfile')} <ArrowUpRight className="inline h-3.5 w-3.5" /></Link>} />}
        </div>
        <div className="space-y-8">
          <div>
            <SectionLabel href="/discover" testId="link-see-dashboard-deadlines">{t('dashboard.comingUp')}</SectionLabel>
            <Card className="divide-y divide-border/70">
              {data.upcomingDeadlines?.slice(0, 4).map(item => <Link href={`/opportunities/${item.id}`} key={item.id} className="interactive-control press-feedback block p-4 hover:bg-tertiary/5" data-testid={`link-deadline-${item.id}`}><div className="flex items-start justify-between gap-3"><div><p className="text-sm font-semibold leading-5">{opportunityTitleLabel(item.title, t)}</p><p className="mt-1 text-xs text-muted-foreground">{item.organizerName}</p></div><span className="shrink-0 rounded-lg bg-accent/20 px-2 py-1 font-data text-[10px] text-foreground">{item.deadline ? formatDate(item.deadline, { month: 'short', day: 'numeric' }) : item.deadlineType === 'rolling' ? t('common.rolling') : t('common.unknown')}</span></div></Link>)}
              {!data.upcomingDeadlines?.length && <p className="p-5 text-sm text-muted-foreground">{t('dashboard.noDeadlines')}</p>}
            </Card>
          </div>
          <div>
            <SectionLabel>{t('dashboard.recentAgentActivity')}</SectionLabel>
            <Card className="p-5">{data.recentActivity?.length ? <div className="space-y-4">{data.recentActivity.slice(0, 4).map(event => <ActivityRow key={event.id} event={event} status={event.status} date={event.createdAt} />)}</div> : <p className="text-sm leading-6 text-muted-foreground">{t('dashboard.noRecentActivity')}</p>}</Card>
          </div>
        </div>
      </div>
    </AppShell>
  );
}

function BookmarkIcon() { return <BookOpen className="h-4 w-4" />; }
function Metric({ label, value, detail, icon: Icon }: { label: string; value: string | number; detail: string; icon: ComponentType<{ className?: string }> }) {
  return <Card className="relative overflow-hidden p-5"><div className="flex items-start justify-between"><div><p className="text-xs font-semibold uppercase tracking-[.1em] text-muted-foreground">{label}</p><p className="mt-4 font-display text-4xl">{value}</p><p className="mt-1 text-xs text-muted-foreground">{detail}</p></div><span className="grid h-9 w-9 place-items-center rounded-xl bg-secondary text-primary"><Icon className="h-4 w-4" /></span></div></Card>;
}
function ActivityRow({ event, status, date }: { event: { kind: string; message: string; metadata?: Record<string, unknown> }; status: string; date: string }) {
  const { t, formatDate } = useI18n();
  const message = localizedResearchEvent(event, t);
  return <div className="flex gap-3"><span className={cx('mt-1.5 h-2 w-2 shrink-0 rounded-full', status === 'completed' ? 'bg-primary' : 'bg-accent')} /><div className="min-w-0"><p className="text-sm leading-5">{message}</p><p className="mt-1 text-[11px] text-muted-foreground">{formatDate(date, { month: 'short', day: 'numeric' })}</p></div></div>;
}

export function DiscoverPage() {
  const { t, plural, formatNumber } = useI18n();
  const pageSize = 24;
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [type, setType] = useState('');
  const [statuses, setStatuses] = useState(defaultDiscoveryStatuses);
  const [source, setSource] = useState('');
  const [category, setCategory] = useState('');
  const [sort, setSort] = useState<typeof discoverySortValues[number]>('newest');
  const [page, setPage] = useState(0);
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query), 300);
    return () => clearTimeout(timer);
  }, [query]);
  const params = useMemo(() => ({
    q: debouncedQuery || undefined,
    type: type || undefined,
    statuses: statuses || undefined,
    source: source || undefined,
    category: category || undefined,
    limit: pageSize,
    offset: page * pageSize,
    sort,
  }), [debouncedQuery, type, statuses, source, category, page, pageSize, sort]);
  const { data, isLoading, isError, refetch } = useListOpportunities(params, { query: { queryKey: getListOpportunitiesQueryKey(params) } });
  const clearFilters = () => {
    setQuery('');
    setDebouncedQuery('');
    setType('');
    setStatuses(defaultDiscoveryStatuses);
    setSource('');
    setCategory('');
    setPage(0);
  };
  const total = data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const rangeFrom = data?.items?.length ? page * pageSize + 1 : 0;
  const rangeTo = data?.items?.length ? Math.min((page + 1) * pageSize, total) : 0;
  const hasNext = Boolean(data?.items?.length) && rangeTo < total;
  return (
    <AppShell>
      <PageHeader eyebrow={t('discovery.eyebrow')} title={t('discovery.title')} copy={t('discovery.copy')} />
      <Card className="mb-8 min-w-0 p-3 sm:p-4">
        <div className="flex min-w-0 flex-col gap-3 xl:flex-row">
          <label className="interactive-control flex min-w-0 flex-1 items-center gap-3 rounded-xl bg-secondary/70 px-3.5 focus-within:border-tertiary/50 focus-within:ring-2 focus-within:ring-tertiary/10 xl:max-w-md">
            <Search aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
            <input aria-label={t('common.searchOpportunities')} data-testid="input-search-opportunities" value={query} onChange={event => { setQuery(event.target.value); setPage(0); }} placeholder={t('discovery.searchPlaceholder')} className="w-full min-w-0 bg-transparent py-3 text-sm outline-none placeholder:text-muted-foreground" />
          </label>
          <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-2 xl:grid-cols-5">
            <select aria-label={t('discovery.allTypes')} data-testid="select-opportunity-type" value={type} onChange={event => { setType(event.target.value); setPage(0); }} className="interactive-control min-h-11 min-w-0 rounded-xl border border-input bg-background px-3 py-2.5 text-sm hover:border-tertiary/40 focus:border-tertiary focus:ring-2 focus:ring-tertiary/10">
              <option value="">{t('discovery.allTypes')}</option>
              {opportunityTypeValues.map(value => <option key={value} value={value}>{opportunityTypeLabel(value, t)}</option>)}
            </select>
            <select aria-label={t('discovery.allStatus')} data-testid="select-opportunity-status" value={statuses} onChange={event => { setStatuses(event.target.value); setPage(0); }} className="interactive-control min-h-11 min-w-0 rounded-xl border border-input bg-background px-3 py-2.5 text-sm hover:border-tertiary/40 focus:border-tertiary focus:ring-2 focus:ring-tertiary/10">
              <option value="">{t('discovery.allStatus')}</option>
              <option value={defaultDiscoveryStatuses}>{t('discovery.openRolling')}</option>
              <option value="OPENING_SOON,UPCOMING_CYCLE">{t('discovery.upcoming')}</option>
              <option value="CLOSED,EXPIRED">{t('discovery.historical')}</option>
              {discoveryStatusValues.map(value => <option key={value} value={value}>{availabilityStatusLabel(value, t)}</option>)}
            </select>
            <select aria-label={t('discovery.allSources')} data-testid="select-opportunity-source" value={source} onChange={event => { setSource(event.target.value); setPage(0); }} className="interactive-control min-h-11 min-w-0 rounded-xl border border-input bg-background px-3 py-2.5 text-sm hover:border-tertiary/40 focus:border-tertiary focus:ring-2 focus:ring-tertiary/10">
              <option value="">{t('discovery.allSources')}</option>
              <option value="jasa">{t('discovery.sourceJasa')}</option>
              <option value="official">{t('discovery.sourceOfficial')}</option>
              <option value="tavily">{t('discovery.sourceTavily')}</option>
            </select>
            <select aria-label={t('discovery.allCategories')} data-testid="select-opportunity-category" value={category} onChange={event => { setCategory(event.target.value); setPage(0); }} className="interactive-control min-h-11 min-w-0 rounded-xl border border-input bg-background px-3 py-2.5 text-sm hover:border-tertiary/40 focus:border-tertiary focus:ring-2 focus:ring-tertiary/10">
              <option value="">{t('discovery.allCategories')}</option>
              {discoveryCategoryValues.map(item => <option key={item.value} value={item.value}>{t(item.key)}</option>)}
            </select>
            <label className="min-w-0 space-y-1 text-xs font-semibold text-muted-foreground">
              <span>{t('discovery.sortLabel')}</span>
              <select data-testid="select-opportunity-sort" value={sort} onChange={event => { setSort(event.target.value as typeof sort); setPage(0); }} className="interactive-control min-h-11 w-full min-w-0 rounded-xl border border-input bg-background px-3 py-2.5 text-sm font-normal text-foreground hover:border-tertiary/40 focus:border-tertiary focus:ring-2 focus:ring-tertiary/10">
                {discoverySortValues.map(value => <option key={value} value={value}>{knownValueLabel(value, discoverySortKeys, t)}</option>)}
              </select>
            </label>
          </div>
        </div>
      </Card>
      {isLoading ? <LoadingState label={t('discovery.loading')} /> : isError ? <ErrorState title={t('discovery.loadError')} onRetry={() => { void refetch(); }} /> : data?.items?.length ? <>
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 text-sm text-muted-foreground" aria-live="polite">
          <span>{t('common.showingRange', { from: formatNumber(rangeFrom), to: formatNumber(rangeTo), total: formatNumber(total) })} · {plural('discovery.opportunityCount', total, { count: formatNumber(total) })}</span>
          <span className="flex items-center gap-1.5"><ShieldCheck aria-hidden="true" className="h-4 w-4 text-primary" />{t('discovery.evidenceAware')}</span>
        </div>
        <div className="grid min-w-0 gap-4 md:grid-cols-2 xl:grid-cols-3">{data.items.map(item => <OpportunityCard key={item.id} opportunity={item} compact />)}</div>
        {data.providerMessage && <p className="mt-5 rounded-xl border border-accent/30 bg-accent/10 px-4 py-3 text-sm text-muted-foreground">{data.providerMessage}</p>}
        <nav className="mt-8 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-5" aria-label={t('discovery.title')}>
          <Button variant="outline" disabled={page === 0} onClick={() => { setPage(value => Math.max(0, value - 1)); window.scrollTo({ top: 0, behavior: 'smooth' }); }} data-testid="button-discovery-previous"><ArrowLeft aria-hidden="true" className="h-4 w-4" />{t('common.previous')}</Button>
          <span className="text-sm text-muted-foreground">{t('common.pageOf', { page: formatNumber(page + 1), total: formatNumber(totalPages) })}</span>
          <Button variant="outline" disabled={!hasNext} onClick={() => { setPage(value => value + 1); window.scrollTo({ top: 0, behavior: 'smooth' }); }} data-testid="button-discovery-next">{t('common.next')}<ArrowUpRight aria-hidden="true" className="h-4 w-4" /></Button>
        </nav>
      </> : <EmptyState icon={Filter} title={t('discovery.emptyTitle')} copy={t('discovery.emptyCopy')} action={<Button variant="outline" onClick={clearFilters} data-testid="button-clear-filters">{t('discovery.clearFilters')}</Button>} />}
    </AppShell>
  );
}

export function OpportunityDetailPage() {
  const { id = '' } = useParams<{ id: string }>();
  const [, setLocation] = useLocation();
  const queryClient = useQueryClient();
  const { t, formatDate, formatNumber } = useI18n();
  const { data, isLoading, isError, refetch } = useGetOpportunity(id, { query: { enabled: Boolean(id), queryKey: getGetOpportunityQueryKey(id) } });
  const matchQuery = useCalculateMatch(id, { query: { enabled: Boolean(id), queryKey: getCalculateMatchQueryKey(id) } });
  const createPlan = useCreateApplicationPlan();
  if (isLoading) return <AppShell><LoadingState label={t('opportunity.loadingDetails')} /></AppShell>;
  if (isError || !data) return <AppShell><ErrorState onRetry={() => { void refetch(); }} title={t('opportunity.unavailable')} /></AppShell>;
  const startPlan = () => createPlan.mutate({ id: data.id }, { onSuccess: plan => {
    void queryClient.invalidateQueries({ queryKey: getGetApplicationPlansQueryKey() });
    void queryClient.invalidateQueries({ queryKey: getGetApplicationPlanQueryKey(plan.id) });
    void queryClient.invalidateQueries({ queryKey: getGetDashboardQueryKey() });
    setLocation(`/applications/${plan.id}`);
  } });
  const details: OpportunityDetails = data.details;
  const match = data.match ?? matchQuery.data;
  const description = data.description.trim() || details.summary;
  const sourceOnly = data.availabilityStatus === 'unverified' || data.availabilityStatus === 'UNVERIFIED';
  const unknownDeadline = data.deadline
    ? formatDate(data.deadline, { month: 'short', day: 'numeric', year: 'numeric' })
    : data.deadlineType === 'rolling' ? t('opportunity.rollingDeadline') : t('common.unknown');
  const planError = createPlan.isError ? <p role="alert" className="mt-4 rounded-xl border border-destructive/20 bg-destructive/5 p-3 text-sm leading-6 text-destructive">{t('opportunity.planError')}</p> : null;
  const cost = details.costText
    || (data.isFree
      ? t('opportunity.freeToApply')
      : data.costAmount != null
        ? `${data.costCurrency ? `${data.costCurrency} ` : ''}${formatNumber(data.costAmount)}`
        : t('common.unknown'));
  const location = details.location || opportunityLocationLabel(data.countries, t);
  const programFacts: DetailItem[] = [
    { label: t('opportunity.detailCategory'), value: details.category },
    { label: t('opportunity.detailSubcategory'), value: details.subcategory },
    { label: t('opportunity.detailRecordType'), value: details.recordType },
    { label: t('opportunity.detailTargetAudience'), value: details.targetAudience },
    { label: t('opportunity.detailFormat'), value: details.format },
    { label: t('opportunity.detailDuration'), value: details.duration },
    { label: t('opportunity.detailEventStart'), value: details.eventStartDate ? formatDate(details.eventStartDate) : null },
    { label: t('opportunity.detailEventEnd'), value: details.eventEndDate ? formatDate(details.eventEndDate) : null },
    { label: t('opportunity.detailApplicationOpen'), value: details.applicationOpenDate ? formatDate(details.applicationOpenDate) : null },
    { label: t('opportunity.detailPublished'), value: details.publishedAt ? formatDate(details.publishedAt) : null },
  ];
  const fundingFacts: DetailItem[] = [
    { label: t('opportunity.detailCost'), value: details.costText },
    { label: t('opportunity.detailFundingType'), value: details.fundingType },
    { label: t('opportunity.detailFundingDetails'), value: details.fundingDetails },
    { label: t('opportunity.detailBenefits'), value: details.benefitsAwards },
  ];
  const applicationFacts: DetailItem[] = [
    { label: t('opportunity.detailEligibilityRequirements'), value: details.eligibilityRequirements },
    { label: t('opportunity.detailGrades'), value: details.eligibleGradesLevels },
    { label: t('opportunity.detailCountries'), value: details.eligibleCountries },
    { label: t('opportunity.detailKazakhstan'), value: details.kazakhstanEligible },
    { label: t('opportunity.detailLanguages'), value: details.languageRequirements },
    { label: t('opportunity.detailDocuments'), value: details.requiredDocuments },
    { label: t('opportunity.detailProcedure'), value: details.applicationProcedure },
    { label: t('opportunity.detailSelection'), value: details.selectionCriteria },
  ];
  return (
    <AppShell>
      <Link href="/discover" className="interactive-control press-feedback mb-8 inline-flex items-center gap-2 rounded-lg text-sm text-muted-foreground hover:text-tertiary" data-testid="link-back-discover"><ArrowLeft className="h-4 w-4" />{t('opportunity.backDiscover')}</Link>
      <div className="mb-8">
        <div className="flex flex-wrap items-center gap-2"><Pill tone="blue">{opportunityTypeLabel(data.type, t)}</Pill>{data.availabilityStatus && <Pill tone={availabilityStatusTone(data.availabilityStatus)}>{availabilityStatusLabel(data.availabilityStatus, t)}</Pill>}</div>
        <h1 className="mt-5 max-w-4xl font-display text-5xl leading-[.98] tracking-[-.045em]">{opportunityTitleLabel(data.title, t)}</h1>
        <p className="mt-4 text-base font-medium text-muted-foreground">{sourceOnly ? t('opportunity.sourceHost', { name: data.organizerName }) : data.organizerName}</p>
        {description && <p className="mt-5 max-w-3xl whitespace-pre-line text-base leading-7 text-muted-foreground">{description}</p>}
        <p role="status" data-testid="text-verification-note" className="mt-4 rounded-xl border border-accent/30 bg-accent/10 p-3 text-sm leading-6 text-muted-foreground">{availabilityNoteText(data.availabilityStatus, t)}</p>
      </div>
      <div className="mb-8 flex flex-wrap gap-3">
        <SaveButton opportunity={data} />
        <Button onClick={startPlan} disabled={createPlan.isPending} aria-busy={createPlan.isPending} data-testid="button-prepare-application">{createPlan.isPending ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : <FileText aria-hidden="true" className="h-4 w-4" />}{createPlan.isPending ? t('opportunity.preparing') : t('opportunity.prepareApplication')}</Button>
        <a href={data.applicationUrl || data.officialUrl} target="_blank" rel="noreferrer" className="interactive-control press-feedback inline-flex items-center gap-2 rounded-xl border border-border px-4 py-2.5 text-sm font-semibold hover:border-tertiary/40 hover:bg-tertiary/5" data-testid="link-official-opportunity">{sourcePageLinkLabel(data.availabilityStatus, t)} <ExternalLink className="h-4 w-4" /></a>
      </div>
      {planError}
      <div className="grid gap-4 sm:grid-cols-3"><Fact label={t('opportunity.deadline')} value={unknownDeadline} /><Fact label={t('opportunity.cost')} value={cost} /><Fact label={t('opportunity.location')} value={location} /></div>
      <DetailSection title={t('opportunity.programDetails')} items={programFacts} />
      <DetailSection title={t('opportunity.fundingBenefits')} items={fundingFacts} />
      <DetailSection title={t('opportunity.eligibilityApplication')} items={applicationFacts} />
      {(match || matchQuery.isLoading) && <MatchDetails match={match} evidence={data.evidence} loading={matchQuery.isLoading && !match} error={matchQuery.isError && !match} onRetry={() => { void matchQuery.refetch(); }} />}
      {data.eligibility?.length ? <section className="mt-10">
        <SectionLabel>{t('opportunity.eligibilitySection')}</SectionLabel>
        <p className="mb-4 rounded-xl border border-border bg-secondary/40 p-3 text-sm leading-6 text-muted-foreground" data-testid="text-personal-eligibility"><strong className="text-foreground">{t('opportunity.personalEligibilityTitle')}</strong> {t('opportunity.personalEligibilityCopy')}</p>
        <Card className="divide-y divide-border/70">{data.eligibility.map(item => <div key={item.criterion} className="flex gap-4 p-5"><span className="mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-full bg-accent/20 text-foreground"><Circle className="h-3 w-3" /></span><div><p className="font-semibold">{item.criterion}</p><p className="mt-1 text-sm leading-6 text-muted-foreground">{item.explanation}</p></div></div>)}</Card>
      </section> : !details.eligibilityRequirements ? <p className="mt-6 text-sm text-muted-foreground">{t('opportunity.noEligibilityExtracted')}</p> : null}
      {data.requirements?.length ? <section className="mt-10">
        <SectionLabel>{t('opportunity.requirements')}</SectionLabel>
        <Card className="divide-y divide-border/70">{data.requirements.map(item => <div className="flex gap-4 p-5" key={item.id}><div className="mt-1"><CheckCircle2 className="h-4 w-4 text-primary" /></div><div><p className="font-semibold">{item.label} {item.isMandatory && <span className="ml-2 text-[10px] font-semibold uppercase tracking-wider text-destructive">{t('opportunity.required')}</span>}</p><p className="mt-1 text-sm leading-6 text-muted-foreground">{item.description}</p></div></div>)}</Card>
      </section> : !details.requiredDocuments ? <p className="mt-6 text-sm text-muted-foreground">{t('opportunity.noRequirementsExtracted')}</p> : null}
      <section className="mt-10">
        <SectionLabel>{t('opportunity.sourcesEvidence')}</SectionLabel>
        <div className="grid gap-3">{data.sources?.map(source => <a key={source.id} href={source.url} target="_blank" rel="noreferrer" className="interactive-card flex items-center justify-between rounded-xl border border-border bg-card p-4" data-testid={`link-source-${source.id}`}><div className="flex items-center gap-3"><span className="grid h-8 w-8 place-items-center rounded-lg bg-secondary text-primary"><Globe2 className="h-4 w-4" /></span><div><p className="text-sm font-semibold">{source.title}</p><p className="mt-1 text-xs text-muted-foreground">{source.domain} · {t('source.retrieved', { date: formatDate(source.retrievedAt) })}</p></div></div><ExternalLink className="h-4 w-4 text-muted-foreground" /></a>)}</div>
        {data.evidence?.length ? <details className="group mt-4 rounded-xl border border-border bg-card">
          <summary className="interactive-control flex cursor-pointer list-none items-center justify-between gap-3 rounded-xl px-4 py-3 text-sm font-semibold hover:bg-tertiary/5 focus:border-tertiary focus:outline-none focus:ring-2 focus:ring-tertiary/10"><span>{t('opportunity.evidenceDetails')}</span><ChevronDown aria-hidden="true" className="h-4 w-4 text-muted-foreground transition-transform duration-[var(--motion-hover)] group-open:rotate-180" /></summary>
          <div className="grid gap-3 border-t border-border p-4">{data.evidence.map(item => <Card key={item.id} id={`evidence-${item.id}`} className="scroll-mt-28 p-4"><blockquote className="border-l-2 border-primary/30 pl-3 text-sm leading-6">{item.quote || item.value}</blockquote><a href={item.sourceUrl} target="_blank" rel="noreferrer" className="interactive-control mt-3 inline-flex items-center gap-1 rounded text-xs text-primary hover:text-tertiary hover:underline">{item.sourceTitle} <ExternalLink className="h-3 w-3" /></a></Card>)}</div>
        </details> : <p className="mt-3 text-sm text-muted-foreground">{t('opportunity.noExcerpts')}</p>}
      </section>
    </AppShell>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return <Card className="p-4"><p className="text-[10px] font-semibold uppercase tracking-[.13em] text-muted-foreground">{label}</p><p className="mt-2 break-words text-sm font-semibold">{value}</p></Card>;
}

interface DetailItem {
  label: string;
  value: string | null;
}

function DetailSection({ title, items }: { title: string; items: DetailItem[] }) {
  const known = items.filter((item): item is { label: string; value: string } => Boolean(item.value?.trim()));
  if (!known.length) return null;
  return (
    <section className="mt-10">
      <SectionLabel>{title}</SectionLabel>
      <Card className="grid gap-px overflow-hidden bg-border sm:grid-cols-2">
        {known.map(item => <div key={item.label} className={cx('bg-card p-5', item.value.length > 160 && 'sm:col-span-2')}><p className="text-[10px] font-semibold uppercase tracking-[.13em] text-muted-foreground">{item.label}</p><p className="mt-2 whitespace-pre-line break-words text-sm leading-6 text-foreground">{item.value}</p></div>)}
      </Card>
    </section>
  );
}

function MatchDetails({ match, evidence, loading, error, onRetry }: { match?: MatchResult | null; evidence: Evidence[]; loading: boolean; error: boolean; onRetry: () => void }) {
  const { t } = useI18n();
  if (loading) return <section className="mt-10" aria-busy="true"><SectionLabel>{t('opportunity.yourMatch')}</SectionLabel><LoadingState label={t('opportunity.matchCalculating')} /></section>;
  if (!match) return <section className="mt-10"><SectionLabel>{t('opportunity.yourMatch')}</SectionLabel><Card className="p-5"><p className="text-sm leading-6 text-muted-foreground">{t(error ? 'opportunity.matchErrorRetry' : 'opportunity.matchUnavailable')}</p>{error && <Button variant="outline" className="mt-3" onClick={onRetry}>{t('common.tryAgain')}</Button>}</Card></section>;
  const eligibility = match.eligibility || 'insufficient_information';
  const groups = [
    { title: t('opportunity.matchedFactors'), items: match.matchedFactors },
    { title: t('opportunity.unknownFactors'), items: match.unknownFactors },
    { title: t('opportunity.mismatchedFactors'), items: match.mismatchedFactors },
    { title: t('opportunity.potentialBlockers'), items: match.blockers },
  ];
  return (
    <section className="mt-10" data-testid="section-opportunity-match">
      <SectionLabel>{t('opportunity.yourMatch')}</SectionLabel>
      <Card className="p-5 sm:p-6">
        <div className="flex flex-wrap items-center gap-2"><Pill tone={matchEligibilityTone(eligibility)}>{matchEligibilityLabel(eligibility, t)}</Pill>{Boolean(match.evidenceIds?.length) && <span className="inline-flex items-center gap-1.5 text-xs font-medium text-primary"><ShieldCheck aria-hidden="true" className="h-4 w-4" />{t('match.evidenceLinked')}</span>}</div>
        {match.explanations.length > 0 && <div className="mt-5"><h3 className="text-sm font-semibold">{t('opportunity.matchExplanation')}</h3><ul className="mt-2 space-y-2 text-sm leading-6 text-muted-foreground">{match.explanations.map((explanation, index) => <li key={`${index}-${explanation}`} className="flex gap-2"><CheckCircle2 aria-hidden="true" className="mt-1 h-4 w-4 shrink-0 text-primary" />{explanation}</li>)}</ul></div>}
        <div className="mt-5 grid gap-4 sm:grid-cols-2">{groups.filter(group => group.items.length > 0).map(group => <div key={group.title} className="rounded-xl border border-border bg-secondary/30 p-4"><p className="text-xs font-semibold uppercase tracking-[.1em] text-muted-foreground">{group.title}</p><ul className="mt-2 space-y-1 text-sm leading-6">{group.items.map((item, index) => <li key={`${index}-${item}`}>{item}</li>)}</ul></div>)}</div>
        <div className="mt-5 border-t border-border pt-4">
          {match.evidenceIds.length > 0 ? <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"><span>{t('match.evidenceLinked')}</span>{match.evidenceIds.map(evidenceId => {
            const linked = evidence.some(item => item.id === evidenceId);
            return linked ? <a key={evidenceId} href={`#evidence-${evidenceId}`} className="interactive-control inline-flex min-h-11 items-center rounded-lg border border-border px-3 text-primary hover:border-tertiary/40 hover:bg-tertiary/5">{evidenceId}<ArrowUpRight aria-hidden="true" className="ml-1 h-3.5 w-3.5" /></a> : <span key={evidenceId} className="rounded-lg bg-muted px-2 py-1">{evidenceId}</span>;
          })}</div> : <p className="text-sm text-muted-foreground">{t('match.noLinkedEvidence')}</p>}
        </div>
        <p className="mt-4 text-xs leading-5 text-muted-foreground">{t('match.disclaimer')}</p>
      </Card>
    </section>
  );
}

export function SavedPage() {
  const { t, plural, formatNumber } = useI18n();
  const { data, isLoading, isError, refetch } = useGetSavedOpportunities();
  return (
    <AppShell>
      <PageHeader eyebrow={t('saved.eyebrow')} title={t('saved.title')} copy={t('saved.copy')} action={<Link href="/discover" className="interactive-control press-feedback ring-1 ring-inset ring-transparent inline-flex items-center gap-2 rounded-xl border border-border px-4 py-3 text-sm font-semibold hover:border-tertiary/40 hover:bg-tertiary/5" data-testid="link-saved-discover"><Plus className="h-4 w-4" />{t('saved.addToShortlist')}</Link>} />
      {isLoading ? <LoadingState label={t('saved.loading')} /> : isError ? <ErrorState onRetry={() => refetch()} /> : data?.items?.length ? <>
        <div className="mb-5 text-sm text-muted-foreground"><strong className="text-foreground">{formatNumber(data.total)}</strong> {plural('saved.opportunityCount', data.total, { count: formatNumber(data.total) })}</div>
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">{data.items.map(item => <OpportunityCard key={item.id} opportunity={item} compact />)}</div>
      </> : <EmptyState icon={BookmarkIcon} title={t('saved.emptyTitle')} copy={t('saved.emptyCopy')} action={<Link href="/discover" className="interactive-control press-feedback mt-2 rounded-xl bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground hover:-translate-y-0.5 hover:shadow-md" data-testid="link-empty-saved">{t('saved.explore')}</Link>} />}
    </AppShell>
  );
}

export function ApplicationsPage() {
  const { t } = useI18n();
  const { data, isLoading, isError, refetch } = useGetApplicationPlans();
  return (
    <AppShell>
      <PageHeader eyebrow={t('applications.eyebrow')} title={t('applications.title')} copy={t('applications.copy')} action={<Link href="/saved" className="interactive-control press-feedback ring-1 ring-inset ring-transparent inline-flex items-center gap-2 rounded-xl border border-border px-4 py-3 text-sm font-semibold hover:border-tertiary/40 hover:bg-tertiary/5" data-testid="link-applications-saved"><Bookmark className="h-4 w-4" />{t('applications.fromSaved')}</Link>} />
      {isLoading ? <LoadingState label={t('applications.loading')} /> : isError ? <ErrorState onRetry={() => refetch()} /> : data?.length ? <div className="grid gap-4 lg:grid-cols-2">{data.map(plan => <PlanCard key={plan.id} plan={plan} />)}</div> : <EmptyState icon={FileText} title={t('applications.emptyTitle')} copy={t('applications.emptyCopy')} action={<Link href="/discover" className="interactive-control press-feedback mt-2 inline-flex items-center gap-1 rounded-lg text-sm font-semibold text-primary hover:text-tertiary" data-testid="link-empty-applications">{t('applications.discoverNext')} <ArrowUpRight className="inline h-3.5 w-3.5" /></Link>} />}
    </AppShell>
  );
}

function PlanCard({ plan }: { plan: ApplicationPlan }) {
  const { t, plural, formatNumber } = useI18n();
  const completed = plan.tasks.filter(task => task.status === 'completed').length;
  return (
    <Link href={`/applications/${plan.id}`} className="group plan-card" data-testid={`card-application-plan-${plan.id}`}>
      <Card className="interactive-card h-full p-6">
        <div className="flex items-start justify-between gap-4"><div><Pill tone="teal">{t('plans.applicationPlan')}</Pill><h2 className="mt-4 font-display text-2xl">{plan.title.trim() ? applicationPlanTitle(plan.title) : t('opportunity.untitled')}</h2></div><span className="font-data text-lg text-primary">{formatNumber(Math.round(plan.progress * 100))}%</span></div>
        <p className="mt-3 text-sm leading-6 text-muted-foreground">{plan.summary}</p>
        <div className="mt-6"><div className="mb-2 flex justify-between text-xs text-muted-foreground"><span>{plural('plans.taskProgress', plan.tasks.length, { completed: formatNumber(completed), total: formatNumber(plan.tasks.length) })}</span><ChevronDown className="plan-chevron h-4 w-4 rotate-[-90deg] text-primary transition-transform duration-[var(--motion-hover)] ease-[var(--ease-out)]" /></div><ProgressBar value={plan.progress * 100} /></div>
      </Card>
    </Link>
  );
}

interface PlanDetailsForm {
  status: ApplicationPlan['status'];
  notes: string;
  submittedAt: string;
  interviewAt: string;
  result: string;
  reminderAt: string;
}

function toDateTimeLocalInput(value: string | null | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const parts = new Intl.DateTimeFormat('sv-SE', { timeZone: APP_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`;
}

function toApiDateTime(value: string): string | null {
  if (!value) return null;
  const date = new Date(`${value}:00+05:00`);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function planDetailsToForm(plan: ApplicationPlan): PlanDetailsForm {
  return {
    status: plan.status,
    notes: plan.notes,
    submittedAt: toDateTimeLocalInput(plan.submittedAt),
    interviewAt: toDateTimeLocalInput(plan.interviewAt),
    result: plan.result || '',
    reminderAt: toDateTimeLocalInput(plan.reminderAt),
  };
}

function invalidateApplicationQueries(queryClient: QueryClient, planId: string) {
  void queryClient.invalidateQueries({ queryKey: getGetApplicationPlanQueryKey(planId) });
  void queryClient.invalidateQueries({ queryKey: getGetApplicationPlansQueryKey() });
  void queryClient.invalidateQueries({ queryKey: getGetDashboardQueryKey() });
  void queryClient.invalidateQueries({ queryKey: getGetApplicationCalendarQueryKey() });
}

export function PlanDetailPage() {
  const { id = '' } = useParams<{ id: string }>();
  const { t, formatNumber, formatDate } = useI18n();
  const queryClient = useQueryClient();
  const { data: plan, isLoading, isError, refetch } = useGetApplicationPlan(id, { query: { enabled: Boolean(id), queryKey: getGetApplicationPlanQueryKey(id) } });
  const updatePlan = useUpdateApplicationPlan();
  const createTask = useCreateApplicationTask();
  const updateTask = useUpdateApplicationTask();
  const deleteTask = useDeleteApplicationTask();
  const createDocument = useCreateApplicationDocument();
  const updateDocument = useUpdateApplicationDocument();
  const deleteDocument = useDeleteApplicationDocument();
  const [detailsForm, setDetailsForm] = useState<PlanDetailsForm | null>(null);
  const [detailsFeedback, setDetailsFeedback] = useState<'idle' | 'saved' | 'error'>('idle');
  const [taskEditor, setTaskEditor] = useState<ApplicationTask | 'new' | null>(null);
  const [documentEditor, setDocumentEditor] = useState<ApplicationDocument | 'new' | null>(null);
  const [workspaceError, setWorkspaceError] = useState<TranslationKey | null>(null);
  const detailsPlanId = useRef<string | null>(null);
  useEffect(() => {
    if (!plan || detailsPlanId.current === plan.id) return;
    detailsPlanId.current = plan.id;
    setDetailsForm(planDetailsToForm(plan));
    setDetailsFeedback('idle');
    setTaskEditor(null);
    setDocumentEditor(null);
    setWorkspaceError(null);
  }, [plan]);
  if (isLoading) return <AppShell><LoadingState label={t('plans.loading')} /></AppShell>;
  if (isError || !plan) return <AppShell><ErrorState onRetry={() => { void refetch(); }} title={t('plans.unavailable')} /></AppShell>;
  const currentDetails = detailsForm ?? planDetailsToForm(plan);
  const completedTasks = plan.tasks.filter(task => task.status === 'completed').length;
  const completedDocuments = plan.documents.filter(document => document.completed).length;
  const history = [...plan.history].sort((a, b) => new Date(b.changedAt).getTime() - new Date(a.changedAt).getTime());
  function changeDetails<K extends keyof PlanDetailsForm>(key: K, value: PlanDetailsForm[K]) {
    setDetailsFeedback('idle');
    setDetailsForm(current => ({ ...(current ?? currentDetails), [key]: value }));
  }
  const saveDetails = () => {
    setDetailsFeedback('idle');
    const data: ApplicationPlanUpdate = {
      status: currentDetails.status,
      notes: currentDetails.notes,
      submittedAt: toApiDateTime(currentDetails.submittedAt),
      interviewAt: toApiDateTime(currentDetails.interviewAt),
      result: currentDetails.result.trim() || null,
      reminderAt: toApiDateTime(currentDetails.reminderAt),
    };
    updatePlan.mutate({ id: plan.id, data }, {
      onSuccess: updated => {
        setDetailsForm(planDetailsToForm(updated));
        setDetailsFeedback('saved');
        invalidateApplicationQueries(queryClient, plan.id);
      },
      onError: () => setDetailsFeedback('error'),
    });
  };
  const refreshAfterTask = () => { invalidateApplicationQueries(queryClient, plan.id); setWorkspaceError(null); setTaskEditor(null); };
  const refreshAfterDocument = () => { invalidateApplicationQueries(queryClient, plan.id); setWorkspaceError(null); setDocumentEditor(null); };
  const toggleTask = (task: ApplicationTask) => {
    setWorkspaceError(null);
    updateTask.mutate({ id: plan.id, taskId: task.id, data: { status: task.status === 'completed' ? 'todo' : 'completed' } }, {
      onSuccess: () => invalidateApplicationQueries(queryClient, plan.id),
      onError: () => setWorkspaceError('plans.taskUpdateError'),
    });
  };
  const removeTask = (task: ApplicationTask) => {
    if (!window.confirm(t('common.confirmDelete', { title: task.title }))) return;
    setWorkspaceError(null);
    deleteTask.mutate({ id: plan.id, taskId: task.id }, { onSuccess: refreshAfterTask, onError: () => setWorkspaceError('plans.taskDeleteError') });
  };
  const saveTask = (data: TaskCreate | TaskUpdate) => {
    setWorkspaceError(null);
    if (taskEditor === 'new') createTask.mutate({ id: plan.id, data: data as TaskCreate }, { onSuccess: refreshAfterTask, onError: () => setWorkspaceError('plans.taskCreateError') });
    else if (taskEditor) updateTask.mutate({ id: plan.id, taskId: taskEditor.id, data: data as TaskUpdate }, { onSuccess: refreshAfterTask, onError: () => setWorkspaceError('plans.taskSaveError') });
  };
  const toggleDocument = (document: ApplicationDocument) => {
    setWorkspaceError(null);
    updateDocument.mutate({ id: plan.id, documentId: document.id, data: { completed: !document.completed } }, {
      onSuccess: () => invalidateApplicationQueries(queryClient, plan.id),
      onError: () => setWorkspaceError('plans.documentSaveError'),
    });
  };
  const removeDocument = (document: ApplicationDocument) => {
    if (!window.confirm(t('common.confirmDelete', { title: document.title }))) return;
    setWorkspaceError(null);
    deleteDocument.mutate({ id: plan.id, documentId: document.id }, { onSuccess: refreshAfterDocument, onError: () => setWorkspaceError('plans.documentDeleteError') });
  };
  const saveDocument = (data: DocumentCreate | DocumentUpdate) => {
    setWorkspaceError(null);
    if (documentEditor === 'new') createDocument.mutate({ id: plan.id, data: data as DocumentCreate }, { onSuccess: refreshAfterDocument, onError: () => setWorkspaceError('plans.documentCreateError') });
    else if (documentEditor) updateDocument.mutate({ id: plan.id, documentId: documentEditor.id, data: data as DocumentUpdate }, { onSuccess: refreshAfterDocument, onError: () => setWorkspaceError('plans.documentSaveError') });
  };
  const tasksPending = createTask.isPending || updateTask.isPending || deleteTask.isPending;
  const documentsPending = createDocument.isPending || updateDocument.isPending || deleteDocument.isPending;
  return (
    <AppShell>
      <Link href="/applications" className="interactive-control press-feedback mb-8 inline-flex min-h-11 items-center gap-2 rounded-lg text-sm text-muted-foreground hover:text-tertiary" data-testid="link-back-applications"><ArrowLeft className="h-4 w-4" />{t('plans.back')}</Link>
      <div className="mb-8 min-w-0"><Pill tone="teal">{t('plans.applicationPlan')}</Pill><h1 className="mt-4 max-w-3xl break-words font-display text-5xl leading-none tracking-[-.045em]">{plan.title.trim() ? applicationPlanTitle(plan.title) : t('opportunity.untitled')}</h1><p className="mt-4 max-w-2xl text-base leading-7 text-muted-foreground">{plan.summary}</p></div>
      {workspaceError && <p className="mb-5 rounded-xl border border-destructive/20 bg-destructive/5 p-3 text-sm leading-6 text-destructive" role="alert" data-testid="text-task-update-error">{t(workspaceError)}</p>}
      <div className="grid min-w-0 gap-8 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0 space-y-8">
          <ApplicationDetailsCard form={currentDetails} pending={updatePlan.isPending} feedback={detailsFeedback} onChange={changeDetails} onSave={saveDetails} />
          <section className="min-w-0">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3"><SectionLabel>{t('plans.tasks')}</SectionLabel><Button variant="outline" onClick={() => { setWorkspaceError(null); setTaskEditor('new'); }} data-testid="button-add-task"><Plus aria-hidden="true" className="h-4 w-4" />{t('plans.addTask')}</Button></div>
            {taskEditor && <TaskEditor key={taskEditor === 'new' ? 'new' : taskEditor.id} task={taskEditor === 'new' ? null : taskEditor} pending={tasksPending} onCancel={() => setTaskEditor(null)} onSave={saveTask} />}
            {plan.tasks.length ? <div className="space-y-3">{plan.tasks.map((task, index) => <TaskCard key={task.id} task={task} index={index} pending={tasksPending} onToggle={() => toggleTask(task)} onEdit={() => { setWorkspaceError(null); setTaskEditor(task); }} onDelete={() => removeTask(task)} />)}</div> : <Card className="p-5 text-sm text-muted-foreground">{t('plans.noTasks')}</Card>}
          </section>
          <section className="min-w-0">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3"><SectionLabel>{t('plans.documents')}</SectionLabel><Button variant="outline" onClick={() => { setWorkspaceError(null); setDocumentEditor('new'); }} data-testid="button-add-document"><Plus aria-hidden="true" className="h-4 w-4" />{t('plans.addDocument')}</Button></div>
            {documentEditor && <DocumentEditor key={documentEditor === 'new' ? 'new' : documentEditor.id} document={documentEditor === 'new' ? null : documentEditor} pending={documentsPending} onCancel={() => setDocumentEditor(null)} onSave={saveDocument} />}
            {plan.documents.length ? <div className="space-y-3">{plan.documents.map(document => <DocumentCard key={document.id} document={document} pending={documentsPending} onToggle={() => toggleDocument(document)} onEdit={() => { setWorkspaceError(null); setDocumentEditor(document); }} onDelete={() => removeDocument(document)} />)}</div> : <Card className="p-5 text-sm text-muted-foreground">{t('plans.noDocuments')}</Card>}
          </section>
        </div>
        <aside className="min-w-0 space-y-5">
          <Card className="p-5 sm:p-6">
            <p className="text-[10px] font-semibold uppercase tracking-[.14em] text-muted-foreground">{t('plans.progress')}</p>
            <div className="mt-4 flex items-end justify-between gap-3"><span className="font-display text-5xl">{formatNumber(Math.round(plan.progress * 100))}%</span><span className="pb-1 text-sm text-muted-foreground">{t('plans.completeCount', { completed: formatNumber(completedTasks), total: formatNumber(plan.tasks.length) })}</span></div>
            <ProgressBar value={plan.progress * 100} label={t('plans.progress')} className="mt-4" />
            <div className="mt-6 border-t border-border pt-5"><div className="flex items-center justify-between gap-3 text-sm"><span>{t('plans.documentProgress')}</span><span className="font-data text-primary">{formatNumber(completedDocuments)}/{formatNumber(plan.documents.length)}</span></div><ProgressBar value={plan.documentProgress * 100} label={t('plans.documentProgress')} className="mt-3" /></div>
            <p className="mt-5 text-sm leading-6 text-muted-foreground">{t('plans.keepSmall')}</p>
          </Card>
          <Card className="p-5 sm:p-6">
            <SectionLabel>{t('plans.officialDetails')}</SectionLabel>
            <Link href={`/opportunities/${plan.opportunity.id}`} className="interactive-control press-feedback block rounded-xl p-2 hover:bg-tertiary/5"><p className="text-sm font-semibold leading-6">{plan.opportunity.title}</p><p className="mt-1 text-xs text-muted-foreground">{plan.opportunity.organizerName}</p></Link>
            <dl className="mt-4 space-y-3 text-sm"><div><dt className="text-xs text-muted-foreground">{t('opportunity.deadline')}</dt><dd className="mt-1 font-medium"><DateLine date={plan.opportunity.deadline} /></dd></div><div><dt className="text-xs text-muted-foreground">{t('plans.programStart')}</dt><dd className="mt-1 font-medium"><DateLine date={plan.opportunity.programStartAt} /></dd></div><div><dt className="text-xs text-muted-foreground">{t('plans.programEnd')}</dt><dd className="mt-1 font-medium"><DateLine date={plan.opportunity.programEndAt} /></dd></div></dl>
            <div className="mt-5 flex flex-col gap-2 border-t border-border pt-4"><a href={plan.opportunity.officialUrl} target="_blank" rel="noreferrer" className="interactive-control inline-flex min-h-11 items-center gap-2 rounded-xl px-3 text-sm font-semibold text-primary hover:bg-tertiary/5">{t('plans.officialPage')}<ExternalLink aria-hidden="true" className="h-4 w-4" /></a>{plan.opportunity.applicationUrl && <a href={plan.opportunity.applicationUrl} target="_blank" rel="noreferrer" className="interactive-control inline-flex min-h-11 items-center gap-2 rounded-xl px-3 text-sm font-semibold text-primary hover:bg-tertiary/5">{t('plans.applicationPage')}<ExternalLink aria-hidden="true" className="h-4 w-4" /></a>}</div>
          </Card>
          <Card className="p-5 sm:p-6">
            <SectionLabel>{t('plans.history')}</SectionLabel>
            {history.length ? <ol className="space-y-4">{history.map(item => <li key={item.id} className="border-l-2 border-primary/25 pl-4"><p className="text-sm font-semibold">{item.fromStatus ? `${knownValueLabel(item.fromStatus, applicationStatusKeys, t)} → ${knownValueLabel(item.toStatus, applicationStatusKeys, t)}` : t('plans.createdStatus', { status: knownValueLabel(item.toStatus, applicationStatusKeys, t) })}</p>{item.note && <p className="mt-1 text-sm leading-6 text-muted-foreground">{item.note}</p>}<p className="mt-1 text-xs text-muted-foreground">{formatDate(item.changedAt, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</p></li>)}</ol> : <p className="text-sm text-muted-foreground">{t('plans.historyEmpty')}</p>}
          </Card>
        </aside>
      </div>
    </AppShell>
  );
}

function ApplicationDetailsCard({ form, pending, feedback, onChange, onSave }: { form: PlanDetailsForm; pending: boolean; feedback: 'idle' | 'saved' | 'error'; onChange: <K extends keyof PlanDetailsForm>(key: K, value: PlanDetailsForm[K]) => void; onSave: () => void }) {
  const { t } = useI18n();
  return (
    <Card className="min-w-0 p-5 sm:p-6">
      <SectionLabel>{t('plans.status')}</SectionLabel>
      <SelectField label={t('plans.status')} value={form.status} options={applicationStatusValues.map(value => ({ value, label: knownValueLabel(value, applicationStatusKeys, t) }))} onChange={value => onChange('status', value as PlanDetailsForm['status'])} testId="select-plan-status" />
      <label className="mt-5 block min-w-0 space-y-2 text-sm font-semibold"><span>{t('plans.notes')}</span><textarea value={form.notes} onChange={event => onChange('notes', event.target.value)} maxLength={5000} placeholder={t('plans.notesPlaceholder')} className="interactive-control min-h-28 w-full resize-y rounded-xl border border-input bg-background p-3.5 font-normal leading-6 outline-none focus:border-tertiary focus:ring-2 focus:ring-tertiary/10" data-testid="input-plan-notes" /></label>
      <div className="mt-5 grid gap-4 sm:grid-cols-2"><DateTimeField label={t('plans.submittedAt')} value={form.submittedAt} onChange={value => onChange('submittedAt', value)} testId="input-plan-submitted-at" /><DateTimeField label={t('plans.interviewAt')} value={form.interviewAt} onChange={value => onChange('interviewAt', value)} testId="input-plan-interview-at" /><DateTimeField label={t('plans.reminderAt')} value={form.reminderAt} onChange={value => onChange('reminderAt', value)} testId="input-plan-reminder-at" /></div>
      <label className="mt-5 block min-w-0 space-y-2 text-sm font-semibold"><span>{t('plans.result')}</span><textarea value={form.result} onChange={event => onChange('result', event.target.value)} maxLength={2000} placeholder={t('plans.resultPlaceholder')} className="interactive-control min-h-24 w-full resize-y rounded-xl border border-input bg-background p-3.5 font-normal leading-6 outline-none focus:border-tertiary focus:ring-2 focus:ring-tertiary/10" data-testid="input-plan-result" /></label>
      <p className="mt-3 text-xs text-muted-foreground">{t('plans.timesTimezone')}</p>
      <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-5"><Button onClick={onSave} disabled={pending} aria-busy={pending} data-testid="button-save-plan-details">{pending ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : <Check aria-hidden="true" className="h-4 w-4" />}{pending ? t('common.saving') : t('plans.saveDetails')}</Button>{feedback === 'saved' && <p role="status" className="text-sm font-medium text-primary">{t('plans.detailsSaved')}</p>}{feedback === 'error' && <p role="alert" className="text-sm text-destructive">{t('plans.detailsSaveError')}</p>}</div>
    </Card>
  );
}

function DateTimeField({ label, value, onChange, testId }: { label: string; value: string; onChange: (value: string) => void; testId: string }) {
  return <label className="min-w-0 space-y-2 text-sm font-semibold"><span>{label}</span><input type="datetime-local" value={value} onChange={event => onChange(event.target.value)} className="interactive-control w-full min-w-0 rounded-xl border border-input bg-background px-3.5 py-3 font-normal outline-none focus:border-tertiary focus:ring-2 focus:ring-tertiary/10" data-testid={testId} /></label>;
}

interface TaskDraft {
  title: string;
  description: string;
  status: ApplicationTask['status'];
  priority: ApplicationTask['priority'];
  dueDate: string;
}

function TaskEditor({ task, pending, onCancel, onSave }: { task: ApplicationTask | null; pending: boolean; onCancel: () => void; onSave: (data: TaskCreate | TaskUpdate) => void }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<TaskDraft>(() => task ? { title: task.title, description: task.description, status: task.status, priority: task.priority, dueDate: toDateTimeLocalInput(task.dueDate) } : { title: '', description: '', status: 'todo', priority: 'medium', dueDate: '' });
  const submit = () => {
    if (!draft.title.trim()) return;
    const payload = { title: draft.title.trim(), description: draft.description.trim(), priority: draft.priority, dueDate: toApiDateTime(draft.dueDate) };
    onSave(task ? { ...payload, status: draft.status } : payload);
  };
  return (
    <Card className="mb-4 min-w-0 border-primary/25 bg-secondary/25 p-5" data-testid="form-task-editor">
      <h3 className="font-display text-xl">{t(task ? 'plans.editTask' : 'plans.addTask')}</h3>
      <div className="mt-4 grid gap-4 sm:grid-cols-2"><Field label={t('plans.taskTitle')} value={draft.title} onChange={value => setDraft({ ...draft, title: value })} placeholder={t('plans.taskTitlePlaceholder')} testId="input-task-title" /><SelectField label={t('common.priority')} value={draft.priority} options={(['low', 'medium', 'high'] as const).map(value => ({ value, label: knownValueLabel(value, priorityKeys, t) }))} onChange={value => setDraft({ ...draft, priority: value as TaskDraft['priority'] })} testId="select-task-priority" />{task && <SelectField label={t('plans.taskStatus')} value={draft.status} options={taskStatusValues.map(value => ({ value, label: knownValueLabel(value, taskStatusKeys, t) }))} onChange={value => setDraft({ ...draft, status: value as TaskDraft['status'] })} testId="select-task-status" />}<DateTimeField label={t('common.dueDate')} value={draft.dueDate} onChange={value => setDraft({ ...draft, dueDate: value })} testId="input-task-due-date" /></div>
      <label className="mt-4 block min-w-0 space-y-2 text-sm font-semibold"><span>{t('plans.taskDescription')}</span><textarea value={draft.description} onChange={event => setDraft({ ...draft, description: event.target.value })} maxLength={2000} placeholder={t('plans.taskDescriptionPlaceholder')} className="interactive-control min-h-24 w-full resize-y rounded-xl border border-input bg-background p-3.5 font-normal leading-6 outline-none focus:border-tertiary focus:ring-2 focus:ring-tertiary/10" data-testid="input-task-description" /></label>
      <div className="mt-5 flex flex-wrap justify-end gap-2"><Button type="button" variant="quiet" onClick={onCancel}>{t('common.cancel')}</Button><Button type="button" onClick={submit} disabled={pending || !draft.title.trim()} aria-busy={pending} data-testid="button-save-task">{pending ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : <Check aria-hidden="true" className="h-4 w-4" />}{t(task ? 'common.save' : 'plans.createTask')}</Button></div>
    </Card>
  );
}

function TaskCard({ task, index, pending, onToggle, onEdit, onDelete }: { task: ApplicationTask; index: number; pending: boolean; onToggle: () => void; onEdit: () => void; onDelete: () => void }) {
  const { t, formatDate } = useI18n();
  return (
    <Card className={cx('min-w-0 p-4', task.status === 'completed' && 'bg-secondary/40')} data-testid={`card-task-${task.id}`}>
      <div className="flex min-w-0 items-start gap-3"><button type="button" onClick={onToggle} disabled={pending} className={cx('interactive-control press-feedback grid h-11 w-11 shrink-0 place-items-center rounded-xl border focus:outline-none focus:ring-2 focus:ring-tertiary/20', task.status === 'completed' ? 'border-tertiary bg-tertiary text-tertiary-foreground' : 'border-border hover:border-tertiary hover:bg-tertiary/10')} aria-label={task.status === 'completed' ? t('plans.markIncomplete') : t('plans.markComplete')} aria-pressed={task.status === 'completed'} data-testid={`button-task-${task.id}`}>{task.status === 'completed' && <Check aria-hidden="true" className="h-4 w-4" />}</button><div className="min-w-0 flex-1"><div className="flex flex-wrap items-center gap-2"><span className={cx('min-w-0 break-words font-semibold', task.status === 'completed' && 'text-muted-foreground line-through')}>{index + 1}. {task.title}</span><Pill tone="muted">{knownValueLabel(task.status, taskStatusKeys, t)}</Pill><Pill tone={task.priority === 'high' ? 'red' : 'muted'}>{knownValueLabel(task.priority, priorityKeys, t)}</Pill>{task.suggested && <Pill tone="amber">{t('plans.suggested')}</Pill>}</div>{task.description && <p className="mt-2 whitespace-pre-line break-words text-sm leading-6 text-muted-foreground">{task.description}</p>}{task.dueDate && <p className="mt-3 flex items-center gap-1.5 text-xs text-muted-foreground"><Clock3 aria-hidden="true" className="h-3.5 w-3.5" />{t('plans.due')} {formatDate(task.dueDate, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</p>}</div><div className="flex shrink-0 gap-1"><button type="button" className={iconButtonClass} onClick={onEdit} disabled={pending} aria-label={t('plans.editTask')} data-testid={`button-edit-task-${task.id}`}><Pencil aria-hidden="true" className="h-4 w-4" /></button><button type="button" className={iconButtonClass} onClick={onDelete} disabled={pending} aria-label={`${t('common.delete')}: ${task.title}`} data-testid={`button-delete-task-${task.id}`}><Trash2 aria-hidden="true" className="h-4 w-4" /></button></div></div>
    </Card>
  );
}

interface DocumentDraft {
  title: string;
  description: string;
  required: boolean;
  completed: boolean;
  dueDate: string;
}

function DocumentEditor({ document, pending, onCancel, onSave }: { document: ApplicationDocument | null; pending: boolean; onCancel: () => void; onSave: (data: DocumentCreate | DocumentUpdate) => void }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<DocumentDraft>(() => document ? { title: document.title, description: document.description, required: document.required, completed: document.completed, dueDate: toDateTimeLocalInput(document.dueDate) } : { title: '', description: '', required: false, completed: false, dueDate: '' });
  const submit = () => {
    if (!draft.title.trim()) return;
    const payload = { title: draft.title.trim(), description: draft.description.trim(), required: draft.required, dueDate: toApiDateTime(draft.dueDate) };
    onSave(document ? { ...payload, completed: draft.completed } : payload);
  };
  return (
    <Card className="mb-4 min-w-0 border-primary/25 bg-secondary/25 p-5" data-testid="form-document-editor">
      <h3 className="font-display text-xl">{t(document ? 'plans.editDocument' : 'plans.addDocument')}</h3>
      <div className="mt-4 grid gap-4 sm:grid-cols-2"><Field label={t('plans.documentTitle')} value={draft.title} onChange={value => setDraft({ ...draft, title: value })} placeholder={t('plans.documentTitlePlaceholder')} testId="input-document-title" /><DateTimeField label={t('common.dueDate')} value={draft.dueDate} onChange={value => setDraft({ ...draft, dueDate: value })} testId="input-document-due-date" /></div>
      <label className="mt-4 block min-w-0 space-y-2 text-sm font-semibold"><span>{t('plans.documentDescription')}</span><textarea value={draft.description} onChange={event => setDraft({ ...draft, description: event.target.value })} maxLength={2000} placeholder={t('plans.documentDescriptionPlaceholder')} className="interactive-control min-h-24 w-full resize-y rounded-xl border border-input bg-background p-3.5 font-normal leading-6 outline-none focus:border-tertiary focus:ring-2 focus:ring-tertiary/10" data-testid="input-document-description" /></label>
      <div className="mt-4 flex flex-wrap gap-4"><CheckboxField label={t('opportunity.required')} checked={draft.required} onChange={checked => setDraft({ ...draft, required: checked })} testId="checkbox-document-required" />{document && <CheckboxField label={t('common.completed')} checked={draft.completed} onChange={checked => setDraft({ ...draft, completed: checked })} testId="checkbox-document-completed" />}</div>
      <div className="mt-5 flex flex-wrap justify-end gap-2"><Button type="button" variant="quiet" onClick={onCancel}>{t('common.cancel')}</Button><Button type="button" onClick={submit} disabled={pending || !draft.title.trim()} aria-busy={pending} data-testid="button-save-document">{pending ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : <Check aria-hidden="true" className="h-4 w-4" />}{t(document ? 'common.save' : 'plans.createDocument')}</Button></div>
    </Card>
  );
}

function DocumentCard({ document, pending, onToggle, onEdit, onDelete }: { document: ApplicationDocument; pending: boolean; onToggle: () => void; onEdit: () => void; onDelete: () => void }) {
  const { t, formatDate } = useI18n();
  return (
    <Card className={cx('min-w-0 p-4', document.completed && 'bg-secondary/40')} data-testid={`card-document-${document.id}`}>
      <div className="flex min-w-0 items-start gap-3"><button type="button" onClick={onToggle} disabled={pending} className={cx('interactive-control press-feedback grid h-11 w-11 shrink-0 place-items-center rounded-xl border focus:outline-none focus:ring-2 focus:ring-tertiary/20', document.completed ? 'border-tertiary bg-tertiary text-tertiary-foreground' : 'border-border hover:border-tertiary hover:bg-tertiary/10')} aria-label={document.completed ? t('plans.markDocumentIncomplete') : t('plans.markDocumentComplete')} aria-pressed={document.completed} data-testid={`button-document-${document.id}`}>{document.completed && <Check aria-hidden="true" className="h-4 w-4" />}</button><div className="min-w-0 flex-1"><div className="flex flex-wrap items-center gap-2"><span className={cx('min-w-0 break-words font-semibold', document.completed && 'text-muted-foreground line-through')}>{document.title}</span>{document.required && <Pill tone="amber">{t('opportunity.required')}</Pill>}{document.custom && <Pill tone="muted">{t('plans.custom')}</Pill>}</div>{document.description && <p className="mt-2 whitespace-pre-line break-words text-sm leading-6 text-muted-foreground">{document.description}</p>}{document.dueDate && <p className="mt-3 flex items-center gap-1.5 text-xs text-muted-foreground"><Clock3 aria-hidden="true" className="h-3.5 w-3.5" />{t('common.dueDate')} {formatDate(document.dueDate, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</p>}</div><div className="flex shrink-0 gap-1"><button type="button" className={iconButtonClass} onClick={onEdit} disabled={pending} aria-label={t('plans.editDocument')} data-testid={`button-edit-document-${document.id}`}><Pencil aria-hidden="true" className="h-4 w-4" /></button><button type="button" className={iconButtonClass} onClick={onDelete} disabled={pending} aria-label={`${t('common.delete')}: ${document.title}`} data-testid={`button-delete-document-${document.id}`}><Trash2 aria-hidden="true" className="h-4 w-4" /></button></div></div>
    </Card>
  );
}

function CheckboxField({ label, checked, onChange, testId }: { label: string; checked: boolean; onChange: (checked: boolean) => void; testId: string }) {
  return <label className="interactive-control inline-flex min-h-11 min-w-0 items-center gap-2 rounded-xl px-2 text-sm font-medium"><input type="checkbox" checked={checked} onChange={event => onChange(event.target.checked)} className="h-4 w-4 accent-[hsl(var(--primary))]" data-testid={testId} />{label}</label>;
}

const TERMINAL_RUN_STATUSES = new Set(['completed', 'partial', 'failed', 'cancelled']);

function runTone(status: string): 'teal' | 'red' | 'amber' | 'muted' {
  if (status === 'completed') return 'teal';
  if (status === 'failed') return 'red';
  if (status === 'cancelled') return 'muted';
  return 'amber';
}

export function AgentPage() {
  const queryClient = useQueryClient();
  const { t, plural, formatDate, formatNumber } = useI18n();
  const [goal, setGoal] = useState(() => t('research.goalExample'));
  const [runId, setRunId] = useState('');
  const start = useStartResearch();
  const cancelRun = useCancelResearchRun();
  const history = useListResearchRuns({ limit: 10 }, { query: { queryKey: getListResearchRunsQueryKey({ limit: 10 }), refetchInterval: 10_000 } });
  const run = useGetResearchRun(runId, {
    query: {
      enabled: Boolean(runId),
      queryKey: getGetResearchRunQueryKey(runId),
      refetchInterval: query => (query.state.data && TERMINAL_RUN_STATUSES.has(query.state.data.status) ? false : 3000),
    },
  });
  const events = useGetResearchEvents(runId, { query: { enabled: Boolean(runId), queryKey: getGetResearchEventsQueryKey(runId), refetchInterval: 4000 } });
  const current = run.data;
  const timeline = events.data || current?.events || [];
  const isActive = Boolean(current) && !TERMINAL_RUN_STATUSES.has(current!.status);
  const panel = runPanelView({ runId, hasRun: Boolean(current), isLoading: run.isLoading, isError: run.isError });
  const eventsState = eventsView({ hasRun: Boolean(current), eventCount: timeline.length, isLoading: events.isLoading, isError: events.isError });
  const cancel = cancelControls({ isActive, isPending: cancelRun.isPending });
  const cancelError = cancellationError(cancelRun.isError, cancelRun.variables?.id, runId);
  const runCount = history.data?.length ?? 0;
  const begin = () => start.mutate({ data: { goal } }, { onSuccess: result => { setRunId(result.id); queryClient.invalidateQueries({ queryKey: getListResearchRunsQueryKey({ limit: 10 }) }); } });
  const stop = (id: string) => {
    if (!cancel.canRequest) return;
    cancelRun.mutate({ id }, { onSuccess: () => { queryClient.invalidateQueries({ queryKey: getGetResearchRunQueryKey(id) }); queryClient.invalidateQueries({ queryKey: getGetResearchEventsQueryKey(id) }); queryClient.invalidateQueries({ queryKey: getListResearchRunsQueryKey({ limit: 10 }) }); queryClient.invalidateQueries({ queryKey: getGetDashboardQueryKey() }); } });
  };
  const showRun = (id: string) => setRunId(id);
  const providerKey = current ? providerMessageKey(current.status, current.providerMessage) : null;
  return (
    <AppShell>
      <PageHeader eyebrow={t('research.eyebrow')} title={t('research.title')} copy={t('research.copy')} />
      <div className="grid gap-8 lg:grid-cols-[.8fr_1.2fr]">
        <div>
          <Card className="p-6">
            <div className="mb-5 flex items-center gap-3"><span className="grid h-10 w-10 place-items-center rounded-xl bg-primary/10 text-primary"><FlaskConical className="h-5 w-5" /></span><div><h2 className="font-display text-2xl">{t('research.goalTitle')}</h2><p className="text-xs text-muted-foreground">{t('research.goalHint')}</p></div></div>
            <textarea data-testid="input-research-goal" value={goal} onChange={event => setGoal(event.target.value)} className="interactive-control min-h-36 w-full resize-none rounded-xl border border-input bg-background p-4 text-sm leading-6 outline-none focus:border-tertiary focus:ring-2 focus:ring-tertiary/10" placeholder={t('research.goalPlaceholder')} />
            <Button className="mt-4 w-full" onClick={begin} disabled={start.isPending || goal.trim().length < 3} data-testid="button-start-research">{start.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}{t('research.queueResearch')}</Button>
            {start.isError && <p className="mt-3 rounded-xl bg-destructive/10 p-3 text-xs leading-5 text-destructive">{t('research.queueError')}</p>}
            <div className="mt-5 flex items-start gap-2 border-t border-border pt-5 text-xs leading-5 text-muted-foreground"><LockKeyhole className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" />{t('research.scopeNote')}</div>
          </Card>
          <Card className="mt-5 overflow-hidden">
            <div className="flex items-center justify-between border-b border-border p-5"><h2 className="font-display text-xl">{t('research.history')}</h2><span className="text-xs text-muted-foreground">{plural('research.runCount', runCount)}</span></div>
            {history.isLoading ? <p className="p-5 text-sm text-muted-foreground">{t('research.loadingRuns')}</p> : history.isError ? <p className="p-5 text-sm text-muted-foreground">{t('research.historyError')}</p> : history.data?.length ? <div className="divide-y divide-border/70">{history.data.map(item => <button key={item.id} type="button" onClick={() => showRun(item.id)} className={cx('interactive-control relative flex w-full items-start justify-between gap-3 p-4 text-left before:absolute before:inset-y-3 before:left-0 before:w-0.5 before:rounded-full before:bg-tertiary before:opacity-0 before:transition-opacity before:duration-[var(--motion-hover)] before:ease-[var(--ease-out)] hover:bg-muted', item.id === runId ? 'bg-tertiary/10 before:opacity-100' : '')} data-testid={`button-history-run-${item.id}`}><div className="min-w-0"><p className="truncate text-sm font-semibold">{item.goal}</p><p className="mt-1 text-[11px] text-muted-foreground">{t('research.historyMeta', { date: formatDate(item.createdAt, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }), saved: formatNumber(item.persistedOpportunities), found: formatNumber(item.discoveredCandidates) })}</p></div><Pill tone={runTone(item.status)}>{knownValueLabel(item.status, runStatusKeys, t)}</Pill></button>)}</div> : <p className="p-5 text-sm text-muted-foreground">{t('research.noRuns')}</p>}
          </Card>
        </div>
        <div>
          <Card className="min-h-[520px] overflow-hidden">
            <div className="flex items-center justify-between border-b border-border p-5">
              <div><p className="font-data text-[10px] uppercase tracking-[.16em] text-primary">{t('research.liveActivity')}</p><h2 className="mt-2 font-display text-2xl">{current ? knownValueLabel(current.status, runStatusKeys, t) : t('research.nothingRunning')}</h2></div>
              <div className="flex items-center gap-3">{current && cancel.visible && <Button variant="danger" onClick={() => stop(current.id)} disabled={cancel.disabled} data-testid="button-cancel-research">{cancelRun.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <X className="h-4 w-4" />}{t(cancel.labelKey)}</Button>}{current && <Pill tone={runTone(current.status)}>{knownValueLabel(current.status, runStatusKeys, t)}</Pill>}</div>
            </div>
            {panel === 'loading' ? <div className="flex min-h-[430px] flex-col items-center justify-center px-8 text-center" data-testid="state-run-loading"><span className="grid h-14 w-14 place-items-center rounded-2xl bg-secondary text-primary"><Loader2 className="h-6 w-6 animate-spin" /></span><h3 className="mt-5 font-display text-2xl">{t('research.loadingStatus')}</h3><p className="mt-2 max-w-sm text-sm leading-6 text-muted-foreground">{t('research.loadingStatusCopy')}</p></div> : panel === 'error' ? <div className="flex min-h-[430px] flex-col items-center justify-center px-8 text-center" data-testid="state-run-error"><span className="grid h-14 w-14 place-items-center rounded-2xl bg-destructive/10 text-destructive"><X className="h-6 w-6" /></span><h3 className="mt-5 font-display text-2xl">{t('research.runLoadError')}</h3><p className="mt-2 max-w-sm text-sm leading-6 text-muted-foreground">{t('research.runLoadErrorCopy')}</p><Button variant="outline" className="mt-4" onClick={() => run.refetch()} disabled={run.isFetching} data-testid="button-retry-run">{run.isFetching ? <Loader2 className="h-4 w-4 animate-spin" /> : null}{t('common.tryAgain')}</Button></div> : !current ? <div className="flex min-h-[430px] flex-col items-center justify-center px-8 text-center"><span className="grid h-14 w-14 place-items-center rounded-2xl bg-secondary text-primary"><FlaskConical className="h-6 w-6" /></span><h3 className="mt-5 font-display text-2xl">{t('research.trailTitle')}</h3><p className="mt-2 max-w-sm text-sm leading-6 text-muted-foreground">{t('research.trailCopy')}</p></div> : <div className="p-5">
              {run.isError && <p className="mb-4 rounded-xl border border-destructive/20 bg-destructive/5 p-3 text-xs leading-5 text-destructive" data-testid="text-run-refresh-error">{t('research.refreshError')}</p>}
              {cancelRun.isPending && cancelRun.variables?.id === runId && <p className="mb-4 rounded-xl border border-accent/30 bg-accent/10 p-3 text-xs leading-5 text-muted-foreground" role="status" data-testid="text-cancel-pending">{t('research.cancelPending')}</p>}
              {cancelError && <p className="mb-4 rounded-xl border border-destructive/20 bg-destructive/5 p-3 text-xs leading-5 text-destructive" role="alert" data-testid="text-cancel-error">{t(cancelError)}</p>}
              {current.sources?.length ? <div className="mb-5 rounded-xl border border-border bg-secondary/30 p-4"><p className="mb-3 text-[10px] font-semibold uppercase tracking-[.13em] text-muted-foreground">{t('research.sources')}</p><div className="space-y-2">{current.sources.map(source => <div key={source.key} className="flex items-center justify-between gap-3 text-sm"><div className="min-w-0"><p className="truncate font-medium">{source.name}</p><p className="text-[11px] text-muted-foreground">{[plural('research.sourceCandidateCount', source.candidateCount, { count: formatNumber(source.candidateCount) }), plural('research.sourceSavedCount', source.persistedCount, { count: formatNumber(source.persistedCount) }), source.error].filter(Boolean).join(' · ')}</p></div><Pill tone={runTone(source.status)}>{knownValueLabel(source.status, sourceStatusKeys, t)}</Pill></div>)}</div></div> : null}
              <div className="mb-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div><p className="text-[10px] font-semibold uppercase tracking-[.13em] text-muted-foreground">{t('research.sources')}</p><p className="mt-1 text-sm font-semibold">{plural('research.sourcesProgress', current.totalSources ?? 0, { completed: formatNumber(current.completedSources ?? 0), total: formatNumber(current.totalSources ?? 0) })}</p></div>
                <div><p className="text-[10px] font-semibold uppercase tracking-[.13em] text-muted-foreground">{t('research.failedSources')}</p><p className="mt-1 text-sm font-semibold">{formatNumber(current.failedSources ?? 0)}</p></div>
                <div><p className="text-[10px] font-semibold uppercase tracking-[.13em] text-muted-foreground">{t('research.candidates')}</p><p className="mt-1 text-sm font-semibold">{formatNumber(current.discoveredCandidates ?? 0)}</p></div>
                <div><p className="text-[10px] font-semibold uppercase tracking-[.13em] text-muted-foreground">{t('research.saved')}</p><p className="mt-1 text-sm font-semibold">{formatNumber(current.persistedOpportunities ?? 0)}</p></div>
              </div>
              <div className="space-y-5">
                {eventsState === 'loading' && <p className="text-sm text-muted-foreground" data-testid="state-events-loading">{t('research.loadingActivity')}</p>}
                {events.isError && <div className="rounded-xl border border-destructive/20 bg-destructive/5 p-4 text-sm leading-6 text-muted-foreground" data-testid="state-events-error"><p className="text-destructive">{t('research.activityError')}</p><Button variant="outline" className="mt-3" onClick={() => events.refetch()} disabled={events.isFetching} data-testid="button-retry-events">{events.isFetching ? <Loader2 className="h-4 w-4 animate-spin" /> : null}{t('common.tryAgain')}</Button></div>}
                {eventsState === 'empty' && <p className="text-sm text-muted-foreground" data-testid="state-events-empty">{t('research.waitingActivity')}</p>}
                {timeline.map(event => <div className="flex gap-4" key={event.id}><div className="flex flex-col items-center"><span className={cx('grid h-7 w-7 place-items-center rounded-full', event.status === 'completed' ? 'bg-primary/10 text-primary' : event.status === 'failed' ? 'bg-destructive/10 text-destructive' : 'bg-accent/20 text-foreground')}>{event.status === 'completed' ? <Check className="h-3.5 w-3.5" /> : event.status === 'failed' ? <X className="h-3.5 w-3.5" /> : <span className="h-2 w-2 rounded-full bg-accent pulse-dot" />}</span><span className="mt-1 h-full w-px bg-border" /></div><div className="pb-3"><p className="text-sm leading-5">{localizedResearchEvent(event, t)}</p>{event.status === 'failed' && typeof event.metadata?.message === 'string' && event.metadata.message && <p className="mt-2 rounded-lg bg-destructive/5 px-3 py-2 text-xs leading-5 text-muted-foreground">{t('research.event.detail', { message: event.metadata.message })}</p>}<p className="mt-1 text-[11px] text-muted-foreground">{formatDate(event.createdAt, { hour: 'numeric', minute: '2-digit' })}</p></div></div>)}
              </div>
              {current.errorSummary && <div className="mt-3 rounded-xl border border-destructive/20 bg-destructive/5 p-4 text-sm leading-6 text-muted-foreground" data-testid="text-run-error-summary">{current.errorSummary}</div>}
              {current.providerMessage && <div className="mt-3 rounded-xl border border-accent/30 bg-accent/10 p-4 text-sm leading-6 text-muted-foreground">{providerKey ? t(providerKey) : current.providerMessage}</div>}
              {current.results?.length ? <div className="mt-3 border-t border-border pt-5"><SectionLabel>{t('research.results')}</SectionLabel><div className="grid gap-3">{current.results.map(item => <OpportunityCard key={item.id} opportunity={item} />)}</div></div> : null}
            </div>}
          </Card>
        </div>
      </div>
    </AppShell>
  );
}

export function CalendarPage() {
  const { t, formatDate, formatNumber } = useI18n();
  const { data, isLoading, isError, refetch } = useGetApplicationCalendar({ query: { queryKey: getGetApplicationCalendarQueryKey() } });
  const events = [...(data || [])].sort((a, b) => new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime());
  return (
    <AppShell>
      <PageHeader eyebrow={t('calendar.eyebrow')} title={t('calendar.title')} copy={t('calendar.copy')} />
      {isLoading ? <LoadingState label={t('calendar.loading')} /> : isError ? <ErrorState title={t('calendar.loadError')} onRetry={() => { void refetch(); }} /> : events.length ? <>
        <p className="mb-4 text-sm text-muted-foreground">{t('calendar.eventCount', { count: formatNumber(events.length) })}</p>
        <Card className="divide-y divide-border/70">
          {events.map(event => <article key={event.id} className="flex min-w-0 flex-col gap-4 p-5 sm:flex-row sm:items-center" data-testid={`calendar-event-${event.id}`}>
            <span className={cx('grid h-11 w-11 shrink-0 place-items-center rounded-xl', event.completed ? 'bg-primary/10 text-primary' : 'bg-accent/20 text-foreground')}>{event.kind === 'task' ? <ListChecks aria-hidden="true" className="h-5 w-5" /> : event.kind === 'interview' ? <ClipboardCheck aria-hidden="true" className="h-5 w-5" /> : <CalendarDays aria-hidden="true" className="h-5 w-5" />}</span>
            <div className="min-w-0 flex-1"><div className="flex flex-wrap items-center gap-2"><Pill tone={event.completed ? 'teal' : 'amber'}>{knownValueLabel(event.kind, calendarKindKeys, t)}</Pill>{event.completed && <span className="text-xs font-medium text-primary">{t('common.completed')}</span>}</div><h2 className="mt-2 break-words font-display text-xl">{event.title}</h2><p className="mt-1 text-sm text-muted-foreground">{formatDate(event.startsAt, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}{event.endsAt ? ` – ${formatDate(event.endsAt, { hour: 'numeric', minute: '2-digit' })}` : ''}</p></div>
            <Link href={`/applications/${event.planId}`} className="interactive-control press-feedback inline-flex min-h-11 shrink-0 items-center justify-center gap-2 rounded-xl border border-border px-3 text-sm font-semibold text-primary hover:border-tertiary/40 hover:bg-tertiary/5" data-testid={`link-calendar-plan-${event.id}`}>{t('calendar.openApplication')}<ArrowUpRight aria-hidden="true" className="h-4 w-4" /></Link>
          </article>)}
        </Card>
      </> : <EmptyState icon={CalendarDays} title={t('calendar.emptyTitle')} copy={t('calendar.emptyCopy')} />}
    </AppShell>
  );
}

export function NotificationsPage() {
  const { t, formatDate, formatNumber } = useI18n();
  const queryClient = useQueryClient();
  const params = { limit: 100 };
  const { data, isLoading, isError, refetch } = useGetNotifications(params, { query: { queryKey: getGetNotificationsQueryKey(params), refetchInterval: 60_000 } });
  const markRead = useMarkNotificationRead();
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [markError, setMarkError] = useState<string | null>(null);
  const notifications = data || [];
  const unreadCount = notifications.filter(item => !item.readAt).length;
  const visible = unreadOnly ? notifications.filter(item => !item.readAt) : notifications;
  const mark = (notification: Notification) => {
    if (notification.readAt || markRead.isPending) return;
    setMarkError(null);
    markRead.mutate({ id: notification.id }, {
      onSuccess: () => { void queryClient.invalidateQueries({ predicate: query => query.queryKey[0] === '/api/notifications' }); },
      onError: () => setMarkError(notification.id),
    });
  };
  const notificationHref = (notification: Notification) => notification.planId ? `/applications/${notification.planId}` : notification.opportunityId ? `/opportunities/${notification.opportunityId}` : null;
  return (
    <AppShell>
      <PageHeader eyebrow={t('notifications.eyebrow')} title={t('notifications.title')} copy={t('notifications.copy')} />
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3"><p className="text-sm text-muted-foreground">{t('notifications.count', { count: formatNumber(notifications.length) })} · {t('notifications.unreadSummary', { count: formatNumber(unreadCount) })}</p><div className="flex gap-2" role="group" aria-label={t('nav.notifications')}><Button type="button" variant={unreadOnly ? 'primary' : 'outline'} aria-pressed={!unreadOnly} onClick={() => setUnreadOnly(false)} data-testid="button-notifications-all">{t('common.all')}</Button><Button type="button" variant={unreadOnly ? 'primary' : 'outline'} aria-pressed={unreadOnly} onClick={() => setUnreadOnly(true)} data-testid="button-notifications-unread">{t('notifications.unreadFilter')} {unreadCount > 0 && <span>{formatNumber(unreadCount)}</span>}</Button></div></div>
      {isLoading ? <LoadingState label={t('notifications.loading')} /> : isError ? <ErrorState title={t('notifications.loadError')} onRetry={() => { void refetch(); }} /> : visible.length ? <Card className="divide-y divide-border/70">{visible.map(notification => {
        const href = notificationHref(notification);
        return <article key={notification.id} className={cx('min-w-0 p-5', !notification.readAt && 'bg-primary/[.03]')} data-testid={`notification-${notification.id}`}>
          <div className="flex min-w-0 flex-col gap-4 sm:flex-row sm:items-start">
            <span className={cx('mt-0.5 grid h-11 w-11 shrink-0 place-items-center rounded-xl', notification.readAt ? 'bg-muted text-muted-foreground' : 'bg-accent/20 text-foreground')}><Bell aria-hidden="true" className="h-5 w-5" /></span>
            <div className="min-w-0 flex-1"><div className="flex flex-wrap items-center gap-2"><Pill tone={notification.readAt ? 'muted' : 'teal'}>{knownValueLabel(notification.kind, notificationKindKeys, t)}</Pill><Pill tone="muted">{knownValueLabel(notification.category, notificationCategoryKeys, t)}</Pill>{!notification.readAt && <span className="text-xs font-semibold text-primary">{t('common.unread')}</span>}</div>{href ? <Link href={href} onClick={() => mark(notification)} className="interactive-control press-feedback mt-2 block rounded-lg text-left hover:text-tertiary" data-testid={`link-notification-${notification.id}`}><h2 className="break-words font-display text-xl">{notification.title}</h2></Link> : <h2 className="mt-2 break-words font-display text-xl">{notification.title}</h2>}<p className="mt-2 whitespace-pre-line break-words text-sm leading-6 text-muted-foreground">{notification.body}</p><p className="mt-3 text-xs text-muted-foreground">{notification.status === 'pending' ? t('notifications.scheduled', { date: formatDate(notification.scheduledFor, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) }) : formatDate(notification.scheduledFor, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}{notification.readAt ? ` · ${t('common.read')} ${formatDate(notification.readAt, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}` : ''}</p>{markError === notification.id && <p role="alert" className="mt-2 text-sm text-destructive">{t('notifications.markReadError')}</p>}</div>
            {!notification.readAt && <Button type="button" variant="outline" onClick={() => mark(notification)} disabled={markRead.isPending} className="shrink-0" data-testid={`button-mark-read-${notification.id}`}>{markRead.isPending && markRead.variables?.id === notification.id ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : <Check aria-hidden="true" className="h-4 w-4" />}{t('notifications.markRead')}</Button>}
          </div>
        </article>;
      })}</Card> : <EmptyState icon={Bell} title={t(unreadOnly ? 'notifications.unreadEmptyTitle' : 'notifications.emptyTitle')} copy={t(unreadOnly ? 'notifications.unreadEmptyCopy' : 'notifications.emptyCopy')} />}
    </AppShell>
  );
}

function parseReminderDays(value: string): number[] | null {
  if (!value.trim()) return [];
  const parts = value.split(',').map(part => part.trim());
  if (parts.length > 8 || parts.some(part => !/^\d+$/.test(part))) return null;
  const days = parts.map(Number);
  if (days.some(day => day < 0 || day > 90) || new Set(days).size !== days.length) return null;
  return days.sort((a, b) => a - b);
}

function NotificationPreferencesCard() {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const { data, isLoading, isError, refetch } = useGetNotificationPreferences({ query: { queryKey: getGetNotificationPreferencesQueryKey() } });
  const save = useUpdateNotificationPreferences();
  const [form, setForm] = useState<NotificationPreferencesInput | null>(null);
  const [reminderDays, setReminderDays] = useState('');
  const [feedback, setFeedback] = useState<'idle' | 'saved' | 'error' | 'invalid'>('idle');
  useEffect(() => {
    if (data) {
      setForm({ inAppEnabled: data.inAppEnabled, emailEnabled: data.emailEnabled, frequency: data.frequency, deadlineReminderDays: [...data.deadlineReminderDays], categories: [...data.categories], timezone: data.timezone, locale: data.locale });
      setReminderDays(data.deadlineReminderDays.join(', '));
    }
  }, [data]);
  if (isLoading) return <Card className="p-6"><LoadingState label={t('common.loading')} /></Card>;
  if (isError || !data) return <Card className="p-6"><ErrorState title={t('settings.notificationsLoadError')} onRetry={() => { void refetch(); }} /></Card>;
  if (!form) return null;
  const update = <K extends keyof NotificationPreferencesInput>(key: K, value: NotificationPreferencesInput[K]) => { setFeedback('idle'); setForm(current => current ? { ...current, [key]: value } : current); };
  const toggleCategory = (category: typeof notificationCategoryValues[number]) => {
    const categories = form.categories.includes(category) ? form.categories.filter(item => item !== category) : [...form.categories, category];
    update('categories', categories);
  };
  const submit = () => {
    const days = parseReminderDays(reminderDays);
    if (!days || !form.timezone.trim()) { setFeedback('invalid'); return; }
    setFeedback('idle');
    save.mutate({ data: { ...form, deadlineReminderDays: days, timezone: form.timezone.trim(), locale } }, {
      onSuccess: () => { void queryClient.invalidateQueries({ queryKey: getGetNotificationPreferencesQueryKey() }); void queryClient.invalidateQueries({ predicate: query => query.queryKey[0] === '/api/notifications' }); setFeedback('saved'); },
      onError: () => setFeedback('error'),
    });
  };
  return (
    <Card className="min-w-0 p-5 sm:p-7" data-testid="card-notification-preferences">
      <SectionLabel>{t('settings.notifications')}</SectionLabel>
      <p className="mb-5 max-w-2xl text-sm leading-6 text-muted-foreground">{t('settings.notificationsCopy')}</p>
      <div className="grid gap-6 lg:grid-cols-2">
        <div className="space-y-4"><PreferenceToggle label={t('settings.inAppEnabled')} hint={t('settings.inAppHint')} checked={form.inAppEnabled} onChange={checked => update('inAppEnabled', checked)} testId="toggle-in-app" /><PreferenceToggle label={t('settings.emailEnabled')} hint={t('settings.emailHint')} checked={form.emailEnabled} onChange={checked => update('emailEnabled', checked)} testId="toggle-email" /><p className={cx('rounded-xl border p-3 text-sm leading-6', data.emailDeliveryAvailable ? 'border-primary/20 bg-primary/5 text-primary' : 'border-accent/30 bg-accent/10 text-muted-foreground')} role="note">{t(data.emailDeliveryAvailable ? 'settings.emailAvailable' : 'settings.emailUnavailable')}</p><SelectField label={t('settings.frequency')} value={form.frequency} options={(['immediate', 'daily', 'weekly'] as const).map(value => ({ value, label: t(`settings.frequency.${value}`) }))} onChange={value => update('frequency', value as NotificationPreferencesInput['frequency'])} testId="select-notification-frequency" /></div>
        <div className="space-y-4"><fieldset className="min-w-0"><legend className="text-sm font-semibold">{t('settings.categories')}</legend><div className="mt-2 grid gap-1 sm:grid-cols-2">{notificationCategoryValues.map(category => <CheckboxField key={category} label={knownValueLabel(category, notificationCategoryKeys, t)} checked={form.categories.includes(category)} onChange={() => toggleCategory(category)} testId={`toggle-category-${category}`} />)}</div></fieldset><Field label={t('settings.reminderDays')} value={reminderDays} onChange={value => { setReminderDays(value); setFeedback('idle'); }} placeholder="7, 30, 90" testId="input-reminder-days" /><p className="text-xs leading-5 text-muted-foreground">{t('settings.reminderDaysHint')}</p>{feedback === 'invalid' && <p role="alert" className="text-sm text-destructive">{t('settings.reminderDaysInvalid')}</p>}<Field label={t('settings.preferenceTimezone')} value={form.timezone} onChange={value => update('timezone', value)} placeholder={t('profile.timezonePlaceholder')} testId="input-notification-timezone" /></div>
      </div>
      <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-5"><Button onClick={submit} disabled={save.isPending} aria-busy={save.isPending} data-testid="button-save-notification-preferences">{save.isPending ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : <Check aria-hidden="true" className="h-4 w-4" />}{save.isPending ? t('common.saving') : t('settings.saveNotifications')}</Button>{feedback === 'saved' && <p role="status" className="text-sm font-medium text-primary">{t('settings.notificationsSaved')}</p>}{feedback === 'error' && <p role="alert" className="text-sm text-destructive">{t('settings.notificationsSaveError')}</p>}</div>
    </Card>
  );
}

function PreferenceToggle({ label, hint, checked, onChange, testId }: { label: string; hint: string; checked: boolean; onChange: (checked: boolean) => void; testId: string }) {
  return <label className="interactive-control flex min-h-11 min-w-0 items-start gap-3 rounded-xl p-2"><input type="checkbox" checked={checked} onChange={event => onChange(event.target.checked)} className="mt-1 h-4 w-4 shrink-0 accent-[hsl(var(--primary))]" data-testid={testId} /><span className="min-w-0"><span className="block text-sm font-semibold">{label}</span><span className="mt-1 block text-xs leading-5 text-muted-foreground">{hint}</span></span></label>;
}

export function SettingsPage() {
  const queryClient = useQueryClient();
  const { t } = useI18n();
  const { data: profile, isLoading, isError, error, refetch } = useGetProfile();
  const save = useUpsertProfile();
  const { data: user, isLoading: isUserLoading } = useGetCurrentAuthUser();
  const profileMissing = isError && isMissingProfileError(error);
  const [form, setForm] = useState<ProfileInput | null>(null);
  const [feedback, setFeedback] = useState<'idle' | 'saved' | 'error'>('idle');
  useEffect(() => {
    if (profile) {
      setForm(profileToForm(profile));
    } else if ((!isLoading && !isError) || (profileMissing && !isUserLoading)) {
      setForm(current => current ?? { ...emptyProfileInput(), displayName: user?.name ?? '' });
    }
  }, [profile, isLoading, isError, profileMissing, isUserLoading, user]);
  if (isError && !profileMissing) return <AppShell><ErrorState title={t('settings.loadError')} onRetry={() => { void refetch(); }} /></AppShell>;
  if (isLoading || isUserLoading || !form) return <AppShell><LoadingState label={t('settings.loadingPreferences')} /></AppShell>;
  function updateForm<K extends keyof ProfileInput>(key: K, value: ProfileInput[K]) {
    setFeedback('idle');
    setForm(current => current ? { ...current, [key]: value } : current);
  }
  const submit = () => {
    setFeedback('idle');
    save.mutate({ data: profileInputWithCommittedTags(form) }, {
      onSuccess: () => {
        invalidateProfileQueries(queryClient);
        setFeedback('saved');
      },
      onError: () => setFeedback('error'),
    });
  };
  return (
    <AppShell>
      <PageHeader eyebrow={t('settings.eyebrow')} title={t('settings.title')} copy={profile ? t('settings.copyExisting') : t('settings.copyMissing')} />
      <div className="grid gap-8 lg:grid-cols-[1fr_340px]">
        <Card className="min-w-0 p-6 sm:p-8">
          <div className="grid gap-5 sm:grid-cols-2">
            <Field label={t('common.displayName')} value={form.displayName} onChange={value => updateForm('displayName', value)} placeholder={t('common.yourNamePlaceholder')} testId="settings-display-name" />
            <Field label={t('common.country')} value={form.country} onChange={value => updateForm('country', value)} placeholder={t('common.countryPlaceholder')} testId="settings-country" />
            <Field label={t('common.educationLevel')} value={form.educationLevel} onChange={value => updateForm('educationLevel', value)} placeholder={t('common.educationLevelPlaceholder')} testId="settings-education" />
            <Field label={t('common.age')} value={form.age?.toString() || ''} onChange={value => updateForm('age', value ? Number(value) : null)} placeholder={t('common.agePlaceholder')} type="number" min={10} max={100} testId="settings-age" />
            <Field label={`${t('profile.citizenship')} (${t('common.optional')})`} value={form.citizenship || ''} onChange={value => updateForm('citizenship', value.trim() ? value : null)} placeholder={t('profile.citizenshipPlaceholder')} testId="settings-citizenship" />
            <Field label={`${t('profile.graduationYear')} (${t('common.optional')})`} value={form.graduationYear?.toString() || ''} onChange={value => updateForm('graduationYear', value ? Number(value) : null)} placeholder={t('profile.graduationYearPlaceholder')} type="number" min={2020} max={2100} testId="settings-graduation-year" />
            <TagField label={t('common.fields')} value={form.fields} onChange={value => updateForm('fields', value)} placeholder={t('common.yourFieldsPlaceholder')} testId="settings-fields" />
            <TagField label={`${t('profile.careerInterests')} (${t('common.optional')})`} value={form.careerInterests || []} onChange={value => updateForm('careerInterests', value)} placeholder={t('profile.careerInterestsPlaceholder')} testId="settings-career-interests" />
            <TagField label={t('common.skills')} value={form.skills} onChange={value => updateForm('skills', value)} placeholder={t('common.yourSkillsPlaceholder')} testId="settings-skills" />
            <TagField label={t('onboarding.languagesLabel')} value={form.languages} onChange={value => updateForm('languages', value)} placeholder={t('onboarding.languagesPlaceholder')} testId="settings-languages" />
            <TagField label={t('onboarding.goalsLabel')} value={form.goals} onChange={value => updateForm('goals', value)} placeholder={t('onboarding.goalsPlaceholder')} testId="settings-goals" />
            <TagField label={t('onboarding.typesLabel')} value={form.preferredTypes} onChange={value => updateForm('preferredTypes', value)} placeholder={t('onboarding.typesPlaceholder')} testId="settings-preferred-types" />
            <TagField label={t('onboarding.countriesLabel')} value={form.preferredCountries} onChange={value => updateForm('preferredCountries', value)} placeholder={t('onboarding.countriesPlaceholder')} testId="settings-preferred-countries" />
            <SelectField label={t('profile.participationPreference')} value={form.participationPreference || 'no_preference'} options={participationValues.map(value => ({ value, label: knownValueLabel(value, participationKeys, t) }))} onChange={value => updateForm('participationPreference', value as ProfileInput['participationPreference'])} testId="settings-participation" />
            <SelectField label={t('profile.fundingPreference')} value={form.fundingPreference || 'no_preference'} options={fundingPreferenceValues.map(value => ({ value, label: knownValueLabel(value, fundingPreferenceKeys, t) }))} onChange={value => updateForm('fundingPreference', value as ProfileInput['fundingPreference'])} testId="settings-funding" />
            <Field label={t('profile.timezone')} value={form.timezone || APP_TIMEZONE} onChange={value => updateForm('timezone', value)} placeholder={t('profile.timezonePlaceholder')} testId="settings-timezone" />
            <SelectField label={t('onboarding.budgetLabel')} value={form.budgetPreference} options={[{ value: 'No preference', label: t('common.noPreference') }, { value: 'Free only', label: t('preference.freeOnly') }, { value: 'Paid preferred', label: t('preference.paidPreferred') }]} onChange={value => updateForm('budgetPreference', value)} testId="settings-budget" />
            <SelectField label={t('onboarding.deadlineLabel')} value={form.deadlinePreference || 'No preference'} options={[{ value: 'No preference', label: t('common.noPreference') }, { value: 'Within 30 days', label: t('preference.within30Days') }, { value: 'Within 90 days', label: t('preference.within90Days') }]} onChange={value => updateForm('deadlinePreference', value === 'No preference' ? null : value)} testId="settings-deadline" />
          </div>
          <div className="mt-7"><LanguageProficiencyField value={form.languageProficiency || []} onChange={value => updateForm('languageProficiency', value)} testId="settings-language-proficiency" /></div>
          <div className="mt-8 flex flex-col items-stretch justify-end gap-3 border-t border-border pt-6 sm:flex-row sm:flex-wrap sm:items-center"><Button onClick={submit} disabled={save.isPending} aria-busy={save.isPending} data-testid="button-save-settings">{save.isPending ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : <Check aria-hidden="true" className="h-4 w-4" />}{save.isPending ? t('common.saving') : t('settings.saveChanges')}</Button>{feedback === 'error' && <p role="alert" className="text-sm leading-6 text-destructive">{t('settings.saveError')}</p>}{feedback === 'saved' && <p role="status" className="text-sm leading-6 text-primary">{t('settings.saved')}</p>}</div>
        </Card>
        <div className="space-y-4">
          <Card className="p-6"><p className="text-[10px] font-semibold uppercase tracking-[.15em] text-muted-foreground">{t('settings.account')}</p><div className="mt-4 flex items-center gap-3"><span className="grid h-10 w-10 place-items-center rounded-full bg-secondary text-primary">{(user?.name || form.displayName).slice(0, 1).toUpperCase()}</span><div><p className="text-sm font-semibold">{user?.name || form.displayName}</p><p className="text-xs text-muted-foreground">{user?.email || t('common.signedInAccount')}</p></div></div><div className="mt-5 flex items-center gap-2 border-t border-border pt-4 text-xs text-primary"><ShieldCheck className="h-4 w-4" />{t('settings.privateWorkspace')}</div></Card>
          <Card className="p-6"><LanguageSwitcher showLabel testId="select-settings-language" /></Card>
          <Card className="p-6"><p className="text-[10px] font-semibold uppercase tracking-[.15em] text-muted-foreground">{t('settings.yourData')}</p><p className="mt-3 text-sm leading-6 text-muted-foreground">{t('settings.dataCopy')}</p></Card>
        </div>
      </div>
      <div className="mt-8"><NotificationPreferencesCard /></div>
    </AppShell>
  );
}
