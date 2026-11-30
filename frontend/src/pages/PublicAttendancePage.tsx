import React, { useEffect, useRef, useState } from 'react';
import { FormProvider, useForm } from 'react-hook-form';
import { useParams, useSearchParams } from 'react-router-dom';
import DynamicQuestionRenderer from '../components/forms/DynamicQuestionRenderer';
import PublicStatusCard from '../components/ui/PublicStatusCard';
import LoadingButton from '../components/ui/LoadingButton';
import { fetchAttendanceForm, submitAttendanceCheckIn } from '../services/eventWorkspaceService';
import { AttendanceFormResponse, AttendanceQuestion } from '../types/eventWorkspace';
import { clearCheckInReceipt, readCheckInReceipt, storeCheckInReceipt } from '../utils/checkInReceiptStorage';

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

type CheckInReceipt = { sessionId: string; id: string; time: string; created: boolean; restored: boolean; participantName?: string; sessionTitle?: string; studentNumber?: string };

const loadReceipt = (sessionId: string): CheckInReceipt | null => {
  if (!sessionId || typeof window === 'undefined') return null;
  try {
    const stored = readCheckInReceipt(sessionId);
    if (!stored) return null;
    const id = String(stored?.checkin_id || '');
    const time = String(stored?.checked_in_at || '');
    if (!id || !Number.isFinite(Date.parse(time))) {
      clearCheckInReceipt(sessionId);
      return null;
    }
    return { sessionId, id, time, created: false, restored: true, participantName: String(stored?.participant_name || '') || undefined, sessionTitle: String(stored?.session_title || '') || undefined, studentNumber: String(stored?.student_number || '') || undefined };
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
  const [pageErrorKind, setPageErrorKind] = useState<'error' | 'capacity' | 'link'>('error');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const submissionLock = useRef(false);
  const [receipt, setReceipt] = useState<CheckInReceipt | null>(() => loadReceipt(sessionId));
  const methods = useForm<Values>({ mode: 'onSubmit', shouldUnregister: true });
  const { handleSubmit, reset, formState: { isSubmitting } } = methods;
  const studentNumberField = String((form?.identity as any)?.studentNumberField || (form?.identity as any)?.student_number_field || 'student_number');
  const emailField = String((form?.identity as any)?.emailField || (form?.identity as any)?.email_field || 'email');

  useEffect(() => {
    let active = true;
    const load = async () => {
      setStatus('loading'); setForm(null); setPageError(''); setPageErrorKind('error'); setFieldErrors({}); setReceipt(sessionId ? loadReceipt(sessionId) : null); reset({});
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
        else { setPageErrorKind('link'); setPageError('We could not load a valid attendance form for this link. Verify the session link or contact the event organizers.'); setStatus('unavailable'); }
      }
    };
    void load();
    return () => { active = false; };
  }, [routeId, eventScoped, checkinMode, formType, sessionId, queryEventId, reset]);

  const submit = async (rawValues: Values) => {
    if (!form) return;
    if (submissionLock.current) return;
    submissionLock.current = true;
    setPageError(''); setPageErrorKind('error'); setFieldErrors({});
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
      const savedReceipt: CheckInReceipt = { sessionId: form.sessionId, id: String(data?.checkin_id || ''), time: String(data?.checked_in_at || ''), created: data?.created === true, restored: false, participantName: data?.participant?.full_name, sessionTitle: data?.session?.title || form.sessionTitle || form.title, studentNumber: studentNumber || undefined };
      if (!savedReceipt.id || !Number.isFinite(Date.parse(savedReceipt.time))) throw new Error('The check-in response did not include a valid receipt.');
      try { storeCheckInReceipt(form.sessionId, { checkin_id: savedReceipt.id, checked_in_at: savedReceipt.time, participant_name: savedReceipt.participantName, session_title: savedReceipt.sessionTitle, student_number: savedReceipt.studentNumber }); } catch { /* The in-memory receipt remains available. */ }
      setReceipt(savedReceipt);
    } catch (error: any) {
      const statusCode = error.response?.status;
      const body = error.response?.data || {};
      if (statusCode === 410) setStatus('closed');
      else if (statusCode === 400) { setFieldErrors(body.fields || body.errors || {}); setPageError('Review the highlighted answers and try again.'); }
      else if (statusCode === 404) {
        const message = String(body.message || '');
        if (/link|form|session is unavailable/i.test(message)) { setPageErrorKind('link'); setPageError(message || 'This attendance link or session is unavailable. Check that you opened the correct link or contact the event organizers.'); }
        else setPageError(message || 'No registration with this student number was found for this event or session. Check the number or ask the check-in desk to verify your registration.');
      }
      else if (statusCode === 409) {
        const duplicate = body.data;
        const originalTime = String(duplicate?.checked_in_at || '');
        if (duplicate?.created === false && duplicate?.checkin_id && Number.isFinite(Date.parse(originalTime))) {
          const savedReceipt: CheckInReceipt = { sessionId: form.sessionId, id: String(duplicate.checkin_id), time: originalTime, created: false, restored: false, participantName: duplicate.participant?.full_name, sessionTitle: duplicate.session?.title || form.sessionTitle || form.title, studentNumber: studentNumber || undefined };
          try { storeCheckInReceipt(form.sessionId, { checkin_id: savedReceipt.id, checked_in_at: savedReceipt.time, participant_name: savedReceipt.participantName, session_title: savedReceipt.sessionTitle, student_number: savedReceipt.studentNumber }); } catch { /* Keep the in-memory receipt visible. */ }
          setReceipt(savedReceipt);
        } else if (/full|capacity/i.test(String(body.message || body.reason || ''))) { setPageErrorKind('capacity'); setPageError('This session has reached its check-in capacity. Please ask the event check-in desk for assistance.'); }
        else setPageError(String(body.message || 'We could not confirm this check-in. Please review your details or ask the event check-in desk for assistance.'));
      }
      else if (statusCode === 429) setPageError(String(body.message || 'Too many attempts. Please wait a few minutes before trying again.'));
      else if (statusCode === 401 || statusCode === 503) setPageError(String(body.message || 'The attendance service is temporarily unavailable. Please try again shortly or ask the check-in desk for assistance.'));
      else setPageError('We could not submit your check-in. Please try again or ask the check-in desk for assistance.');
    } finally {
      submissionLock.current = false;
    }
  };

  if (receipt?.sessionId === sessionId) return <PublicStatusCard title={receipt.created ? 'Check-in Confirmed' : 'Already Checked In'} description={receipt.created ? 'Your attendance has been recorded for this session.' : 'Your original attendance record is saved for this session.'} tone="success" statusLabel="Attendance Recorded" actionLabel="Check In Another Participant" onAction={() => { clearCheckInReceipt(sessionId); setReceipt(null); setPageError(''); }}>
    {receipt.sessionTitle && <p>{receipt.sessionTitle}</p>}{receipt.participantName && <p>{receipt.participantName}</p>}{receipt.studentNumber && <p className="mt-1 text-sm text-app-text-secondary">Student No.: {receipt.studentNumber}</p>}<p className="mt-2 text-xs text-app-text-muted">Checked in {new Date(receipt.time).toLocaleString()}</p><p className="mt-4 border-t border-white/10 pt-4 text-sm text-app-text-secondary">{receipt.studentNumber ? 'Please take a screenshot of this confirmation page and keep your student number handy for your records.' : 'Please take a screenshot of this confirmation page for your records.'}</p>
  </PublicStatusCard>;
  if (status === 'loading') return <PublicStatusCard title="Loading Attendance Form" description="Please wait while we load the current session details." tone="neutral" statusLabel="Loading" />;
  if (status === 'closed') return <PublicStatusCard title="Session Check-In is Closed" description="Check-in is not currently available for this session. Please contact the event check-in desk for assistance." tone="warning" statusLabel="Closed" actionLabel="Refresh Status" onAction={() => window.location.reload()} />;
  if (status === 'unavailable') return <PublicStatusCard title="Session Unavailable" description="We could not load a valid attendance form for this link. Verify the session link or contact the event organizers." tone="error" statusLabel="Unavailable" actionLabel="Try Again" onAction={() => window.location.reload()} />;

  return <main className="glass-card mx-auto max-w-3xl p-5 md:p-8">
    {form?.sessionTitle && <h1 className="mt-4 text-xl font-semibold text-white">{form.sessionTitle}</h1>}
    {showAttendanceHeading(form?.title, form?.sessionTitle) && <h2 className="mt-2 text-lg font-semibold text-white">{form?.title}</h2>}
    {form?.description && <p className="mt-2 whitespace-pre-wrap text-sm text-app-text-secondary">{form.description}</p>}
    {pageError && <PublicStatusCard className="mt-5" tone={pageErrorKind === 'capacity' ? 'warning' : 'error'} statusLabel={pageErrorKind === 'capacity' ? 'Capacity' : pageErrorKind === 'link' ? 'Link Issue' : 'Submission'} title={pageErrorKind === 'capacity' ? 'Session Capacity Reached' : pageErrorKind === 'link' ? 'Attendance Link Unavailable' : 'Unable to Complete Check-In'} description={pageError} />}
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
