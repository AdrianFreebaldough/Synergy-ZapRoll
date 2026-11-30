import React, { useEffect, useMemo, useState } from 'react';
import { FormProvider, useForm } from 'react-hook-form';
import { useParams, useSearchParams } from 'react-router-dom';
import LoadingButton from '../components/ui/LoadingButton';
import PublicStatusCard from '../components/ui/PublicStatusCard';
import { fetchAttendanceForm, fetchWalkInEventForm, submitAttendanceCheckIn } from '../services/eventWorkspaceService';
import DynamicQuestionRenderer from '../components/forms/DynamicQuestionRenderer';
import { isParticipantNameField, normalizeParticipantName, normalizeParticipantNameAnswers } from '../utils/participantNames';
import { isEmptyFormAnswer } from '../utils/dynamicForm';
import { clearCheckInReceipt, readCheckInReceipt, storeCheckInReceipt } from '../utils/checkInReceiptStorage';

type AnyRecord = Record<string, any>;
type WalkInValues = { session_id: string; full_name: string; email: string; role_id: string; category: string; metadata: Record<string, unknown>; [key: string]: any };
type Receipt = { sessionId: string; id: string; time: string; created: boolean; title?: string; name?: string; studentNumber?: string };
const SUMMIT_ID = 'dd191aad-6220-4683-96e0-c82e051acb9c';
const SUMMIT_CATEGORIES = [
  { label: 'Information Technology Student', program: 'Information Technology', student: true },
  { label: 'Information Systems Student', program: 'Information Systems', student: true },
  { label: 'Computer Science Student', program: 'Computer Science', student: true },
  { label: 'CCS Faculty Member', role: 'CCS Faculty Member' },
  { label: 'Alumni', role: 'Alumni' },
  { label: 'Other', role: 'Other' },
];
function readReceipt(sessionId: string): Receipt | null {
  if (!sessionId || typeof window === 'undefined') return null;
  try {
    const value = readCheckInReceipt(sessionId);
    if (!value?.checkin_id || !Number.isFinite(Date.parse(String(value.checked_in_at || '')))) return null;
    return { sessionId, id: String(value.checkin_id), time: String(value.checked_in_at), created: false, title: String(value.session_title || '') || undefined, name: String(value.participant_name || '') || undefined, studentNumber: String(value.student_number || '') || undefined };
  } catch { return null; }
}
function fieldDefinitions(value: unknown): Array<{ id: string; required: boolean; options: Array<{ value: string; label: string }> }> {
  const entries: Array<[string, any]> = Array.isArray(value)
    ? value.map((item: any, index) => [String(typeof item === 'string' ? item : item?.id ?? item?.field ?? item?.key ?? item?.name ?? `field_${index + 1}`), item])
    : value && typeof value === 'object' ? Object.entries(value as AnyRecord) : [];
  return entries.map(([rawId, raw]) => {
    const id = rawId.replace(/^metadata\./, '');
    const item = raw && typeof raw === 'object' ? raw : {};
    const options = Array.isArray(item.options) ? item.options.map((option: any) => typeof option === 'string'
      ? { value: option, label: option }
      : { value: String(option?.value ?? option?.id ?? option?.label ?? ''), label: String(option?.label ?? option?.name ?? option?.value ?? '') }).filter((option: any) => option.value && option.label) : [];
    return { id, required: Array.isArray(value) ? item.required !== false : Boolean(raw), options };
  }).filter(field => field.id && !['student_program', 'participant_category', 'participant_category_other'].includes(field.id));
}
function templatePages(value: unknown): AnyRecord[] {
  let parsed: any = value;
  if (typeof parsed === 'string') { try { parsed = JSON.parse(parsed); } catch { return []; } }
  for (let depth = 0; depth < 3 && parsed && typeof parsed === 'object'; depth++) {
    const nested = parsed.template ?? parsed.attendance_template ?? parsed.data;
    if (!nested || nested === parsed) break;
    parsed = typeof nested === 'string' ? (() => { try { return JSON.parse(nested); } catch { return nested; } })() : nested;
  }
  const candidates = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.pages) ? parsed.pages : Array.isArray(parsed?.questions) ? [{ id: 'walkin_page_1', title: parsed.title, description: parsed.description, questions: parsed.questions }] : [];
  return candidates.filter((page: any) => page && typeof page === 'object').map((page: any, pageIndex: number) => ({
    ...page, id: page.id ?? `walkin_page_${pageIndex + 1}`,
    questions: (page.questions || []).map((question: any, questionIndex: number) => ({
      ...question, id: String(question.id ?? question.key ?? question.name ?? `walkin_${pageIndex + 1}_${questionIndex + 1}`),
      label: question.label ?? question.title ?? question.header ?? '',
      type: question.type ?? question.input_type ?? question.question_type ?? 'text',
      required: question.required ?? question.is_required ?? false,
      options: question.options ?? question.choices ?? [], statements: question.statements ?? question.rows ?? [],
      hasOther: question.hasOther ?? question.has_other ?? false,
    })),
  }));
}

const PublicWalkInPage: React.FC = () => {
  const { eventId = '' } = useParams<{ eventId: string }>();
  const [searchParams] = useSearchParams();
  const querySessionId = searchParams.get('sessionId') || '';
  const [status, setStatus] = useState<'loading' | 'ready' | 'closed' | 'error'>('loading');
  const [config, setConfig] = useState<any>(null);
  const [pageError, setPageError] = useState('');
  const [pageErrorKind, setPageErrorKind] = useState<'error' | 'capacity'>('error');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [sessionForm, setSessionForm] = useState<any>(null);
  const [requestedSessionNotice, setRequestedSessionNotice] = useState('');
  const methods = useForm<WalkInValues>({ defaultValues: { session_id: querySessionId, metadata: {} } });
  const { register, handleSubmit, watch, formState: { isSubmitting } } = methods;
  const selectedSessionId = watch('session_id');
  const selectedCategory = watch('category');
  const selectedRoleId = watch('role_id');
  const summit = eventId.toLowerCase() === SUMMIT_ID;
  const session = (config?.sessions || []).find((item: AnyRecord) => item.id === selectedSessionId);
  const category = SUMMIT_CATEGORIES.find(item => item.label === selectedCategory);
  const selectedRole = summit
    ? (category?.student ? (config?.roles || []).find((role: AnyRecord) => String(role.name).toLowerCase() === 'student') : (config?.roles || []).find((role: AnyRecord) => String(role.name).toLowerCase() === String(category?.role || '').toLowerCase()))
    : (config?.roles || []).find((role: AnyRecord) => role.id === selectedRoleId);
  const metadataFields = useMemo(() => fieldDefinitions(selectedRole?.required_fields)
    .filter(field => !(summit && !category?.student && field.id === 'student_number')),
  [selectedRole, summit, category?.student]);

  useEffect(() => {
    let active = true;
    setStatus('loading');
    void fetchWalkInEventForm(eventId).then(result => {
      if (!active) return;
      const data = result.data;
      setConfig(data);
      const sessions = data.sessions || [];
      const requested = querySessionId ? sessions.find((item: AnyRecord) => item.id === querySessionId) : null;
      if (querySessionId && (!requested || requested.full)) {
        setRequestedSessionNotice(requested?.full ? 'The requested session is currently full. Select another open session to continue.' : 'The requested session is currently closed or full. Select another open session to continue.');
        methods.setValue('session_id', '');
        setStatus('ready');
        return;
      }
      const selected = requested || sessions.find((item: AnyRecord) => readReceipt(String(item.id))) || sessions[0];
      setRequestedSessionNotice('');
      if (selected) {
        methods.setValue('session_id', selected.id);
        const saved = readReceipt(String(selected.id));
        if (saved) setReceipt({ ...saved, title: selected.title });
      }
      setStatus('ready');
    }).catch((error: any) => {
      if (!active) return;
      const code = error.response?.status;
      setPageError('We could not load walk-in check-in for this event. Please verify the link or contact the event organizers.');
      setStatus(code === 410 ? 'closed' : 'error');
    });
    return () => { active = false; };
  }, [eventId, querySessionId, methods.setValue]);

  useEffect(() => {
    let active = true;
    setSessionForm(null);
    if (!selectedSessionId || !session) return;
    const configuredPages = templatePages(session.attendance_template);
    if (configuredPages.length) { setSessionForm({ pages: configuredPages }); return () => { active = false; }; }
    void fetchAttendanceForm(selectedSessionId).then(result => {
      if (active) setSessionForm(result.data);
    }).catch((error: any) => {
      if (active && error.response?.status !== 404 && error.response?.status !== 410) setPageError('Some session questions could not be loaded. Please try again or contact the event organizers.');
    });
    return () => { active = false; };
  }, [selectedSessionId, session?.id]);

  useEffect(() => {
    if (!selectedSessionId) { setReceipt(null); return; }
    setReceipt(readReceipt(selectedSessionId));
  }, [selectedSessionId]);

  const submit = async (values: WalkInValues) => {
    setPageError(''); setPageErrorKind('error'); setFieldErrors({});
    const resolvedRole = summit
      ? (category?.student ? (config?.roles || []).find((role: AnyRecord) => String(role.name).toLowerCase() === 'student') : (config?.roles || []).find((role: AnyRecord) => String(role.name).toLowerCase() === String(category?.role || '').toLowerCase()))
      : selectedRole;
    if (!session || !resolvedRole) { setPageError('Choose an available session and participant category.'); return; }
    const metadata: Record<string, unknown> = normalizeParticipantNameAnswers({ ...(values.metadata || {}) });
    for (const [key, value] of Object.entries(metadata)) if (isEmptyFormAnswer(value)) delete metadata[key];
    const allValues = methods.getValues() as AnyRecord;
    const studentNumberEntry = Object.entries({ ...allValues, ...metadata }).find(([key]) => /student[ _-]*(number|no|id)|studentnumber/i.test(key));
    const studentNumber = String(studentNumberEntry?.[1] ?? '').trim();
    if (summit) {
      metadata.participant_category = category?.label;
      if (category?.student) metadata.student_program = category.program;
      if (category?.label === 'Other') metadata.participant_category_other = String(metadata.participant_category_other || '').trim();
    }
    try {
      const questions = (sessionForm?.pages || []).flatMap((page: AnyRecord) => page.questions || []);
      const visibleQuestions = questions.filter((question: AnyRecord) => {
        const condition = question.showIf ?? question.show_if;
        const actual = condition ? allValues[String(condition.questionId ?? condition.question_id ?? '')] : undefined;
        const expected = condition?.equals ?? condition?.value;
        return !condition || (Array.isArray(actual)
          ? actual.some(value => String(value) === String(expected))
          : String(actual ?? '') === String(expected ?? ''));
      });
      const visibleIds = new Set(visibleQuestions.flatMap((question: AnyRecord) => question.hasOther ? [String(question.id), `${question.id}_other`] : [String(question.id)]));
      const answers = normalizeParticipantNameAnswers(Object.fromEntries(Object.entries(allValues).filter(([key, value]) => visibleIds.has(key) && !isEmptyFormAnswer(value))), visibleQuestions);
      const result = await submitAttendanceCheckIn(eventId, {
        session_id: values.session_id,
        checkin_mode: 'walk-in',
        email: values.email.trim(),
        full_name: normalizeParticipantName(values.full_name),
        role_id: resolvedRole.id,
        metadata,
        ...(Object.keys(answers).length ? { answers } : {}),
      });
      const data = result.body?.data;
      const saved: Receipt = { sessionId: values.session_id, id: String(data?.checkin_id || ''), time: String(data?.checked_in_at || ''), created: data?.created === true, title: session.title, name: normalizeParticipantName(values.full_name), studentNumber: studentNumber || undefined };
      if (!saved.id || !Number.isFinite(Date.parse(saved.time))) throw new Error('The check-in response did not include a valid receipt.');
      try { storeCheckInReceipt(saved.sessionId, { checkin_id: saved.id, checked_in_at: saved.time, participant_name: saved.name, session_title: saved.title, student_number: saved.studentNumber }); } catch { /* Keep the receipt visible in memory. */ }
      setReceipt(saved);
    } catch (error: any) {
      const body = error.response?.data || {};
      setFieldErrors(body.fields || {});
      if (error.response?.status === 410) { setStatus('closed'); return; }
      if (/capacity|full/i.test(String(body.message || ''))) {
        setPageErrorKind('capacity');
        setPageError('This session or participant category has reached capacity. Please select another available session or ask the check-in desk for assistance.');
      } else setPageError('We could not submit your walk-in check-in. Please review your details or ask the event check-in desk for assistance.');
    }
  };

  const fullNameRegistration = methods.register('full_name', { required: 'Full name is required.' });

  if (status === 'loading') return <PublicStatusCard title="Loading Walk-In Form" description="Please wait while we load the available sessions." tone="neutral" statusLabel="Loading" />;
  if (status === 'closed') return <PublicStatusCard title="Walk-In Check-In is Closed" description="Walk-in registration is not currently available for this event. Please contact the event organizers for assistance." tone="warning" statusLabel="Closed" />;
  if (status === 'error') return <PublicStatusCard title="Walk-In Form Unavailable" description={pageError || 'We could not load this form. Please verify the link or contact the event organizers.'} tone="error" statusLabel="Unavailable" actionLabel="Try Again" onAction={() => window.location.reload()} />;
  if (receipt && receipt.sessionId === selectedSessionId) return <PublicStatusCard title={receipt.created ? 'Check-in Confirmed' : 'Already Checked In'} description={receipt.created ? 'Your attendance has been recorded for this session.' : 'Your original attendance record is saved for this session.'} tone="success" statusLabel="Attendance Recorded" actionLabel="Check In Another Participant" onAction={() => { clearCheckInReceipt(receipt.sessionId); setReceipt(null); methods.reset({ session_id: selectedSessionId, metadata: {} }); }}>
    <p>{receipt.title || 'Selected session'}</p>{receipt.name && <p>{receipt.name}</p>}{receipt.studentNumber && <p className="mt-1 text-sm text-app-text-secondary">Student No.: {receipt.studentNumber}</p>}<p className="mt-2 text-xs text-app-text-muted">Checked in {new Date(receipt.time).toLocaleString()}</p><p className="mt-4 border-t border-white/10 pt-4 text-sm text-app-text-secondary">{receipt.studentNumber ? 'Please take a screenshot of this confirmation page and keep your student number handy for your records.' : 'Please take a screenshot of this confirmation page for your records.'}</p>
  </PublicStatusCard>;

  return <main className="glass-card mx-auto max-w-3xl p-5 md:p-8">
    <h1 className="text-xl font-bold text-white">{config?.event?.name || 'Walk-in check-in'}</h1>
    <p className="mt-2 text-sm text-app-text-secondary">Select an open session and enter your participant details.</p>
    {requestedSessionNotice && <PublicStatusCard className="mt-4" title="Requested Session Unavailable" description="The session in this link is currently closed or full. Choose another available session or contact the event check-in desk." tone="warning" statusLabel="Session Notice" />}
    {pageError && <PublicStatusCard className="mt-4" title={pageErrorKind === 'capacity' ? 'Capacity Reached' : 'Unable to Complete Check-In'} description={pageError} tone={pageErrorKind === 'capacity' ? 'warning' : 'error'} statusLabel={pageErrorKind === 'capacity' ? 'Capacity' : 'Submission'} />}
    {!config?.sessions?.length ? <PublicStatusCard className="mt-5" title="No Sessions Available" description="There are no sessions currently accepting walk-in check-ins. Please check with the event organizers." tone="info" statusLabel="Information" /> : <FormProvider {...methods}><form className="mt-5 space-y-5" onSubmit={handleSubmit(submit)} noValidate>
      <label className="block space-y-1 text-sm text-white">Session *<select className="w-full glass-input px-3 py-2" {...register('session_id', { required: true })}><option value="">Select an open session</option>{config.sessions.map((item: AnyRecord) => <option key={item.id} value={item.id} disabled={item.full}>{item.title}{item.venue ? ` · ${item.venue}` : ''}{item.full ? ' · Full' : item.remainingSeats !== null && item.remainingSeats !== undefined ? ` · ${item.remainingSeats} seats remaining` : ''}</option>)}</select>{fieldErrors.session_id && <span role="alert" className="text-xs text-app-danger">{fieldErrors.session_id}</span>}</label>
      {session?.full && <PublicStatusCard className="my-3" title="Session Capacity Reached" description="This session is full. Select another available session or ask the event check-in desk for assistance." tone="warning" statusLabel="Full" />}
      <label className="block space-y-1 text-sm text-white">Full name *<input className="w-full glass-input px-3 py-2" {...fullNameRegistration} onChange={event => { event.currentTarget.value = event.currentTarget.value.toUpperCase(); void fullNameRegistration.onChange(event); }} onBlur={event => { void fullNameRegistration.onBlur(event); const normalized = normalizeParticipantName(event.currentTarget.value); event.currentTarget.value = normalized; methods.setValue('full_name', normalized, { shouldDirty: true, shouldValidate: true }); }} /></label>
      <label className="block space-y-1 text-sm text-white">Email *<input type="email" className="w-full glass-input px-3 py-2" {...register('email', { required: 'Email is required.', pattern: { value: /^[^\s@]+@[^\s@]+\.[^\s@]+$/, message: 'Enter a valid email address.' } })} /></label>
      {summit ? <>
        <label className="block space-y-1 text-sm text-white">Participant category *<select className="w-full glass-input px-3 py-2" {...register('category', { required: true, onChange: () => methods.setValue('metadata', {}) })}><option value="">Select a category</option>{SUMMIT_CATEGORIES.map(item => <option key={item.label} value={item.label} disabled={!item.student && !(config?.roles || []).some((role: AnyRecord) => String(role.name).toLowerCase() === String(item.role).toLowerCase())}>{item.label}</option>)}</select></label>
        {category?.label === 'Other' && <label className="block space-y-1 text-sm text-white">Please specify *<input className="w-full glass-input px-3 py-2" {...register('metadata.participant_category_other', { required: true })} /></label>}
      </> : <label className="block space-y-1 text-sm text-white">Participant category *<select className="w-full glass-input px-3 py-2" {...register('role_id', { required: true, onChange: () => methods.setValue('metadata', {}) })}><option value="">Select a category</option>{config.roles.map((role: AnyRecord) => <option key={role.id} value={role.id}>{role.name}</option>)}</select></label>}
      {category?.student && !config?.roles?.some((role: AnyRecord) => role.name === 'Student') && <PublicStatusCard className="my-3" title="Student Registration Unavailable" description="The student participant category is not available for this event. Please ask the check-in desk for assistance." tone="warning" statusLabel="Unavailable" />}
      {selectedRole && metadataFields.map(field => { const required = field.required || Boolean(summit && category?.student && field.id === 'student_number'); const nameField = isParticipantNameField(field.id); const fieldRegistration = register(`metadata.${field.id}`, { required }); return <label key={field.id} className="block space-y-1 text-sm text-white">{field.id.replace(/_/g, ' ')}{required && ' *'}{field.options.length ? <select className="w-full glass-input px-3 py-2" {...fieldRegistration}><option value="">Select an option</option>{field.options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select> : <input className="w-full glass-input px-3 py-2" {...fieldRegistration} onChange={event => { if (nameField) event.currentTarget.value = event.currentTarget.value.toUpperCase(); void fieldRegistration.onChange(event); }} onBlur={event => { void fieldRegistration.onBlur(event); if (nameField) { const normalized = normalizeParticipantName(event.currentTarget.value); event.currentTarget.value = normalized; methods.setValue(`metadata.${field.id}`, normalized, { shouldDirty: true, shouldValidate: true }); } }} />}{fieldErrors[field.id] && <span role="alert" className="text-xs text-app-danger">{fieldErrors[field.id]}</span>}</label>; })}
      {category?.student && !metadataFields.some(field => field.id === 'student_number') && <label className="block space-y-1 text-sm text-white">Student number *<input className="w-full glass-input px-3 py-2" {...register('metadata.student_number', { required: true })} /></label>}
      {(sessionForm?.pages || []).map((page: AnyRecord) => <section key={page.id || page.title} className="space-y-4 border-t border-white/10 pt-4">{page.title && <h2 className="text-base font-semibold text-white">{page.title}</h2>}{page.description && <p className="text-sm text-app-text-secondary">{page.description}</p>}{(page.questions || []).map((question: AnyRecord) => <div key={question.id}><DynamicQuestionRenderer question={question as any} />{fieldErrors[question.id] && <p role="alert" className="mt-1 text-xs text-app-danger">{fieldErrors[question.id]}</p>}</div>)}</section>)}
      <LoadingButton type="submit" isLoading={isSubmitting} loadingText="Submitting…">CHECK IN</LoadingButton>
    </form></FormProvider>}
  </main>;
};

export default PublicWalkInPage;

