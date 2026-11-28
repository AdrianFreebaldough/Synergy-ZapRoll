import React, { useEffect, useMemo, useState } from 'react';
import { FormProvider, useForm } from 'react-hook-form';
import { useParams, useSearchParams } from 'react-router-dom';
import LoadingButton from '../components/ui/LoadingButton';
import RegistrationQuestionRenderer from '../components/forms/RegistrationQuestionRenderer';
import {
  fetchEventPreRegistrationConfig,
  fetchRolePreRegistrationForm,
  requestRegistrationEmailCode,
  submitEventPreRegistration,
  verifyRegistrationEmailCode,
} from '../services/eventWorkspaceService';
import {
  EventWorkspaceConfigResponse,
  EventWorkspaceQuestion,
  EventWorkspaceRole,
  EventWorkspaceRoleFormResponse,
  PreRegistrationPayload,
} from '../types/eventWorkspace';

type AnswerValues = Record<string, unknown>;
type PageStatus = 'loading' | 'ready' | 'closed' | 'unavailable';

const isEmpty = (value: unknown) => value === undefined || value === null || (typeof value === 'string' && value.trim() === '') || (Array.isArray(value) && value.length === 0);

const canonicalConsent = (question: EventWorkspaceQuestion | undefined, answer: unknown): 'agree' | 'decline' | '' => {
  const raw = normalizedChoice(answer);
  if (raw === 'agree' || raw === 'decline') return raw;
  const option = (question?.options || []).map(item => typeof item === 'string'
    ? { value: item, label: item }
    : { value: String(item.value ?? item.session_id ?? item.id ?? item.label ?? item.name ?? ''), label: String(item.label ?? item.name ?? item.value ?? '') })
    .find(item => item.value === String(answer) || item.label === String(answer));
  if (!option) return '';
  const text = normalizedChoice(`${option.value} ${option.label}`);
  if (/\b(do not|don't|decline|disagree|reject|no)\b/.test(text)) return 'decline';
  if (/\b(agree|accept|consent|yes)\b/.test(text)) return 'agree';
  return '';
};

const getRequiredIds = (...sources: unknown[]): Set<string> => {
  const ids = new Set<string>();
  for (const requiredFields of sources) {
    if (Array.isArray(requiredFields)) {
      requiredFields.forEach(field => {
        const id = typeof field === 'string' ? field : (field as any)?.id || (field as any)?.field || (field as any)?.key || (field as any)?.name;
        if (id) ids.add(String(id).replace(/^metadata\./, ''));
      });
    } else if (requiredFields && typeof requiredFields === 'object') {
      Object.entries(requiredFields).forEach(([id, required]) => { if (required) ids.add(id.replace(/^metadata\./, '')); });
    }
  }
  return ids;
};

const PublicPreRegistrationPage: React.FC = () => {
  const { eventId = '' } = useParams<{ eventId: string }>();
  const [searchParams] = useSearchParams();
  const [status, setStatus] = useState<PageStatus>('loading');
  const [eventConfig, setEventConfig] = useState<EventWorkspaceConfigResponse['data'] | null>(null);
  const [selectedRoleId, setSelectedRoleId] = useState('');
  const [roleForm, setRoleForm] = useState<EventWorkspaceRoleFormResponse['data'] | null>(null);
  const [roleFormLoading, setRoleFormLoading] = useState(false);
  const [roleError, setRoleError] = useState('');
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [verifiedEmail, setVerifiedEmail] = useState('');
  const [verificationCode, setVerificationCode] = useState('');
  const [verificationSent, setVerificationSent] = useState(false);
  const [verificationBusy, setVerificationBusy] = useState(false);
  const [verificationMessage, setVerificationMessage] = useState('');
  const [submissionBusy, setSubmissionBusy] = useState(false);
  const [submissionResult, setSubmissionResult] = useState<{ registrationId?: string; existing: boolean } | null>(null);
  const [submissionError, setSubmissionError] = useState('');
  const [submissionFields, setSubmissionFields] = useState<Record<string, string>>({});
  const methods = useForm<AnswerValues>({ mode: 'onChange', shouldUnregister: true });
  const { register, handleSubmit, reset, formState: { errors } } = methods;

  useEffect(() => {
    let active = true;
    setStatus('loading');
    setEventConfig(null);
    setSelectedRoleId('');
    setRoleForm(null);
    reset({});
    if (searchParams.get('type') !== 'pre-registration') {
      setStatus('unavailable');
      return () => { active = false; };
    }
    fetchEventPreRegistrationConfig(eventId).then(response => {
      if (!active) return;
      if (response.data?.event?.id && response.data.event.id !== eventId) {
        setStatus('unavailable');
        setSubmissionError('The event configuration does not match this URL.');
        return;
      }
      if (!response.data?.event || response.data.event.pre_reg_open === false) {
        setStatus('closed');
        return;
      }
      const studentRole = (response.data.roles || []).find(role => String(role.name || '').trim().toLowerCase() === 'student');
      if (!studentRole?.id) {
        setSubmissionError('This event does not have an available Student registration role.');
        setStatus('unavailable');
        return;
      }
      setEventConfig(response.data);
      setSelectedRoleId(studentRole.id);
      setStatus('ready');
    }).catch(error => {
      if (!active) return;
      if (error.response?.status === 410) setStatus('closed');
      else {
        setSubmissionError(error.response?.data?.message || 'Unable to load the registration form. Please try again later.');
        setStatus('unavailable');
      }
    });
    return () => { active = false; };
  }, [eventId, searchParams, reset]);

  useEffect(() => {
    let active = true;
    if (!selectedRoleId) {
      setRoleForm(null);
      setRoleError('');
      return () => { active = false; };
    }
    setRoleForm(null);
    setRoleFormLoading(true);
    setRoleError('');
    fetchRolePreRegistrationForm(selectedRoleId).then(response => {
      if (!active) return;
      if (response.data?.eventId !== eventId || response.data?.roleId !== selectedRoleId) {
        setRoleError('This participant category form does not match the selected event.');
        return;
      }
      setRoleForm(response.data);
    }).catch(error => {
      if (!active) return;
      if (error.response?.status === 410) setStatus('closed');
      else if (error.response?.status === 404) setRoleError('A form is not available for this participant category.');
      else setRoleError(error.response?.data?.message || 'Unable to load this participant category form.');
    }).finally(() => { if (active) setRoleFormLoading(false); });
    return () => { active = false; };
  }, [eventId, selectedRoleId]);

  const selectedRole = useMemo(
    () => eventConfig?.roles.find((role: EventWorkspaceRole) => role.id === selectedRoleId) || null,
    [eventConfig, selectedRoleId],
  );
  const questions = useMemo(
    () => (roleForm?.pages || []).flatMap(page => page.questions || []),
    [roleForm],
  );
  const requiredIds = useMemo(
    () => getRequiredIds(roleForm?.requiredFields, selectedRole?.required_fields),
    [roleForm, selectedRole],
  );
  const isStudent = selectedRole?.name.trim().toLowerCase() === 'student';
  const isOtherRole = selectedRole?.name.trim().toLowerCase() === 'other';
  const hasStudentCollegeQuestion = questions.some(question => question.id === 'student_college') || requiredIds.has('student_college');
  const hasPrivacyQuestion = questions.some(question => question.id === 'privacy_acknowledgment');
  const standaloneRequiredIds = useMemo(() => [...requiredIds].filter(id => !questions.some(question => question.id === id) && !['full_name', 'email', 'role_id'].includes(id)), [requiredIds, questions]);

  const handleEmailChange = (nextEmail: string) => {
    setEmail(nextEmail);
    if (nextEmail.trim().toLowerCase() !== verifiedEmail.trim().toLowerCase()) {
      setVerifiedEmail('');
      setVerificationCode('');
      setVerificationSent(false);
      setVerificationMessage('');
    }
  };

  const sendVerificationCode = async () => {
    setVerificationBusy(true);
    setVerificationMessage('');
    try {
      const result = await requestRegistrationEmailCode(eventId, email.trim());
      setVerificationSent(true);
      setVerificationMessage(result.message || 'Verification code sent. Check your email.');
    } catch (error: any) {
      if (error.response?.status === 410) setStatus('closed');
      setVerificationMessage(error.response?.data?.message || 'Unable to send a verification code.');
    } finally {
      setVerificationBusy(false);
    }
  };

  const confirmVerificationCode = async () => {
    setVerificationBusy(true);
    setVerificationMessage('');
    try {
      const result = await verifyRegistrationEmailCode(eventId, verificationCode.trim());
      setVerifiedEmail(result.email);
      setVerificationMessage('Email verified.');
    } catch (error: any) {
      setVerificationMessage(error.response?.data?.message || 'Unable to verify that code.');
    } finally {
      setVerificationBusy(false);
    }
  };

  const questionRequired = (question: EventWorkspaceQuestion) => Boolean(question.required || requiredIds.has(question.id) || (isStudent && question.id === 'student_college') || (isOtherRole && question.id === 'participant_category_other'));
  const submit = async (answersData: AnswerValues) => {
    setSubmissionError('');
    setSubmissionFields({});
    if (!fullName.trim()) { setSubmissionFields({ full_name: 'Full name is required.' }); return; }
    if (!email.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) { setSubmissionFields({ email: 'Enter a valid email address.' }); return; }
    if (verifiedEmail.toLowerCase() !== email.trim().toLowerCase()) { setSubmissionError('Verify ownership of this email address before submitting.'); return; }
    if (!selectedRole || !roleForm) { setSubmissionError('The Student registration form is still loading. Please wait and try again.'); return; }
    if (isStudent && !hasStudentCollegeQuestion) { setSubmissionError('The Student form is missing the required student_college question.'); return; }
    if (!hasPrivacyQuestion) { setSubmissionError('The form is missing the required privacy acknowledgment question.'); return; }
    setSubmissionBusy(true);
    try {
      const metadata: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(answersData)) {
        if (isEmpty(value)) continue;
        metadata[key] = /^(student_number|.*(?:contact|phone|mobile|telephone).*)$/i.test(key) ? String(value) : value;
      }
      const privacyQuestion = questions.find(question => question.id === 'privacy_acknowledgment');
      const consent = canonicalConsent(privacyQuestion, metadata.privacy_acknowledgment);
      if (consent) metadata.privacy_acknowledgment = consent;
      if (normalizedChoice(metadata.privacy_acknowledgment) !== 'agree') {
        setSubmissionError('You must agree to the privacy notice to complete registration.');
        setSubmissionBusy(false);
        return;
      }
      for (const [key, value] of Object.entries(metadata)) {
        if (/^day_.*_session_id$/i.test(key) && (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value))) {
          setSubmissionFields({ [key]: 'Choose a valid session.' });
          setSubmissionBusy(false);
          return;
        }
      }
      if (isOtherRole && !isEmpty(metadata.participant_category_other)) {
        metadata.participant_category_other = String(metadata.participant_category_other).trim();
      } else {
        delete metadata.participant_category_other;
      }
      const payload: PreRegistrationPayload = { full_name: fullName.trim(), role_id: selectedRole.id, metadata };
      const response = await submitEventPreRegistration(eventId, payload);
      setSubmissionResult({ registrationId: response.body?.data?.registration_id, existing: response.status === 200 || response.body?.data?.created === false });
    } catch (error: any) {
      const statusCode = error.response?.status;
      const body = error.response?.data || {};
      if (statusCode === 410) setStatus('closed');
      else if (statusCode === 400) {
        setSubmissionFields(body.fields || body.errors || {});
        setSubmissionError(body.message || 'Review the highlighted answers and try again.');
      } else if (statusCode === 409) setSubmissionError(body.reason || body.message || 'This participant category is full.');
      else if (statusCode === 401 || statusCode === 503) setSubmissionError(body.message || 'The registration service is temporarily unavailable. Please try again later.');
      else setSubmissionError(body.message || 'Unable to submit registration. Please try again.');
    } finally {
      setSubmissionBusy(false);
    }
  };

  if (status === 'loading') return <div className="glass-card p-6">Loading pre-registration…</div>;
  if (status === 'closed') return <div className="glass-card p-6" role="status">Pre-registration is closed.</div>;
  if (status === 'unavailable') return <div className="glass-card p-6" role="alert">{submissionError || 'Pre-registration is unavailable.'}</div>;
  if (submissionResult) return <div className="glass-card p-6" role="status"><h1 className="text-xl font-bold text-white">{submissionResult.existing ? 'Registration already received' : 'Registration confirmed'}</h1><p className="mt-2 text-app-text-secondary">{submissionResult.existing ? 'Your existing registration is confirmed.' : 'Your pre-registration has been received.'}</p>{submissionResult.registrationId && <p className="mt-2 text-sm text-app-text-muted">Registration ID: {submissionResult.registrationId}</p>}</div>;

  return <main className="max-w-3xl mx-auto glass-card p-5 md:p-8">
    <h1 className="text-2xl font-bold text-white">{eventConfig?.event.name || 'Event pre-registration'}</h1>
    <p className="mt-1 text-sm text-app-text-secondary">Complete your details and answer the registration questions.</p>
    {submissionError && <div role="alert" className="mt-5 rounded-lg border border-app-danger/30 bg-app-danger/10 p-3 text-sm text-app-danger">{submissionError}</div>}
    <FormProvider {...methods}>
      <form className="mt-6 space-y-6" onSubmit={handleSubmit(submit)} noValidate>
        <div className="space-y-4 rounded-xl border border-white/10 p-4">
          <h2 className="font-semibold text-white">Participant information</h2>
          <div>
            <label htmlFor="full_name" className="mb-1 block text-sm text-app-text-secondary">Full name *</label>
            <input id="full_name" autoComplete="name" required value={fullName} onChange={event => { setFullName(event.target.value); setSubmissionFields(previous => ({ ...previous, full_name: '' })); }} className="w-full glass-input px-3.5 py-2.5 text-sm" />
            {submissionFields.full_name && <p role="alert" className="mt-1 text-xs text-app-danger">{submissionFields.full_name}</p>}
          </div>
          <div>
            <label htmlFor="email" className="mb-1 block text-sm text-app-text-secondary">Email address *</label>
            <input id="email" type="email" autoComplete="email" required value={email} onChange={event => handleEmailChange(event.target.value)} className="w-full glass-input px-3.5 py-2.5 text-sm" />
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button type="button" onClick={sendVerificationCode} disabled={verificationBusy || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) || verifiedEmail.toLowerCase() === email.trim().toLowerCase()} className="rounded-lg border border-white/15 px-3 py-2 text-sm text-white disabled:opacity-40">
                {verificationSent ? 'Resend code' : 'Send verification code'}
              </button>
              {verificationSent && <><input aria-label="Email verification code" inputMode="numeric" autoComplete="one-time-code" value={verificationCode} onChange={event => setVerificationCode(event.target.value.replace(/\D/g, '').slice(0, 6))} placeholder="6-digit code" className="glass-input px-3 py-2 text-sm" /><button type="button" onClick={confirmVerificationCode} disabled={verificationBusy || verificationCode.length !== 6} className="rounded-lg border border-white/15 px-3 py-2 text-sm text-white disabled:opacity-40">Verify email</button></>}
            </div>
            {verificationMessage && <p role="status" className={`mt-2 text-xs ${verifiedEmail ? 'text-emerald-400' : 'text-app-text-secondary'}`}>{verificationMessage}</p>}
            {submissionFields.email && <p role="alert" className="mt-1 text-xs text-app-danger">{submissionFields.email}</p>}
          </div>
        </div>

        {roleFormLoading && <p role="status" className="text-sm text-app-text-secondary">Loading category questions…</p>}
        {roleError && <p role="alert" className="text-sm text-app-danger">{roleError}</p>}
        {roleForm && <div className="space-y-6">
          {roleForm.title && roleForm.title !== roleForm.pages[0]?.title && <h2 className="text-xl font-semibold text-white">{roleForm.title}</h2>}
          {roleForm.description && roleForm.description !== roleForm.pages[0]?.description && <p className="text-sm text-app-text-secondary">{roleForm.description}</p>}
          {roleForm.pages.map((page, index) => <section key={page.id || `${page.title}-${index}`} className="space-y-5">
            {page.title && <h2 className="text-xl font-semibold text-white">{page.title}</h2>}
            {page.description && <p className="text-sm text-app-text-secondary">{page.description}</p>}
            {(page.questions || []).map((question, questionIndex) => <RegistrationQuestionRenderer key={question.id || `${index}-${questionIndex}`} question={question} required={questionRequired(question)} serverError={submissionFields[question.id]} />)}
          </section>)}
          {standaloneRequiredIds.map(id => <label key={id} className="block space-y-1 text-sm font-semibold text-white">{id.replace(/_/g, ' ')} *<input {...register(id, { required: `${id.replace(/_/g, ' ')} is required.` })} className="w-full glass-input px-3.5 py-2.5 text-sm" />{errors[id] && <span role="alert" className="block text-xs text-app-danger">{String((errors[id] as any).message)}</span>}{submissionFields[id] && <span role="alert" className="block text-xs text-app-danger">{submissionFields[id]}</span>}</label>)}
          {isStudent && !hasStudentCollegeQuestion && <div role="alert" className="text-sm text-app-danger">The Student template must include the required `student_college` question.</div>}
          {isOtherRole && !questions.some(question => question.id === 'participant_category_other') && !standaloneRequiredIds.includes('participant_category_other') && <div className="space-y-2"><label htmlFor="participant_category_other" className="block text-sm font-semibold text-white">Please describe your participant category *</label><input id="participant_category_other" {...register('participant_category_other', { required: 'Please describe your participant category.' })} className="w-full glass-input px-3.5 py-2.5 text-sm" />{errors.participant_category_other && <p role="alert" className="text-xs text-app-danger">{String(errors.participant_category_other.message)}</p>}</div>}
          {!hasPrivacyQuestion && <div role="alert" className="text-sm text-app-danger">The template must include a `privacy_acknowledgment` question.</div>}
        </div>}

        {submissionFields && Object.entries(submissionFields).filter(([key]) => !questions.some(question => question.id === key) && key !== 'full_name' && key !== 'email' && key !== 'role_id').map(([key, message]) => <p key={key} role="alert" className="text-xs text-app-danger">{message}</p>)}
        <LoadingButton type="submit" isLoading={submissionBusy} disabled={!selectedRoleId || !roleForm || !verifiedEmail || verifiedEmail.toLowerCase() !== email.trim().toLowerCase() || !hasPrivacyQuestion || (isStudent && !hasStudentCollegeQuestion)} loadingText="Submitting registration…">Submit pre-registration</LoadingButton>
      </form>
    </FormProvider>
  </main>;
};

function normalizedChoice(value: unknown) {
  return String(value ?? '').trim().toLowerCase();
}

export default PublicPreRegistrationPage;
