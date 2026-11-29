import React, { useEffect, useRef, useState } from 'react';
import { FormProvider, useForm } from 'react-hook-form';
import { useParams, useSearchParams } from 'react-router-dom';
import DynamicQuestionRenderer from '../components/forms/DynamicQuestionRenderer';
import LoadingButton from '../components/ui/LoadingButton';
import { fetchAttendanceForm, submitAttendanceCheckIn } from '../services/eventWorkspaceService';
import { AttendanceFormResponse, AttendanceQuestion } from '../types/eventWorkspace';

type Values = Record<string, unknown>;
type LoadStatus = 'loading' | 'ready' | 'closed' | 'unavailable';

const isEmpty = (value: unknown) => value === undefined || value === null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && !value.length);
const normalizedAttendanceHeading = (value: unknown) => String(value ?? '').trim().toLowerCase()
  .replace(/[–—-]/g, ' ').replace(/\s+attendance$/, '').replace(/\s+/g, ' ');

const canonicalAttendanceHeading = (value: unknown) => normalizedAttendanceHeading(value).toLowerCase()
  .replace(/[^a-z0-9\s]/g, ' ').replace(/\s+attendance$/, '').replace(/\s+/g, ' ').trim();
const isGenericAttendanceHeading = (value: unknown) => ['check in', 'session check in', 'attendance', 'attendance form', 'session attendance'].includes(canonicalAttendanceHeading(value));
const showAttendanceHeading = (value: unknown, ...otherHeadings: unknown[]) => {
  const key = canonicalAttendanceHeading(value);
  return Boolean(key) && !isGenericAttendanceHeading(value) && !otherHeadings.some(other => key === canonicalAttendanceHeading(other));
};
const hasVenueInstructions = (value: unknown) => /venue\s*:/i.test(String(value || ''));
const duplicatesInstructionText = (value: unknown, alreadyShown: unknown) => {
  const current = String(value || '').trim().toLowerCase();
  const prior = String(alreadyShown || '').trim().toLowerCase();
  return Boolean(current && prior) && (current.replace(/\s+/g, ' ') === prior.replace(/\s+/g, ' ') || (hasVenueInstructions(current) && hasVenueInstructions(prior)));
};
const duplicatesPageInstructions = (question: AttendanceQuestion, page: { description?: string }, formDescription?: string, sessionTitle?: string, templateTitle?: string) => {
  const type = String(question.type || (question as any).question_type || '').toLowerCase();
  const content = `${question.label || ''} ${(question as any).description || ''}`;
  const isHeader = type === 'header' || /check.?in.?instructions/i.test(question.id);
  if ((hasVenueInstructions(page.description) || hasVenueInstructions(formDescription)) && hasVenueInstructions(content)) return true;
  if (!isHeader) return false;
  return Boolean(String(question.label || '').trim()) && !showAttendanceHeading(question.label, sessionTitle, templateTitle);
};

type CheckInReceipt = { sessionId: string; id: string; time: string; created: boolean; restored: boolean; participantName?: string; sessionTitle?: string };

const checkInReceiptKey = (sessionId: string) => `zaproll_checkin_${sessionId}`;
const readCheckInReceipt = (sessionId: string): CheckInReceipt | null => {
  if (!sessionId || typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(checkInReceiptKey(sessionId));
    if (!raw) return null;
    const stored = JSON.parse(raw);
    const id = String(stored?.checkin_id || '');
    const time = String(stored?.checked_in_at || '');
    if (!id || !Number.isFinite(Date.parse(time))) {
      window.localStorage.removeItem(checkInReceiptKey(sessionId));
      return null;
    }
    return { sessionId, id, time, created: false, restored: true, participantName: String(stored?.participant_name || '') || undefined, sessionTitle: String(stored?.session_title || '') || undefined };
  } catch {
    return null;
  }
};

const PublicAttendancePage: React.FC = () => {
  const { eventId: routeId = '', checkinMode, sessionId: routeSessionId = '' } = useParams<{ eventId: string; checkinMode?: string; sessionId?: string }>();
  const [searchParams] = useSearchParams();
  const formType = searchParams.get('type');
  const querySessionId = searchParams.get('sessionId') || '';
  const queryEventId = searchParams.get('eventId') || '';
  const sessionId = routeSessionId || (formType === 'attendance' ? routeId : querySessionId);
  const eventScoped = Boolean(checkinMode || formType === 'student-checkin' || routeSessionId);
  const [status, setStatus] = useState<LoadStatus>('loading');
  const [form, setForm] = useState<AttendanceFormResponse['data'] | null>(null);
  const [pageError, setPageError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const submissionLock = useRef(false);
  const [receipt, setReceipt] = useState<CheckInReceipt | null>(() => readCheckInReceipt(sessionId));
  const methods = useForm<Values>({ mode: 'onSubmit', shouldUnregister: true });
  const { handleSubmit, reset, formState: { isSubmitting } } = methods;
  const studentNumberField = String((form?.identity as any)?.studentNumberField || (form?.identity as any)?.student_number_field || 'student_number');
  const emailField = String((form?.identity as any)?.emailField || (form?.identity as any)?.email_field || 'email');

  useEffect(() => {
    let active = true;
    const load = async () => {
      setStatus('loading'); setForm(null); setPageError(''); setFieldErrors({}); setReceipt(sessionId ? readCheckInReceipt(sessionId) : null); reset({});
      try {
        if (checkinMode && !['attendance', 'student-checkin'].includes(checkinMode)) throw Object.assign(new Error(`Unsupported check-in mode: ${checkinMode}`), { status: 404 });
        if (!sessionId) throw Object.assign(new Error('This attendance link is missing its session ID.'), { status: 404 });
        const response = await fetchAttendanceForm(sessionId);
        if (!active) return;
        const data = response?.data;
        if (!data?.eventId || data.sessionId !== sessionId || (eventScoped && data.eventId !== routeId) || (queryEventId && data.eventId !== queryEventId)) throw Object.assign(new Error('The attendance form does not match this event and session URL.'), { status: 400 });
        setForm(data); setStatus('ready');
      } catch (error: any) {
        if (!active) return;
        const code = error.response?.status || error.status;
        if (code === 410) setStatus('closed');
        else { setPageError(error.response?.data?.message || error.message || 'Unable to load the attendance form.'); setStatus('unavailable'); }
      }
    };
    void load();
    return () => { active = false; };
  }, [routeId, eventScoped, checkinMode, formType, sessionId, queryEventId, reset]);

  const submit = async (rawValues: Values) => {
    if (!form) return;
    if (submissionLock.current) return;
    submissionLock.current = true;
    setPageError(''); setFieldErrors({});
    const configuredQuestions = (form.pages || []).flatMap(page => page.questions || []);
    const visibleIds = new Set(configuredQuestions.filter(question => {
      const condition = (question as any).showIf ?? (question as any).show_if;
      return !condition || rawValues[String(condition.questionId ?? condition.question_id ?? '')] === (condition.equals ?? condition.value);
    }).flatMap(question => question.hasOther ? [question.id, `${question.id}_other`] : [question.id]));
    const answers = Object.fromEntries(Object.entries(rawValues).filter(([key, value]) => visibleIds.has(key) && !isEmpty(value)));
    const email = String(rawValues[emailField] || answers[emailField] || rawValues.email || answers.email || '').trim();
    const studentNumber = String(rawValues[studentNumberField] || answers[studentNumberField] || '').trim();
    delete answers[emailField];
    delete answers[studentNumberField];
    try {
      const result = await submitAttendanceCheckIn(form.eventId, {
        session_id: form.sessionId,
        ...(eventScoped ? { checkin_mode: 'student-checkin' as const } : {}),
        ...(studentNumber ? { student_number: studentNumber } : {}),
        ...(!studentNumber && email ? { email } : {}),
        answers,
      });
      const data = result.body?.data;
      const savedReceipt: CheckInReceipt = { sessionId: form.sessionId, id: String(data?.checkin_id || ''), time: String(data?.checked_in_at || ''), created: data?.created === true, restored: false, participantName: data?.participant?.full_name, sessionTitle: data?.session?.title || form.sessionTitle || form.title };
      if (!savedReceipt.id || !Number.isFinite(Date.parse(savedReceipt.time))) throw new Error('The check-in response did not include a valid receipt.');
      try { window.localStorage.setItem(checkInReceiptKey(form.sessionId), JSON.stringify({ checkin_id: savedReceipt.id, checked_in_at: savedReceipt.time, participant_name: savedReceipt.participantName, session_title: savedReceipt.sessionTitle })); } catch { /* The in-memory receipt remains available. */ }
      setReceipt(savedReceipt);
    } catch (error: any) {
      const statusCode = error.response?.status;
      const body = error.response?.data || {};
      if (statusCode === 410) setStatus('closed');
      else if (statusCode === 400) { setFieldErrors(body.fields || body.errors || {}); setPageError(body.message || 'Review the highlighted answers and try again.'); }
      else if (statusCode === 404) setPageError(body.message || 'The registration or attendance session could not be found.');
      else if (statusCode === 409) {
        const duplicate = body.data;
        const originalTime = String(duplicate?.checked_in_at || '');
        if (duplicate?.created === false && duplicate?.checkin_id && Number.isFinite(Date.parse(originalTime))) {
          const savedReceipt: CheckInReceipt = { sessionId: form.sessionId, id: String(duplicate.checkin_id), time: originalTime, created: false, restored: false, participantName: duplicate.participant?.full_name, sessionTitle: duplicate.session?.title || form.sessionTitle || form.title };
          try { window.localStorage.setItem(checkInReceiptKey(form.sessionId), JSON.stringify({ checkin_id: savedReceipt.id, checked_in_at: savedReceipt.time, participant_name: savedReceipt.participantName, session_title: savedReceipt.sessionTitle })); } catch { /* Keep the in-memory receipt visible. */ }
          setReceipt(savedReceipt);
        } else setPageError(body.message || body.reason || 'Check-in is not available for this session.');
      }
      else if (statusCode === 401 || statusCode === 503) setPageError(body.message || 'The attendance service is temporarily unavailable.');
      else setPageError(body.message || 'Unable to submit check-in. Please try again.');
    } finally {
      submissionLock.current = false;
    }
  };

  if (receipt?.sessionId === sessionId) return <div className="glass-card mx-auto max-w-3xl p-6" role="status"><h1 className="text-xl font-bold text-white">{receipt.created ? 'Check-in confirmed!' : 'You are already checked in for this session'}</h1>{receipt.sessionTitle && <p className="mt-2 text-app-text-secondary">{receipt.sessionTitle}</p>}{receipt.participantName && <p className="mt-1 text-app-text-secondary">{receipt.participantName}</p>}<p className="mt-2 text-sm text-app-text-muted">Check-in ID: {receipt.id}</p><p className="mt-1 text-sm text-app-text-muted">Checked in: {new Date(receipt.time).toLocaleString()}</p><button type="button" onClick={() => { window.localStorage.removeItem(checkInReceiptKey(sessionId)); setReceipt(null); setPageError(''); }} className="mt-5 rounded-lg border border-white/15 px-4 py-2 text-sm text-white">Clear receipt and check in another participant</button></div>;
  if (status === 'loading') return <div className="glass-card mx-auto max-w-3xl p-6">Loading attendance form…</div>;
  if (status === 'closed') return <div className="glass-card mx-auto max-w-3xl p-6" role="status"><h1 className="text-xl font-bold text-white">Check-in is closed.</h1><button onClick={() => window.location.reload()} className="mt-4 rounded-lg border border-white/15 px-4 py-2 text-sm text-white">Refresh form</button></div>;
  if (status === 'unavailable') return <div className="glass-card mx-auto max-w-3xl p-6" role="alert">{pageError || 'Attendance form is unavailable.'}<button onClick={() => window.location.reload()} className="ml-3 underline">Retry</button></div>;

  return <main className="glass-card mx-auto max-w-3xl p-5 md:p-8">
    {form?.sessionTitle && <h1 className="mt-4 text-xl font-semibold text-white">{form.sessionTitle}</h1>}
    {showAttendanceHeading(form?.title, form?.sessionTitle) && <h2 className="mt-2 text-lg font-semibold text-white">{form?.title}</h2>}
    {form?.description && <p className="mt-2 whitespace-pre-wrap text-sm text-app-text-secondary">{form.description}</p>}
    {pageError && <div role="alert" className="mt-5 rounded-lg border border-app-danger/30 bg-app-danger/10 p-3 text-sm text-app-danger">{pageError}</div>}
    <FormProvider {...methods}>
      <form onSubmit={handleSubmit(submit)} className="mt-6 space-y-6" noValidate>
        {(form?.pages || []).map((page, index) => <section key={page.id || `${page.title || 'page'}-${index}`} className="space-y-5">
          {showAttendanceHeading(page.title, form?.sessionTitle, form?.title) && <h2 className="text-xl font-semibold text-white">{page.title}</h2>}
          {page.description && !duplicatesInstructionText(page.description, form?.description) && <p className="whitespace-pre-wrap text-sm text-app-text-secondary">{page.description}</p>}
          {(page.questions || []).filter(question => !duplicatesPageInstructions(question, page, form?.description, form?.sessionTitle, form?.title)).map((question: AttendanceQuestion, questionIndex: number) => <div key={question.id || questionIndex}><DynamicQuestionRenderer question={question} />{fieldErrors[question.id] && <p role="alert" className="mt-1 text-xs text-app-danger">{fieldErrors[question.id]}</p>}{fieldErrors[`${question.id}_other`] && <p role="alert" className="mt-1 text-xs text-app-danger">{fieldErrors[`${question.id}_other`]}</p>}</div>)}
        </section>)}
        <LoadingButton type="submit" isLoading={isSubmitting} loadingText="Submitting…">CHECK IN</LoadingButton>
      </form>
    </FormProvider>
  </main>;
};

export default PublicAttendancePage;
