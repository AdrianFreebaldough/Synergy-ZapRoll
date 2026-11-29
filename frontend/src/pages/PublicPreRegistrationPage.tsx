import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FormProvider, useForm } from 'react-hook-form';
import { useParams, useSearchParams } from 'react-router-dom';
import LoadingButton from '../components/ui/LoadingButton';
import DynamicQuestionRenderer from '../components/forms/DynamicQuestionRenderer';
import {
  checkEventParticipantDuplicate,
  fetchEventPreRegistrationConfig,
  fetchRolePreRegistrationForm,
  submitEventPreRegistration,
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

const PublicPreRegistrationPage: React.FC = () => {
  const { eventId = '' } = useParams<{ eventId: string }>();
  const [searchParams] = useSearchParams();
  const [status, setStatus] = useState<PageStatus>('loading');
  const [eventConfig, setEventConfig] = useState<EventWorkspaceConfigResponse['data'] | null>(null);
  const [selectedRoleId, setSelectedRoleId] = useState('');
  const [selectedCategoryValue, setSelectedCategoryValue] = useState('');
  const [roleForm, setRoleForm] = useState<EventWorkspaceRoleFormResponse['data'] | null>(null);
  const [roleFormLoading, setRoleFormLoading] = useState(false);
  const [roleError, setRoleError] = useState('');
  const [submissionBusy, setSubmissionBusy] = useState(false);
  const [submissionResult, setSubmissionResult] = useState<{ registrationId?: string; existing: boolean } | null>(null);
  const [submissionError, setSubmissionError] = useState('');
  const [submissionFields, setSubmissionFields] = useState<Record<string, string>>({});
  const [duplicateCheck, setDuplicateCheck] = useState<{ value: string; exists: boolean; checking: boolean; message: string }>({ value: '', exists: false, checking: false, message: '' });
  const duplicateRequest = useRef(0);
  const submissionLock = useRef(false);
  const methods = useForm<AnswerValues>({ mode: 'onChange', shouldUnregister: true });
  const { handleSubmit, reset } = methods;

  useEffect(() => {
    let active = true;
    setStatus('loading');
    setEventConfig(null);
    setSelectedRoleId('');
    setSelectedCategoryValue('');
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
      setEventConfig(response.data);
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

  const participantCategories = useMemo(() => {
    const configured = eventConfig?.participantCategories;
    if (Array.isArray(configured) && configured.length) return configured;
    return (eventConfig?.roles || []).map(role => ({ value: role.name, label: role.name, roleId: role.id, hasOther: String(role.name).trim().toLowerCase() === 'other' }));
  }, [eventConfig]);
  const selectedCategory = participantCategories.find(category => category.value === selectedCategoryValue);

  useEffect(() => {
    let active = true;
    if (!selectedRoleId) {
      setRoleForm(null);
      setRoleError('');
      return () => { active = false; };
    }
    setRoleForm(null);
    if (eventConfig?.form) {
      const form = eventConfig.form as any;
      if (form.eventId && form.eventId !== eventId) {
        setRoleError('The registration form does not match this event.');
      } else if (!Array.isArray(form.pages)) {
        setRoleError('The event configuration contains an unsupported registration form.');
      } else {
        setRoleForm({ ...form, eventId: form.eventId || eventId, roleId: form.roleId || selectedRoleId });
      }
      setRoleFormLoading(false);
      return () => { active = false; };
    }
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
  }, [eventId, selectedRoleId, eventConfig]);

  const selectedRole = useMemo(
    () => eventConfig?.roles.find((role: EventWorkspaceRole) => role.id === selectedRoleId) || null,
    [eventConfig, selectedRoleId],
  );
  const questions = useMemo(
    () => (roleForm?.pages || []).flatMap(page => page.questions || []),
    [roleForm],
  );
  const isStudentCategory = /student/i.test(String(selectedRole?.name || selectedCategory?.label || selectedCategory?.value || ''));
  const studentNumberQuestion = questions.find(question => /student.?number/i.test(`${question.id} ${question.label}`));
  const duplicateByStudentNumber = isStudentCategory && Boolean(studentNumberQuestion);
  const duplicateFieldId = duplicateByStudentNumber
    ? String(studentNumberQuestion?.id)
    : String(questions.find(question => String(question.subtype || '').toLowerCase() === 'email' || /email/i.test(`${question.id} ${question.label}`))?.id || 'email');
  const watchedDuplicateValue = String(methods.watch(duplicateFieldId) ?? '').trim();
  const checkDuplicateNow = useCallback(async (value: string, student: boolean) => {
    const normalizedValue = student ? value.trim() : value.trim().toLowerCase();
    const eligible = student ? Boolean(normalizedValue) : /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedValue);
    const token = ++duplicateRequest.current;
    if (!eligible || !selectedRoleId) {
      setDuplicateCheck({ value: normalizedValue, exists: false, checking: false, message: '' });
      return;
    }
    setDuplicateCheck({ value: normalizedValue, exists: false, checking: true, message: '' });
    try {
      const result = await checkEventParticipantDuplicate(eventId, student ? { studentNumber: normalizedValue } : { email: normalizedValue });
      if (token !== duplicateRequest.current) return;
      setDuplicateCheck({ value: normalizedValue, exists: result.exists, checking: false, message: result.exists ? (student ? 'This student ID is already registered for this event.' : 'This email is already registered for this event.') : '' });
    } catch {
      if (token === duplicateRequest.current) setDuplicateCheck({ value: normalizedValue, exists: false, checking: false, message: '' });
    }
  }, [eventId, selectedRoleId]);

  useEffect(() => {
    const value = watchedDuplicateValue;
    const student = duplicateByStudentNumber;
    if (!selectedRoleId || !roleForm || (student ? !value : !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.toLowerCase()))) {
      duplicateRequest.current += 1;
      setDuplicateCheck({ value, exists: false, checking: false, message: '' });
      return;
    }
    duplicateRequest.current += 1;
    setDuplicateCheck({ value, exists: false, checking: true, message: '' });
    const timer = window.setTimeout(() => { void checkDuplicateNow(value, student); }, 350);
    return () => window.clearTimeout(timer);
  }, [watchedDuplicateValue, duplicateByStudentNumber, duplicateFieldId, selectedRoleId, roleForm, checkDuplicateNow]);

  const questionRequired = (question: EventWorkspaceQuestion) => Boolean(question.required);
  const submit = async (answersData: AnswerValues) => {
    if (submissionLock.current) return;
    submissionLock.current = true;
    setSubmissionError('');
    setSubmissionFields({});
    const fullName = String(answersData.full_name || '').trim();
    const email = String(answersData.email || '').trim().toLowerCase();
    if (!selectedRole || !selectedCategory || !roleForm) { setSubmissionError('Select a participant category and wait for its form to load.'); submissionLock.current = false; return; }
    const submittedDuplicateValue = String(answersData[duplicateFieldId] || '').trim();
    if (duplicateCheck.exists && duplicateCheck.value.toLowerCase() === submittedDuplicateValue.toLowerCase()) {
      setSubmissionError(duplicateCheck.message); submissionLock.current = false; return;
    }
    if (duplicateCheck.checking && duplicateCheck.value.toLowerCase() === submittedDuplicateValue.toLowerCase()) {
      setSubmissionError('Checking whether this participant is already registered.'); submissionLock.current = false; return;
    }
    setSubmissionBusy(true);
    try {
      const metadata: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(answersData)) {
        if (['full_name', 'email', 'role_id'].includes(key) || isEmpty(value)) continue;
        metadata[key] = /^(student_number|.*(?:contact|phone|mobile|telephone).*)$/i.test(key) ? String(value) : value;
      }
      metadata.participant_category = selectedCategory.value;
      if (studentNumberQuestion?.id && !isEmpty(answersData[studentNumberQuestion.id])) {
        metadata.student_number = String(answersData[studentNumberQuestion.id]).trim();
      }
      const privacyQuestion = questions.find(question => question.id === 'privacy_acknowledgment');
      const consent = canonicalConsent(privacyQuestion, metadata.privacy_acknowledgment);
      if (consent) metadata.privacy_acknowledgment = consent;
      const payload: PreRegistrationPayload = { ...(fullName ? { full_name: fullName } : {}), ...(email ? { email } : {}), role_id: selectedRole.id, metadata };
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
      submissionLock.current = false;
    }
  };

  if (status === 'loading') return <div className="glass-card p-6">Loading pre-registration…</div>;
  if (status === 'closed') return <div className="glass-card p-6" role="status">Pre-registration is closed.</div>;
  if (status === 'unavailable') return <div className="glass-card p-6" role="alert">{submissionError || 'Pre-registration is unavailable.'}</div>;
  if (submissionResult) return <div className="glass-card p-6" role="status"><h1 className="text-xl font-bold text-white">{submissionResult.existing ? 'Registration already received' : 'Registration confirmed'}</h1><p className="mt-2 text-app-text-secondary">{submissionResult.existing ? 'Your existing registration is confirmed.' : 'Your pre-registration has been received.'}</p>{submissionResult.registrationId && <p className="mt-2 text-sm text-app-text-muted">Registration ID: {submissionResult.registrationId}</p>}</div>;

  return <main className="max-w-3xl mx-auto glass-card p-5 md:p-8">
    <h1 className="text-2xl font-bold text-white">{eventConfig?.event.name || 'Event pre-registration'}</h1>
    {submissionError && <div role="alert" className="mt-5 rounded-lg border border-app-danger/30 bg-app-danger/10 p-3 text-sm text-app-danger">{submissionError}</div>}
    <FormProvider {...methods}>
      <form className="mt-6 space-y-6" onSubmit={handleSubmit(submit)} onBlurCapture={event => {
        const fieldId = event.target.getAttribute('name') || '';
        if (fieldId === duplicateFieldId) void checkDuplicateNow(String(methods.getValues(fieldId) || ''), duplicateByStudentNumber);
      }} noValidate>
        <label className="block space-y-2 text-sm font-semibold text-white">Participant category *
          <select value={selectedCategoryValue} onChange={event => {
            const category = participantCategories.find(item => item.value === event.target.value);
            const currentAnswers = methods.getValues();
            setSelectedCategoryValue(event.target.value);
            setSelectedRoleId(category?.roleId || '');
            duplicateRequest.current += 1;
            setDuplicateCheck({ value: '', exists: false, checking: false, message: '' });
            reset({ full_name: currentAnswers.full_name, email: currentAnswers.email });
            setSubmissionFields({});
          }} required className="w-full glass-input px-3.5 py-2.5 text-sm">
            <option value="">Select a participant category</option>
            {participantCategories.map((category, index) => <option key={`${category.roleId}-${category.value}-${index}`} value={category.value}>{category.label || category.value}</option>)}
          </select>
        </label>

        {roleFormLoading && <p role="status" className="text-sm text-app-text-secondary">Loading category questions…</p>}
        {roleError && <p role="alert" className="text-sm text-app-danger">{roleError}</p>}
        {roleForm && <div className="space-y-6">
          {roleForm.title && roleForm.title !== roleForm.pages[0]?.title && <h2 className="text-xl font-semibold text-white">{roleForm.title}</h2>}
          {roleForm.description && roleForm.description !== roleForm.pages[0]?.description && <p className="text-sm text-app-text-secondary">{roleForm.description}</p>}
          {roleForm.pages.map((page, index) => <section key={page.id || `${page.title}-${index}`} className="space-y-5">
            {page.title && <h2 className="text-xl font-semibold text-white">{page.title}</h2>}
            {page.description && <p className="text-sm text-app-text-secondary">{page.description}</p>}
            {(page.questions || []).filter(question => question.id !== 'participant_category').map((question, questionIndex) => <div key={question.id || `${index}-${questionIndex}`}><DynamicQuestionRenderer question={{ ...question, required: questionRequired(question) }} />{question.id === duplicateFieldId && duplicateCheck.exists && duplicateCheck.value.toLowerCase() === watchedDuplicateValue.toLowerCase() && <p role="alert" className="mt-1 text-xs text-app-danger">{duplicateCheck.message}</p>}</div>)}
          </section>)}
        </div>}

        {submissionFields && Object.entries(submissionFields).filter(([key]) => !questions.some(question => question.id === key) && key !== 'full_name' && key !== 'email' && key !== 'role_id').map(([key, message]) => <p key={key} role="alert" className="text-xs text-app-danger">{message}</p>)}
        <LoadingButton type="submit" isLoading={submissionBusy} disabled={!selectedRoleId || !selectedCategory || !roleForm || duplicateCheck.checking || duplicateCheck.exists} loadingText="Submitting registration…">Submit pre-registration</LoadingButton>
      </form>
    </FormProvider>
  </main>;
};

function normalizedChoice(value: unknown) {
  return String(value ?? '').trim().toLowerCase();
}

export default PublicPreRegistrationPage;
