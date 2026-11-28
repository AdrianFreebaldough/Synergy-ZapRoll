import React, { useEffect, useState } from 'react';
import { FormProvider, useForm } from 'react-hook-form';
import { useParams, useSearchParams } from 'react-router-dom';
import AttendanceQuestionRenderer from '../components/attendance/AttendanceQuestionRenderer';
import LoadingButton from '../components/ui/LoadingButton';
import { fetchAttendanceForm, submitAttendanceCheckIn } from '../services/eventWorkspaceService';
import { AttendanceFormResponse, AttendanceQuestion } from '../types/eventWorkspace';

type Values = Record<string, unknown>;
type LoadStatus = 'loading' | 'ready' | 'closed' | 'unavailable';

const isEmpty = (value: unknown) => value === undefined || value === null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && !value.length);

const PublicAttendancePage: React.FC = () => {
  const { eventId: routeId = '', checkinMode, sessionId: routeSessionId = '' } = useParams<{ eventId: string; checkinMode?: string; sessionId?: string }>();
  const [searchParams] = useSearchParams();
  const formType = searchParams.get('type');
  const querySessionId = searchParams.get('sessionId') || '';
  const sessionId = routeSessionId || querySessionId || (formType === 'attendance' ? routeId : '');
  const eventScoped = Boolean(checkinMode || formType === 'student-checkin' || (formType === 'attendance' && querySessionId));
  const [status, setStatus] = useState<LoadStatus>('loading');
  const [form, setForm] = useState<AttendanceFormResponse['data'] | null>(null);
  const [pageError, setPageError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [receipt, setReceipt] = useState<{ id?: string; time?: string; existing: boolean } | null>(null);
  const methods = useForm<Values>({ mode: 'onSubmit', shouldUnregister: true });
  const { handleSubmit, reset, formState: { isSubmitting } } = methods;

  useEffect(() => {
    let active = true;
    const load = async () => {
      setStatus('loading'); setForm(null); setPageError(''); setFieldErrors({}); reset({});
      try {
        if (checkinMode && !['attendance', 'student-checkin'].includes(checkinMode)) throw Object.assign(new Error(`Unsupported check-in mode: ${checkinMode}`), { status: 404 });
        if (!sessionId) throw Object.assign(new Error('This attendance link is missing its session ID.'), { status: 404 });
        const response = await fetchAttendanceForm(sessionId);
        if (!active) return;
        const data = response?.data;
        if (!data?.eventId || data.sessionId !== sessionId || (eventScoped && data.eventId !== routeId)) throw Object.assign(new Error('The attendance form does not match this event and session URL.'), { status: 400 });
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
  }, [routeId, eventScoped, checkinMode, formType, sessionId, reset]);

  const submit = async (rawValues: Values) => {
    if (!form) return;
    setPageError(''); setFieldErrors({});
    const configuredQuestions = (form.pages || []).flatMap(page => page.questions || []);
    const visibleIds = new Set(configuredQuestions.filter(question => {
      const condition = (question as any).showIf ?? (question as any).show_if;
      return !condition || rawValues[String(condition.questionId ?? condition.question_id ?? '')] === (condition.equals ?? condition.value);
    }).flatMap(question => question.hasOther ? [question.id, `${question.id}_other`] : [question.id]));
    const answers = Object.fromEntries(Object.entries(rawValues).filter(([key, value]) => visibleIds.has(key) && !isEmpty(value)));
    try {
      const result = await submitAttendanceCheckIn(form.eventId, {
        session_id: form.sessionId,
        ...(eventScoped ? { checkin_mode: 'student-checkin' as const } : {}),
        answers,
      });
      setReceipt({ id: result.body?.data?.checkin_id, time: result.body?.data?.checked_in_at, existing: result.status === 200 });
    } catch (error: any) {
      const statusCode = error.response?.status;
      const body = error.response?.data || {};
      if (statusCode === 410) setStatus('closed');
      else if (statusCode === 400) { setFieldErrors(body.fields || body.errors || {}); setPageError(body.message || 'Review the highlighted answers and try again.'); }
      else if (statusCode === 404) setPageError(body.message || 'The registration or attendance session could not be found.');
      else if (statusCode === 409) setPageError(body.message || body.reason || 'Check-in is not available for this session.');
      else if (statusCode === 401 || statusCode === 503) setPageError(body.message || 'The attendance service is temporarily unavailable.');
      else setPageError(body.message || 'Unable to submit check-in. Please try again.');
    }
  };

  if (status === 'loading') return <div className="glass-card mx-auto max-w-3xl p-6">Loading attendance form…</div>;
  if (status === 'closed') return <div className="glass-card mx-auto max-w-3xl p-6" role="status"><h1 className="text-xl font-bold text-white">Check-in is closed.</h1><button onClick={() => window.location.reload()} className="mt-4 rounded-lg border border-white/15 px-4 py-2 text-sm text-white">Refresh form</button></div>;
  if (status === 'unavailable') return <div className="glass-card mx-auto max-w-3xl p-6" role="alert">{pageError || 'Attendance form is unavailable.'}<button onClick={() => window.location.reload()} className="ml-3 underline">Retry</button></div>;
  if (receipt) return <div className="glass-card mx-auto max-w-3xl p-6" role="status"><h1 className="text-xl font-bold text-white">{receipt.existing ? 'Check-in already confirmed' : 'Check-in confirmed'}</h1><p className="mt-2 text-app-text-secondary">{receipt.existing ? 'Your existing check-in is confirmed.' : 'Your attendance has been recorded.'}</p>{receipt.id && <p className="mt-2 text-sm text-app-text-muted">Check-in ID: {receipt.id}</p>}{receipt.time && <p className="mt-1 text-sm text-app-text-muted">Checked in: {receipt.time}</p>}</div>;

  return <main className="glass-card mx-auto max-w-3xl p-5 md:p-8">
    {form?.title && <h2 className="mt-4 text-lg font-semibold text-white">{form.title}</h2>}
    {form?.description && <p className="mt-2 whitespace-pre-wrap text-sm text-app-text-secondary">{form.description}</p>}
    {pageError && <div role="alert" className="mt-5 rounded-lg border border-app-danger/30 bg-app-danger/10 p-3 text-sm text-app-danger">{pageError}</div>}
    <FormProvider {...methods}>
      <form onSubmit={handleSubmit(submit)} className="mt-6 space-y-6" noValidate>
        {(form?.pages || []).map((page, index) => <section key={page.id || `${page.title || 'page'}-${index}`} className="space-y-5">
          {page.title && page.title !== form?.title && <h2 className="text-xl font-semibold text-white">{page.title}</h2>}
          {page.description && <p className="whitespace-pre-wrap text-sm text-app-text-secondary">{page.description}</p>}
          {(page.questions || []).map((question: AttendanceQuestion, questionIndex: number) => <div key={question.id || questionIndex}><AttendanceQuestionRenderer question={question} />{fieldErrors[question.id] && <p role="alert" className="mt-1 text-xs text-app-danger">{fieldErrors[question.id]}</p>}{fieldErrors[`${question.id}_other`] && <p role="alert" className="mt-1 text-xs text-app-danger">{fieldErrors[`${question.id}_other`]}</p>}</div>)}
        </section>)}
        <LoadingButton type="submit" isLoading={isSubmitting} loadingText="Submitting…">CHECK IN</LoadingButton>
      </form>
    </FormProvider>
  </main>;
};

export default PublicAttendancePage;
