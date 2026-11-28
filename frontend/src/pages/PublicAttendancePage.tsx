import React, { useEffect, useMemo, useState } from 'react';
import { FormProvider, useForm } from 'react-hook-form';
import { useParams, useSearchParams } from 'react-router-dom';
import AttendanceQuestionRenderer from '../components/attendance/AttendanceQuestionRenderer';
import LoadingButton from '../components/ui/LoadingButton';
import {
  fetchAttendanceEventConfig,
  fetchAttendanceForm,
  requestAttendanceEmailCode,
  submitAttendanceCheckIn,
  verifyAttendanceEmailCode,
} from '../services/eventWorkspaceService';
import {
  AttendanceFormResponse,
  AttendanceQuestion,
  AttendanceSubmissionPayload,
  EventWorkspaceConfigResponse,
  EventWorkspaceRole,
} from '../types/eventWorkspace';

type Values = Record<string, any>;
type LoadStatus = 'loading' | 'ready' | 'closed' | 'unavailable' | 'session_selection';
type IdentityMode = 'student_number' | 'verified_email';

interface RoleField { id: string; label: string; type: string; required: boolean; options: string[] }

const isEmpty = (value: unknown) => value === undefined || value === null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && !value.length);

function roleFields(value: unknown): RoleField[] {
  const entries: Array<[string, any]> = Array.isArray(value)
    ? value.map((item: any, index) => [String(item?.id || item?.field || item?.key || item?.name || `field_${index + 1}`), item])
    : value && typeof value === 'object'
      ? Object.entries(value as Record<string, unknown>)
      : [];
  return entries.map(([rawId, raw]) => {
    const item = raw && typeof raw === 'object' ? raw as Record<string, any> : {};
    const id = rawId.replace(/^metadata\./, '');
    const options = Array.isArray(item.options) ? item.options.map((option: any) => typeof option === 'string' ? option : String(option?.label ?? option?.name ?? option?.value ?? '')).filter(Boolean) : [];
    return {
      id,
      label: String(item.label || item.title || id.replace(/_/g, ' ')),
      type: String(item.type || item.subtype || 'text').toLowerCase(),
      required: typeof raw === 'boolean' ? raw : item.required !== false,
      options,
    };
  }).filter(field => field.id && (Array.isArray(value) || typeof value !== 'object' || Boolean((value as Record<string, unknown>)[field.id])));
}

const PublicAttendancePage: React.FC = () => {
  const { eventId: routeId = '', checkinMode } = useParams<{ eventId: string; checkinMode?: string }>();
  const [searchParams] = useSearchParams();
  const querySessionId = searchParams.get('sessionId') || '';
  const eventScoped = Boolean(checkinMode);
  const [status, setStatus] = useState<LoadStatus>('loading');
  const [form, setForm] = useState<AttendanceFormResponse['data'] | null>(null);
  const [config, setConfig] = useState<EventWorkspaceConfigResponse['data'] | null>(null);
  const [availableSessions, setAvailableSessions] = useState<Array<Record<string, any>>>([]);
  const [selectedSessionId, setSelectedSessionId] = useState('');
  const [configError, setConfigError] = useState('');
  const [mode, setMode] = useState<IdentityMode>('student_number');
  const [walkIn, setWalkIn] = useState(false);
  const [email, setEmail] = useState('');
  const [verifiedEmail, setVerifiedEmail] = useState('');
  const [code, setCode] = useState('');
  const [codeSent, setCodeSent] = useState(false);
  const [otpMessage, setOtpMessage] = useState('');
  const [otpBusy, setOtpBusy] = useState(false);
  const [pageError, setPageError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [receipt, setReceipt] = useState<{ id?: string; time?: string; existing: boolean } | null>(null);
  const methods = useForm<Values>({ mode: 'onSubmit', shouldUnregister: true });
  const { register, handleSubmit, reset, watch, formState: { errors, isSubmitting } } = methods;
  const values = watch();

  useEffect(() => {
    let active = true;
    const load = async () => {
      setStatus('loading');
      setForm(null);
      setConfig(null);
      setAvailableSessions([]);
      setPageError('');
      setConfigError('');
      reset({});
      try {
        let sessionId = routeId;
        let context: EventWorkspaceConfigResponse['data'] | null = null;
        if (eventScoped) {
          if (checkinMode !== 'student-checkin') throw Object.assign(new Error(`Unsupported check-in mode: ${checkinMode}`), { status: 404 });
          const response = await fetchAttendanceEventConfig(routeId);
          context = response?.data;
          if (!context?.event?.id || context.event.id !== routeId) throw Object.assign(new Error('The event configuration does not match this URL.'), { status: 404 });
          const sessions = (Array.isArray(context.sessions) ? context.sessions : []).filter((session: any) => session?.id && session.attendance_url);
          if (!active) return;
          setConfig(context);
          setAvailableSessions(sessions);
          if (querySessionId) sessionId = querySessionId;
          else if (selectedSessionId && sessions.some((session: any) => String(session.id) === selectedSessionId)) sessionId = selectedSessionId;
          else if (sessions.length === 1) sessionId = String(sessions[0].id);
          else if (sessions.length > 1) {
            setStatus('session_selection');
            return;
          } else {
            throw Object.assign(new Error('No session with a configured attendance link was found for this event.'), { status: 404 });
          }
        }

        const response = await fetchAttendanceForm(sessionId);
        if (!active) return;
        const data = response?.data;
        if (!data?.eventId || data.sessionId !== sessionId || (eventScoped && data.eventId !== routeId)) {
          throw Object.assign(new Error('The attendance form does not match this event and session URL.'), { status: 400 });
        }
        setForm(data);
        setStatus('ready');
        if (!context) {
          try {
            const eventContext = await fetchAttendanceEventConfig(data.eventId);
            if (active) {
              if (eventContext.data?.event?.id && eventContext.data.event.id !== data.eventId) throw new Error('Event context does not match the attendance form.');
              setConfig(eventContext.data);
            }
          } catch (error: any) {
            if (active) setConfigError(error.response?.data?.message || error.message || 'Event roles could not be loaded. Walk-in check-in may be unavailable.');
          }
        }
      } catch (error: any) {
        if (!active) return;
        const code = error.response?.status || error.status;
        if (code === 410) setStatus('closed');
        else {
          setPageError(code === 404
            ? error.response?.data?.message || error.message || 'This attendance form or event session is unavailable.'
            : error.response?.data?.message || error.message || 'Unable to reach the attendance service. Please try again.');
          setStatus('unavailable');
        }
      }
    };
    void load();
    return () => { active = false; };
  }, [routeId, eventScoped, checkinMode, querySessionId, selectedSessionId, reset]);

  const roles = useMemo(() => (config?.roles || []) as EventWorkspaceRole[], [config]);
  const selectedRoleId = String(values.role_id || '');
  const selectedRole = roles.find(role => role.id === selectedRoleId);
  const identityLabels = (form?.identity || {}) as Record<string, string>;
  const fields = useMemo(() => roleFields(selectedRole?.required_fields), [selectedRole]);

  const switchMode = (next: IdentityMode) => {
    if (mode === next) return;
    reset({});
    setFieldErrors({});
    setPageError('');
    setWalkIn(false);
    setMode(next);
  };

  const changeEmail = (next: string) => {
    setEmail(next);
    if (next.trim().toLowerCase() !== verifiedEmail.toLowerCase()) {
      setVerifiedEmail('');
      setCode('');
      setCodeSent(false);
      setOtpMessage('');
    }
  };

  const sendCode = async () => {
    if (!form) return;
    setOtpBusy(true);
    setOtpMessage('');
    try {
      const result = await requestAttendanceEmailCode(form.eventId, form.sessionId, email.trim());
      setCodeSent(true);
      setOtpMessage(result.message || 'Verification code sent. Check your email.');
    } catch (error: any) {
      if (error.response?.status === 410) setStatus('closed');
      setOtpMessage(error.response?.data?.message || 'Unable to send a verification code.');
    } finally { setOtpBusy(false); }
  };

  const verifyCode = async () => {
    if (!form) return;
    setOtpBusy(true);
    setOtpMessage('');
    try {
      const result = await verifyAttendanceEmailCode(form.eventId, code.trim());
      setVerifiedEmail(result.email);
      setOtpMessage('Email verified.');
    } catch (error: any) {
      setOtpMessage(error.response?.data?.message || 'Unable to verify that code.');
    } finally { setOtpBusy(false); }
  };

  const submit = async (data: Values) => {
    if (!form) return;
    setPageError('');
    setFieldErrors({});
    if (mode === 'verified_email' && (!verifiedEmail || verifiedEmail.toLowerCase() !== email.trim().toLowerCase())) {
      setPageError('Verify ownership of your email before checking in.');
      return;
    }
    const answers: Record<string, unknown> = {};
    const metadata: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data)) {
      if (key.startsWith('metadata.')) {
        if (!isEmpty(value)) metadata[key.slice('metadata.'.length)] = value;
      } else if (!['student_number', 'role_id', 'full_name'].includes(key) && !isEmpty(value)) {
        answers[key] = value;
      }
    }
    const payload: AttendanceSubmissionPayload = mode === 'student_number'
      ? { session_id: form.sessionId, identity_mode: mode, ...(eventScoped ? { checkin_mode: 'student-checkin' as const } : {}), student_number: String(data.student_number || '').trim(), ...(Object.keys(answers).length ? { answers } : {}) }
      : {
          session_id: form.sessionId,
          identity_mode: mode,
          ...(eventScoped ? { checkin_mode: 'student-checkin' as const } : {}),
          ...(walkIn ? { full_name: String(data.full_name || '').trim(), role_id: String(data.role_id || ''), metadata } : {}),
          ...(Object.keys(answers).length ? { answers } : {}),
        };
    try {
      const result = await submitAttendanceCheckIn(form.eventId, payload);
      setReceipt({ id: result.body?.data?.checkin_id, time: result.body?.data?.checked_in_at, existing: result.status === 200 });
    } catch (error: any) {
      const statusCode = error.response?.status;
      const body = error.response?.data || {};
      if (statusCode === 410) setStatus('closed');
      else if (statusCode === 400) {
        setFieldErrors(body.fields || body.errors || {});
        setPageError(body.message || 'Review the highlighted answers and try again.');
      } else if (statusCode === 404) setPageError(body.message || 'We could not find a matching registration or attendance session. Use verified email or ask the event desk for help.');
      else if (statusCode === 409) setPageError(body.message || body.reason || 'Check-in is not available for this session or category yet.');
      else if (statusCode === 401 || statusCode === 503) setPageError(body.message || 'The attendance service is temporarily unavailable. Please try again.');
      else setPageError(body.message || 'Unable to submit check-in. Please try again.');
    }
  };

  if (status === 'loading') return <div className="glass-card mx-auto max-w-3xl p-6">Loading attendance form…</div>;
  if (status === 'session_selection') return <main className="glass-card mx-auto max-w-3xl p-6">
    <h1 className="text-xl font-bold text-white">{config?.event?.name || 'Select a session'}</h1>
    <p className="mt-2 text-sm text-app-text-secondary">Choose the session you are checking into.</p>
    <label className="mt-5 block space-y-2 text-sm text-white">Attendance session
      <select value={selectedSessionId} onChange={event => setSelectedSessionId(event.target.value)} className="w-full glass-input px-3.5 py-2.5">
        <option value="">Select a session</option>
        {availableSessions.map(session => <option key={session.id} value={session.id}>{session.title || session.id}{session.starts_at ? ` · ${new Date(session.starts_at).toLocaleString()}` : ''}</option>)}
      </select>
    </label>
  </main>;
  if (status === 'closed') return <div className="glass-card mx-auto max-w-3xl p-6" role="status"><h1 className="text-xl font-bold text-white">Check-in is closed.</h1><button onClick={() => window.location.reload()} className="mt-4 rounded-lg border border-white/15 px-4 py-2 text-sm text-white">Refresh form</button></div>;
  if (status === 'unavailable') return <div className="glass-card mx-auto max-w-3xl p-6" role="alert">{pageError || 'Attendance form is unavailable.'}<button onClick={() => window.location.reload()} className="ml-3 underline">Retry</button></div>;
  if (receipt) return <div className="glass-card mx-auto max-w-3xl p-6" role="status"><h1 className="text-xl font-bold text-white">{receipt.existing ? 'Check-in already confirmed' : 'Check-in confirmed'}</h1><p className="mt-2 text-app-text-secondary">{receipt.existing ? 'Your existing check-in is confirmed.' : 'Your attendance has been recorded.'}</p>{receipt.id && <p className="mt-2 text-sm text-app-text-muted">Check-in ID: {receipt.id}</p>}{receipt.time && <p className="mt-1 text-sm text-app-text-muted">Checked in: {receipt.time}</p>}</div>;

  return <main className="glass-card mx-auto max-w-3xl p-5 md:p-8">
    <p className="text-sm text-app-text-secondary">{form?.eventName}</p>
    <h1 className="mt-1 text-2xl font-bold text-white">{form?.sessionTitle || form?.title}</h1>
    {form?.title && form.title !== form.sessionTitle && <h2 className="mt-2 text-lg font-semibold text-white">{form.title}</h2>}
    {form?.description && <p className="mt-2 text-sm text-app-text-secondary">{form.description}</p>}
    {pageError && <div role="alert" className="mt-5 rounded-lg border border-app-danger/30 bg-app-danger/10 p-3 text-sm text-app-danger">{pageError}</div>}
    <FormProvider {...methods}>
      <form onSubmit={handleSubmit(submit)} className="mt-6 space-y-6" noValidate>
        <fieldset className="space-y-3 rounded-xl border border-white/10 p-4">
          <legend className="px-1 text-sm font-semibold text-white">{identityLabels.title || 'Check-in identity'}</legend>
          <div className="flex flex-wrap gap-2">
            <button type="button" aria-pressed={mode === 'student_number'} onClick={() => switchMode('student_number')} className={`rounded-lg border px-3 py-2 text-sm ${mode === 'student_number' ? 'border-app-primary text-white' : 'border-white/15 text-app-text-secondary'}`}>{identityLabels.studentNumberMode || 'Student number'}</button>
            <button type="button" aria-pressed={mode === 'verified_email'} onClick={() => switchMode('verified_email')} className={`rounded-lg border px-3 py-2 text-sm ${mode === 'verified_email' ? 'border-app-primary text-white' : 'border-white/15 text-app-text-secondary'}`}>{identityLabels.verifiedEmailMode || 'Verified email'}</button>
          </div>
          {mode === 'student_number' ? <label className="block space-y-1 text-sm text-white">{identityLabels.studentNumberLabel || 'Student number'} *<input inputMode="text" autoComplete="off" className="w-full glass-input px-3.5 py-2.5" {...register('student_number', { required: 'Student number is required.' })} />{errors.student_number && <span role="alert" className="text-xs text-app-danger">{String(errors.student_number.message)}</span>}{fieldErrors.student_number && <span role="alert" className="block text-xs text-app-danger">{fieldErrors.student_number}</span>}</label> : <>
            <label className="block space-y-1 text-sm text-white">Email address *<input type="email" autoComplete="email" value={email} onChange={event => changeEmail(event.target.value)} className="w-full glass-input px-3.5 py-2.5" /></label>
            <div className="flex flex-wrap items-center gap-2"><button type="button" onClick={sendCode} disabled={otpBusy || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) || verifiedEmail.toLowerCase() === email.trim().toLowerCase()} className="rounded-lg border border-white/15 px-3 py-2 text-sm text-white disabled:opacity-40">{codeSent ? 'Resend code' : 'Send verification code'}</button>{codeSent && <><input aria-label="Email verification code" inputMode="numeric" value={code} onChange={event => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))} placeholder="6-digit code" className="glass-input px-3 py-2 text-sm" /><button type="button" disabled={otpBusy || code.length !== 6} onClick={verifyCode} className="rounded-lg border border-white/15 px-3 py-2 text-sm text-white disabled:opacity-40">Verify email</button></>}</div>
            {otpMessage && <p role="status" className="text-xs text-app-text-secondary">{otpMessage}</p>}
            <label className="flex items-center gap-2 text-sm text-app-text-secondary"><input type="checkbox" checked={walkIn} onChange={event => { reset({}); setFieldErrors({}); setWalkIn(event.target.checked); }} />I am checking in as a walk-in</label>
            {walkIn && <div className="space-y-4 rounded-lg border border-white/10 p-4">
              <label className="block space-y-1 text-sm text-white">Full name *<input className="w-full glass-input px-3.5 py-2.5" {...register('full_name', { required: 'Full name is required.' })} /></label>
              <label className="block space-y-1 text-sm text-white">Participant category *<select defaultValue="" className="w-full glass-input px-3.5 py-2.5" {...register('role_id', { required: 'Choose a participant category.' })} onChange={event => { reset({ role_id: event.target.value }); setFieldErrors({}); }}><option value="">Select a category</option>{roles.map(role => <option key={role.id} value={role.id}>{role.name}</option>)}</select></label>
              {configError && <p role="status" className="text-xs text-app-text-muted">{configError}</p>}
              {selectedRole && fields.map(field => <label key={field.id} className="block space-y-1 text-sm text-white">{field.label}{field.required && ' *'}{field.options.length ? <select defaultValue="" className="w-full glass-input px-3.5 py-2.5" {...register(`metadata.${field.id}`, { required: field.required ? `${field.label} is required.` : false })}><option value="">Select an option</option>{field.options.map(option => <option key={option} value={option}>{option}</option>)}</select> : <input className="w-full glass-input px-3.5 py-2.5" inputMode={/number|phone|contact/i.test(field.id) ? 'text' : undefined} {...register(`metadata.${field.id}`, { required: field.required ? `${field.label} is required.` : false })} />}{(errors.metadata as any)?.[field.id] && <span role="alert" className="text-xs text-app-danger">{String(((errors.metadata as any)[field.id] as any)?.message)}</span>}{fieldErrors[field.id] && <span role="alert" className="block text-xs text-app-danger">{fieldErrors[field.id]}</span>}</label>)}
              {form?.walkinsOpenAt && <p className="text-xs text-app-text-secondary">Walk-in check-in opens {new Date(form.walkinsOpenAt).toLocaleString()}.</p>}
            </div>}
          </>}
        </fieldset>

        {(form?.pages || []).map((page, index) => <section key={page.id || `${page.title}-${index}`} className="space-y-5">
          {page.title && <h2 className="text-xl font-semibold text-white">{page.title}</h2>}
          {page.description && <p className="text-sm text-app-text-secondary">{page.description}</p>}
          {(page.questions || []).map((question: AttendanceQuestion, questionIndex: number) => <div key={question.id || questionIndex}><AttendanceQuestionRenderer question={question} />{fieldErrors[question.id] && <p role="alert" className="mt-1 text-xs text-app-danger">{fieldErrors[question.id]}</p>}{fieldErrors[`${question.id}_other`] && <p role="alert" className="mt-1 text-xs text-app-danger">{fieldErrors[`${question.id}_other`]}</p>}</div>)}
        </section>)}
        <LoadingButton type="submit" isLoading={isSubmitting} disabled={mode === 'verified_email' && (!verifiedEmail || verifiedEmail.toLowerCase() !== email.trim().toLowerCase())} loadingText="Submitting check-in…">Check in</LoadingButton>
      </form>
    </FormProvider>
  </main>;
};

export default PublicAttendancePage;
