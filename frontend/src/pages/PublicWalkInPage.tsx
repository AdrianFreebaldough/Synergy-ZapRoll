import React, { useEffect, useMemo, useState } from 'react';
import { FormProvider, useForm } from 'react-hook-form';
import { useParams, useSearchParams } from 'react-router-dom';
import LoadingButton from '../components/ui/LoadingButton';
import PublicStatusCard from '../components/ui/PublicStatusCard';
import { fetchWalkInEventForm, submitAttendanceCheckIn } from '../services/eventWorkspaceService';
import DynamicQuestionRenderer from '../components/forms/DynamicQuestionRenderer';
import { normalizeParticipantName, normalizeParticipantNameAnswers } from '../utils/participantNames';
import { isEmptyFormAnswer } from '../utils/dynamicForm';
import { clearCheckInReceipt, readCheckInReceipt, storeCheckInReceipt } from '../utils/checkInReceiptStorage';

type AnyRecord = Record<string, any>;
type WalkInValues = { session_id: string; [key: string]: any };
type Receipt = { sessionId: string; id: string; time: string; created: boolean; sessionTitle?: string; venue?: string; name?: string; studentNumber?: string };

function readReceipt(sessionId: string): Receipt | null {
  if (!sessionId || typeof window === 'undefined') return null;
  try {
    const value = readCheckInReceipt(sessionId);
    if (!value?.checkin_id || !Number.isFinite(Date.parse(String(value.checked_in_at || '')))) return null;
    return { sessionId, id: String(value.checkin_id), time: String(value.checked_in_at), created: false, sessionTitle: String(value.session_title || '') || undefined, venue: String(value.venue || '') || undefined, name: String(value.participant_name || '') || undefined, studentNumber: String(value.student_number || '') || undefined };
  } catch { return null; }
}

function templatePages(value: unknown): AnyRecord[] {
  let parsed: any = value;
  if (typeof parsed === 'string') { try { parsed = JSON.parse(parsed); } catch { return []; } }
  for (let depth = 0; depth < 4 && parsed && typeof parsed === 'object'; depth++) {
    const nested = parsed.walkin_template ?? parsed.walkInTemplate ?? parsed.template ?? parsed.data;
    if (!nested || nested === parsed) break;
    parsed = typeof nested === 'string' ? (() => { try { return JSON.parse(nested); } catch { return nested; } })() : nested;
  }
  if (!parsed || typeof parsed !== 'object') return [];
  let sourcePages: AnyRecord[];
  if (Array.isArray(parsed.pages)) sourcePages = parsed.pages;
  else if (Array.isArray(parsed.questions)) {
    const groups = parsed.questions.some((item: any) => Array.isArray(item?.questions) || Array.isArray(item?.sections));
    sourcePages = groups ? parsed.questions : [{ id: 'walkin_page_1', title: parsed.title, description: parsed.description ?? parsed.instructions, questions: parsed.questions }];
  } else if (Array.isArray(parsed.sections)) sourcePages = parsed.sections;
  else if (Array.isArray(parsed) && parsed.length) sourcePages = parsed.some((item: any) => Array.isArray(item?.questions) || Array.isArray(item?.sections))
    ? parsed : [{ id: 'walkin_page_1', questions: parsed }];
  else return [];

  const combineConditions = (parent: any, own: any) => {
    const conditions = [parent, own].filter(Boolean).flatMap(condition => Array.isArray(condition?.all) ? condition.all : [condition]);
    return conditions.length > 1 ? { all: conditions } : conditions[0];
  };
  const normalizeCondition = (condition: any): any => {
    if (!condition || typeof condition !== 'object') return condition;
    if (Array.isArray(condition.all)) return { ...condition, all: condition.all.map(normalizeCondition) };
    if (Array.isArray(condition.any)) return { ...condition, any: condition.any.map(normalizeCondition) };
    return { ...condition, questionId: String(condition.questionId ?? condition.question_id ?? '').replace(/^metadata\./, '') };
  };
  const flatten = (items: any[], pageIndex: number, inheritedIf?: any, inheritedRequired = false): any[] =>
    (items || []).flatMap((item: any, index: number) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
      const showIf = normalizeCondition(combineConditions(inheritedIf, item.showIf ?? item.show_if));
      const required = item.required ?? item.is_required ?? item.isRequired ?? inheritedRequired;
      const children = Array.isArray(item.questions) ? item.questions : Array.isArray(item.sections) ? item.sections : null;
      if (children) {
        const header = item.title || item.description ? [{
          id: String(item.id ?? `walkin_group_${pageIndex}_${index}`).replace(/^metadata\./, ''),
          type: 'header', label: item.title ?? '', description: item.description ?? item.subtitle, required: false,
          ...(showIf ? { showIf } : {}),
        }] : [];
        return [...header, ...flatten(children, pageIndex, showIf, required)];
      }
      return [{
        ...item,
        id: String(item.id ?? item.field ?? item.key ?? item.name ?? `walkin_${pageIndex}_${index}`).replace(/^metadata\./, ''),
        label: item.label ?? item.title ?? item.header ?? item.prompt ?? '',
        type: item.type ?? item.question_type ?? item.questionType ?? item.input_type ?? item.field_type ?? 'text',
        required,
        options: item.options ?? item.choices ?? [],
        statements: item.statements ?? item.rows ?? [],
        hasOther: item.hasOther ?? item.has_other ?? false,
        ...(showIf ? { showIf } : {}),
      }];
    });
  return sourcePages.filter(page => page && typeof page === 'object').map((page, index) => ({
    ...page,
    id: page.id ?? page.key ?? `walkin_page_${index + 1}`,
    title: page.title ?? page.section_title ?? '',
    description: page.description ?? page.instructions ?? page.subtitle ?? '',
    questions: flatten(
      Array.isArray(page.questions) ? page.questions : Array.isArray(page.sections) ? page.sections : [],
      index,
      page.showIf ?? page.show_if,
      page.required ?? page.is_required ?? false,
    ),
  }));
}

function questionPurpose(question: AnyRecord): 'full_name' | 'email' | 'role_id' | 'student_number' | '' {
  const identity = [question.field, question.name, question.key, question.id, question.label]
    .filter(Boolean).join(' ').toLowerCase().replace(/[^a-z0-9]+/g, '_');
  if (/full_name|participant_name|attendee_name/.test(identity) || /full\s+name/i.test(String(question.label || ''))) return 'full_name';
  if (/email/.test(identity)) return 'email';
  if (/student.*(number|no|id)|studentnumber/.test(identity)) return 'student_number';
  if (/role_id|participant_category|participant_type|category/.test(identity) || /participant\s+(category|type)/i.test(String(question.label || ''))) return 'role_id';
  return '';
}

const PublicWalkInPage: React.FC = () => {
  const { eventId = '' } = useParams<{ eventId: string }>();
  const [searchParams] = useSearchParams();
  const querySessionId = searchParams.get('sessionId') || searchParams.get('schedule_id') || searchParams.get('session_id') || '';
  const [status, setStatus] = useState<'loading' | 'ready' | 'closed' | 'error'>('loading');
  const [config, setConfig] = useState<any>(null);
  const [pageError, setPageError] = useState('');
  const [pageErrorKind, setPageErrorKind] = useState<'error' | 'capacity'>('error');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [requestedSessionNotice, setRequestedSessionNotice] = useState('');
  const [refreshKey, setRefreshKey] = useState(0);
  const methods = useForm<WalkInValues>({ defaultValues: { session_id: querySessionId } });
  const { register, handleSubmit, watch, formState: { isSubmitting } } = methods;
  const selectedSessionId = watch('session_id');
  const openSessions: AnyRecord[] = config?.openSessions || [];
  const session = openSessions.find((item: AnyRecord) => item.id === selectedSessionId);
  const walkinTemplate = config?.walkin_template;
  const walkinPages = useMemo(() => templatePages(walkinTemplate), [walkinTemplate]);
  const walkinQuestions = useMemo(() => walkinPages.flatMap(page => page.questions || []), [walkinPages]);

  useEffect(() => {
    let active = true;
    setStatus('loading');
    void fetchWalkInEventForm(eventId).then(result => {
      if (!active) return;
      const data = result.data;
      setConfig(data);
      const sessions: AnyRecord[] = data.openSessions || [];
      const requested = querySessionId ? sessions.find(item => item.id === querySessionId && !item.full) : null;
      if (querySessionId && !requested) setRequestedSessionNotice('The requested session is currently closed or full. Select an open session to continue.');
      else setRequestedSessionNotice('');
      const selected = data.requireSessionSelection ? null : requested || (sessions.length === 1 && !sessions[0].full ? sessions[0] : null);
      if (selected) {
        methods.setValue('session_id', selected.id);
        const saved = readReceipt(String(selected.id));
        if (saved) setReceipt({ ...saved, sessionTitle: selected.title, venue: selected.venue || undefined });
      } else {
        methods.setValue('session_id', '');
      }
      setStatus('ready');
    }).catch((error: any) => {
      if (!active) return;
      const code = error.response?.status;
      setPageError('We could not load the configured walk-in form. Please verify the link or contact the event organizers.');
      setStatus(code === 410 ? 'closed' : 'error');
    });
    return () => { active = false; };
  }, [eventId, querySessionId, methods.setValue, refreshKey]);

  useEffect(() => {
    if (!selectedSessionId) { setReceipt(null); return; }
    setReceipt(readReceipt(selectedSessionId));
  }, [selectedSessionId]);

  const submit = async (values: WalkInValues) => {
    setPageError(''); setPageErrorKind('error'); setFieldErrors({});
    if (!session || !walkinQuestions.length) { setPageError('The configured walk-in form or an available session could not be found.'); return; }
    const allValues = methods.getValues() as AnyRecord;
    const matchesCondition = (condition: any): boolean => {
      if (!condition) return true;
      if (Array.isArray(condition.all)) return condition.all.every(matchesCondition);
      if (Array.isArray(condition.any)) return condition.any.some(matchesCondition);
      const actual = allValues[String(condition.questionId ?? condition.question_id ?? '').replace(/^metadata\./, '')];
      const expected = condition.equals ?? condition.value;
      return Array.isArray(actual) ? actual.some(value => String(value) === String(expected)) : String(actual ?? '') === String(expected ?? '');
    };
    const visibleQuestions = walkinQuestions.filter(question => matchesCondition(question.showIf ?? question.show_if));
    const visibleIds = new Set(visibleQuestions.flatMap(question => question.hasOther ? [String(question.id), `${question.id}_other`] : [String(question.id)]));
    const answers = normalizeParticipantNameAnswers(
      Object.fromEntries(Object.entries(allValues).filter(([key, value]) => visibleIds.has(key) && !isEmptyFormAnswer(value))),
      visibleQuestions,
    );
    const findQuestion = (purpose: string) => walkinQuestions.find(question => questionPurpose(question) === purpose);
    const nameQuestion = findQuestion('full_name');
    const emailQuestion = findQuestion('email');
    const roleQuestion = findQuestion('role_id');
    const studentQuestion = findQuestion('student_number');
    const fullName = normalizeParticipantName(nameQuestion ? answers[String(nameQuestion.id)] : '');
    const email = String(emailQuestion ? answers[String(emailQuestion.id)] ?? '' : '').trim().toLowerCase();
    const roleId = String(roleQuestion ? answers[String(roleQuestion.id)] ?? '' : (config?.roles?.length === 1 ? config.roles[0].id : '')).trim();
    const studentNumber = String(studentQuestion ? answers[String(studentQuestion.id)] ?? '' : '').trim();
    if (!fullName) { setFieldErrors(nameQuestion ? { [String(nameQuestion.id)]: 'Full name is required.' } : {}); setPageError('The configured walk-in form must collect a participant name.'); return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { setFieldErrors(emailQuestion ? { [String(emailQuestion.id)]: 'Enter a valid email address.' } : {}); setPageError('The configured walk-in form must collect a valid email address.'); return; }
    if (!roleId) { setFieldErrors(roleQuestion ? { [String(roleQuestion.id)]: 'Select a configured participant category.' } : {}); setPageError('Select a participant category from the configured walk-in form.'); return; }
    const metadata: Record<string, unknown> = { ...answers, full_name: fullName };
    if (studentNumber) metadata.student_number = studentNumber;
    try {
      const result = await submitAttendanceCheckIn(eventId, {
        session_id: values.session_id,
        checkin_mode: 'walk-in',
        email,
        full_name: fullName,
        role_id: roleId,
        ...(studentNumber ? { student_number: studentNumber } : {}),
        metadata,
        ...(Object.keys(answers).length ? { answers } : {}),
      });
      const data = result.body?.data;
      const saved: Receipt = { sessionId: values.session_id, id: String(data?.checkin_id || ''), time: String(data?.checked_in_at || ''), created: data?.created === true, sessionTitle: session.title, venue: session.venue || undefined, name: fullName, studentNumber: studentNumber || undefined };
      if (!saved.id || !Number.isFinite(Date.parse(saved.time))) throw new Error('The check-in response did not include a valid receipt.');
      try { storeCheckInReceipt(saved.sessionId, { checkin_id: saved.id, checked_in_at: saved.time, participant_name: saved.name, session_title: saved.sessionTitle, venue: saved.venue, student_number: saved.studentNumber }); } catch { /* Keep the receipt visible in memory. */ }
      setReceipt(saved);
    } catch (error: any) {
      const body = error.response?.data || {};
      setFieldErrors(body.fields || {});
      if (error.response?.status === 410 || error.response?.status === 409) {
        setPageError(String(body.message || 'The selected session could not accept this check-in.'));
        setPageErrorKind(error.response.status === 409 ? 'capacity' : 'error');
        return;
      }
      if (/capacity|full/i.test(String(body.message || ''))) {
        setPageErrorKind('capacity');
        setPageError('This session or participant category has reached capacity. Please select another available session or ask the check-in desk for assistance.');
      } else if (/already checked|duplicate|already registered/i.test(String(body.message || ''))) setPageError(String(body.message));
      else if (error.response?.status === 400) setPageError('Review the highlighted fields and try again.');
      else if (error.response?.status === 404) setPageError('The selected session or participant category is no longer available. Refresh the page or ask the check-in desk for help.');
      else setPageError('We could not submit your walk-in registration. Please try again or ask the event check-in desk for assistance.');
    }
  };

  if (status === 'loading') return <PublicStatusCard title="Loading Walk-In Form" description="Please wait while the configured form and available sessions load." tone="neutral" statusLabel="Loading" />;
  if (status === 'closed') return <PublicStatusCard title="Walk-In Check-In is Closed" description="Walk-in registration is not currently available for this event. Please contact the event organizers for assistance." tone="warning" statusLabel="Closed" />;
  if (status === 'error') return <PublicStatusCard title="Walk-In Form Unavailable" description={pageError || 'We could not load this form. Please verify the link or contact the event organizers.'} tone="error" statusLabel="Unavailable" actionLabel="Try Again" onAction={() => window.location.reload()} />;
  if (receipt && receipt.sessionId === selectedSessionId) return <PublicStatusCard title={receipt.created ? 'Check-in Confirmed' : 'Already Checked In'} description={receipt.created ? 'Your attendance has been recorded for this session.' : 'Your original attendance record is saved for this session.'} tone="success" statusLabel="Attendance Recorded" actionLabel="Check In Another Participant" onAction={() => { clearCheckInReceipt(receipt.sessionId); setReceipt(null); methods.reset({ session_id: selectedSessionId }); }}>
    <div className="rounded-xl border border-emerald-300/20 bg-emerald-300/[0.06] p-4 text-left"><p className="text-lg font-bold text-white">{receipt.sessionTitle || 'Confirmed session'}</p><p className="mt-1 text-sm font-medium text-emerald-100">{receipt.venue || 'Venue not specified'}</p></div>{receipt.name && <p className="mt-3">{receipt.name}</p>}{receipt.studentNumber && <p className="mt-1 text-sm text-app-text-secondary">Student No.: {receipt.studentNumber}</p>}<p className="mt-2 text-xs text-app-text-muted">Checked in {new Date(receipt.time).toLocaleString()}</p><p className="mt-4 border-t border-white/10 pt-4 text-sm text-app-text-secondary">{receipt.studentNumber ? 'Please take a screenshot of this confirmation page and keep your student number handy for your records.' : 'Please take a screenshot of this confirmation page for your records.'}</p>
  </PublicStatusCard>;

  return <main className="glass-card mx-auto max-w-3xl p-5 md:p-8">
    {walkinTemplate?.title && <h1 className="text-xl font-bold text-white">{walkinTemplate.title}</h1>}
    {walkinTemplate?.description && <p className="mt-2 whitespace-pre-wrap text-sm text-app-text-secondary">{walkinTemplate.description}</p>}
    {config?.currentDay && <span className="mt-3 inline-flex rounded-full border border-sky-300/20 bg-sky-300/[0.08] px-3 py-1 text-xs font-semibold text-sky-100">{config.currentDay.label}</span>}
    {requestedSessionNotice && <PublicStatusCard className="mt-4" title="Requested Session Unavailable" description="The session in this link is currently closed or full. Choose another available session or contact the event check-in desk." tone="warning" statusLabel="Session Notice" />}
    {pageError && <PublicStatusCard className="mt-4" title={pageErrorKind === 'capacity' ? 'Capacity Reached' : 'Unable to Complete Check-In'} description={pageError} tone={pageErrorKind === 'capacity' ? 'warning' : 'error'} statusLabel={pageErrorKind === 'capacity' ? 'Capacity' : 'Submission'} />}
    {openSessions.length === 0 ? <PublicStatusCard className="mt-6" title="No sessions are currently open for walk-in check-in." tone="info" statusLabel="No Open Sessions" actionLabel="Refresh" onAction={() => { setPageError(''); setRefreshKey(key => key + 1); }} /> : <FormProvider {...methods}><form className="mt-5 space-y-5" onSubmit={handleSubmit(submit)} noValidate>
      <fieldset className="space-y-3" aria-label="Select the session to attend"><legend className="mb-2 text-sm font-semibold text-white">Select your session</legend>{openSessions.map((item, index) => {
        const start = item.startsAt ? new Intl.DateTimeFormat(undefined, { timeZone: 'Asia/Manila', hour: 'numeric', minute: '2-digit' }).format(new Date(item.startsAt)) : '';
        const end = item.endsAt ? new Intl.DateTimeFormat(undefined, { timeZone: 'Asia/Manila', hour: 'numeric', minute: '2-digit' }).format(new Date(item.endsAt)) : '';
        const id = `walkin-session-${index}`;
        return <label key={item.id} htmlFor={id} className={`flex gap-3 rounded-xl border p-4 transition-colors ${selectedSessionId === item.id ? 'border-app-primary bg-app-primary/10' : 'border-white/10 bg-white/[0.02]'} ${item.full ? 'cursor-not-allowed opacity-55' : 'cursor-pointer hover:bg-white/[0.05]'}`}>
          <input id={id} type="radio" value={item.id} disabled={item.full} {...register('session_id', { required: true })} className="mt-1 accent-app-primary" />
          <span className="min-w-0 flex-1"><span className="block font-semibold text-white">{item.title || 'Session'}</span><span className="mt-1 block text-sm text-app-text-secondary">{item.venue || 'Venue not specified'}</span><span className="mt-1 block text-xs text-app-text-muted">{start}{start && end ? ' – ' : ''}{end} · Asia/Manila</span></span>
          <span className={`shrink-0 self-center text-xs font-semibold ${item.full ? 'text-rose-200' : 'text-emerald-200'}`}>{item.full ? 'Full' : item.capacity > 0 ? `${item.remainingSeats} seats left` : 'Open'}</span>
        </label>;
      })}</fieldset>
      {walkinPages.map(page => <section key={page.id || page.title} className="space-y-4 border-t border-white/10 pt-4">{page.title && page.title !== walkinTemplate?.title && <h2 className="text-base font-semibold text-white">{page.title}</h2>}{page.description && page.description !== walkinTemplate?.description && <p className="whitespace-pre-wrap text-sm text-app-text-secondary">{page.description}</p>}{(page.questions || []).map((question: AnyRecord) => <div key={question.id}><DynamicQuestionRenderer question={question as any} />{fieldErrors[question.id] && <p role="alert" className="mt-1 text-xs text-app-danger">{fieldErrors[question.id]}</p>}</div>)}</section>)}
      <LoadingButton type="submit" isLoading={isSubmitting} disabled={!session || session.full} loadingText="Submitting…">CHECK IN</LoadingButton>
    </form></FormProvider>}
  </main>;
};

export default PublicWalkInPage;
