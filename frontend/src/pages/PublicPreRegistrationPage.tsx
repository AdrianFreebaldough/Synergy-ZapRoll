import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FormProvider, useForm, useWatch } from 'react-hook-form';
import { useParams, useSearchParams } from 'react-router-dom';
import LoadingButton from '../components/ui/LoadingButton';
import DynamicQuestionRenderer from '../components/forms/DynamicQuestionRenderer';
import PublicStatusCard from '../components/ui/PublicStatusCard';
import { normalizeParticipantName, normalizeParticipantNameAnswers } from '../utils/participantNames';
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
const CCS_SUMMIT_EVENT_ID = 'dd191aad-6220-4683-96e0-c82e051acb9c';
const SESSION_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  const [roleForm, setRoleForm] = useState<EventWorkspaceRoleFormResponse['data'] | null>(null);
  const [roleFormLoading, setRoleFormLoading] = useState(false);
  const [roleError, setRoleError] = useState('');
  const [submissionBusy, setSubmissionBusy] = useState(false);
  const [submissionResult, setSubmissionResult] = useState<{ emailQueued: boolean } | null>(null);
  const [submissionError, setSubmissionError] = useState('');
  const [submissionErrorKind, setSubmissionErrorKind] = useState<'error' | 'capacity' | 'duplicate' | 'session' | 'info'>('error');
  const [submissionFields, setSubmissionFields] = useState<Record<string, string>>({});
  const [duplicateCheck, setDuplicateCheck] = useState<{ value: string; exists: boolean; checking: boolean; message: string }>({ value: '', exists: false, checking: false, message: '' });
  const duplicateRequest = useRef(0);
  const submissionLock = useRef(false);
  // Keep entered answers stable while categories change; only conditional fields
  // are cleared by the renderer when their showIf condition becomes false.
  const methods = useForm<AnswerValues>({ mode: 'onChange', shouldUnregister: false });
  const { handleSubmit, reset } = methods;

  useEffect(() => {
    let active = true;
    setStatus('loading');
    setEventConfig(null);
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

  useEffect(() => {
    let active = true;
    if (!eventConfig) {
      setRoleForm(null);
      return () => { active = false; };
    }
    setRoleForm(null);
    setRoleError('');
    if (eventConfig?.form) {
      const form = eventConfig.form as any;
      if (form.eventId && form.eventId !== eventId) {
        setRoleError('The registration form does not match this event.');
      } else if (!Array.isArray(form.pages)) {
        setRoleError('The event configuration contains an unsupported registration form.');
      } else {
        setRoleForm({ ...form, eventId: form.eventId || eventId, roleId: form.roleId || '' });
      }
      setRoleFormLoading(false);
      return () => { active = false; };
    }
    setRoleFormLoading(true);
    setRoleError('');
    const formId = eventConfig.roles.length === 1 ? eventConfig.roles[0].id : eventId;
    fetchRolePreRegistrationForm(formId).then(response => {
      if (!active) return;
      if (response.data?.eventId !== eventId) {
        setRoleError('The registration form does not match this event.');
        return;
      }
      setRoleForm(response.data);
    }).catch(error => {
      if (!active) return;
      if (error.response?.status === 410) setStatus('closed');
      else if (error.response?.status === 404) setRoleError('A registration form is not available for this event.');
      else setRoleError(error.response?.data?.message || 'Unable to load the registration form.');
    }).finally(() => { if (active) setRoleFormLoading(false); });
    return () => { active = false; };
  }, [eventId, eventConfig]);

  const questions = useMemo(
    () => (roleForm?.pages || []).flatMap(page => page.questions || []),
    [roleForm],
  );
  const categoryQuestion = questions.find(question => /^(participant_category|category)$/i.test(question.id)
    || /participant category/i.test(`${question.label || ''}`));
  const roleQuestion = questions.find(question => /^(role_id|participant_role|role)$/i.test(question.id)
    || /participant role/i.test(`${question.label || ''}`));
  const categoryAnswer = String(useWatch({ control: methods.control, name: categoryQuestion?.id || '__no_category_question' }) ?? '');
  const roleAnswer = String(useWatch({ control: methods.control, name: roleQuestion?.id || '__no_role_question' }) ?? '');
  const selectedCategory = participantCategories.find(category => category.value.toLowerCase() === categoryAnswer.toLowerCase()
    || String(category.label || '').toLowerCase() === categoryAnswer.toLowerCase());
  const roles = eventConfig?.roles || [];
  const answeredRole = roles.find(role => role.id === roleAnswer || role.name.toLowerCase() === roleAnswer.toLowerCase());
  const categoryRole = roles.find(role => role.id === categoryAnswer || role.name.toLowerCase() === categoryAnswer.toLowerCase());
  const roleIdFromForm = roles.some(role => role.id === roleForm?.roleId) ? roleForm?.roleId : '';
  const selectedRoleId = selectedCategory?.roleId || answeredRole?.id || categoryRole?.id || roleIdFromForm || (roles.length === 1 ? roles[0].id : '');
  const selectedRole = roles.find((role: EventWorkspaceRole) => role.id === selectedRoleId) || null;
  const isStudentCategory = /student/i.test(String(selectedRole?.name || selectedCategory?.label || selectedCategory?.value || ''));
  const studentNumberQuestion = questions.find(question => /student.?number/i.test(`${question.id} ${question.label}`));
  const duplicateByStudentNumber = isStudentCategory && Boolean(studentNumberQuestion);
  const duplicateFieldId = duplicateByStudentNumber
    ? String(studentNumberQuestion?.id)
    : String(questions.find(question => String(question.subtype || '').toLowerCase() === 'email' || /email/i.test(`${question.id} ${question.label}`))?.id || 'email');
  const watchedDuplicateValue = String(useWatch({ control: methods.control, name: duplicateFieldId }) ?? '').trim();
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

  const questionRequired = (question: EventWorkspaceQuestion) => question.required === true
    && !(eventId.toLowerCase() === CCS_SUMMIT_EVENT_ID && /^day_[123]_session_id$/i.test(question.id));
  const submit = async (answersData: AnswerValues) => {
    if (submissionLock.current) return;
    submissionLock.current = true;
    setSubmissionError('');
    setSubmissionErrorKind('error');
    setSubmissionFields({});
    const submittedAnswers = normalizeParticipantNameAnswers(answersData, questions);
    const fullName = normalizeParticipantName(submittedAnswers.full_name);
    const email = String(answersData.email || '').trim().toLowerCase();
    if (!selectedRole || !roleForm) { setSubmissionError('The registration template must identify a participant category.'); submissionLock.current = false; return; }
    const submittedDuplicateValue = String(answersData[duplicateFieldId] || '').trim();
    if (duplicateCheck.exists && duplicateCheck.value.toLowerCase() === submittedDuplicateValue.toLowerCase()) {
      setSubmissionErrorKind('duplicate'); setSubmissionError(duplicateCheck.message); submissionLock.current = false; return;
    }
    if (duplicateCheck.checking && duplicateCheck.value.toLowerCase() === submittedDuplicateValue.toLowerCase()) {
      setSubmissionErrorKind('info'); setSubmissionError('Checking whether this participant is already registered.'); submissionLock.current = false; return;
    }
    setSubmissionBusy(true);
    try {
      const metadata: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(submittedAnswers)) {
        if (['full_name', 'email', 'role_id'].includes(key) || isEmpty(value)) continue;
        const question = questions.find(item => item.id === key);
        const otherParent = key.endsWith('_other') ? questions.find(item => `${item.id}_other` === key) : undefined;
        if (!question && !otherParent) continue;
        const owningQuestion = question || otherParent;
        const condition = owningQuestion?.showIf ?? (owningQuestion as any)?.show_if;
        const conditionValue = condition ? submittedAnswers[String(condition.questionId ?? condition.question_id ?? '')] : undefined;
        const expectedValue = condition?.equals ?? condition?.value;
        if (condition && (Array.isArray(conditionValue)
          ? !conditionValue.some(item => String(item) === String(expectedValue))
          : String(conditionValue ?? '') !== String(expectedValue ?? ''))) continue;
        if (otherParent) {
          const choice = submittedAnswers[otherParent.id];
          const selectedOther = Array.isArray(choice)
            ? choice.some(item => String(item).trim().toLowerCase() === 'other')
            : String(choice || '').trim().toLowerCase() === 'other';
          if (!selectedOther) continue;
        }
        metadata[key] = /^(student_number|.*(?:contact|phone|mobile|telephone).*)$/i.test(key) ? String(value) : value;
      }
      metadata.participant_category = selectedCategory?.value || categoryAnswer || selectedRole.name;
      if (studentNumberQuestion?.id && !isEmpty(submittedAnswers[studentNumberQuestion.id])) {
        metadata.student_number = String(submittedAnswers[studentNumberQuestion.id]).trim();
      }
      if (eventId.toLowerCase() === CCS_SUMMIT_EVENT_ID) {
        const selectedSessionIds: string[] = [];
        const dayOneValue = String(metadata.day_1_session_id ?? '');
        const openingGroup = /opening sessions/i.test(dayOneValue) && /morning/i.test(dayOneValue) && /afternoon/i.test(dayOneValue);
        if (openingGroup) {
          const openingValues = Array.isArray(metadata.day_1_opening_sessions) ? metadata.day_1_opening_sessions : [metadata.day_1_opening_sessions];
          selectedSessionIds.push(...openingValues.map(String).filter(value => SESSION_UUID_PATTERN.test(value)));
        } else if (SESSION_UUID_PATTERN.test(dayOneValue)) selectedSessionIds.push(dayOneValue);
        for (const key of ['day_2_session_id', 'day_3_session_id']) {
          const value = String(metadata[key] ?? '');
          if (SESSION_UUID_PATTERN.test(value)) selectedSessionIds.push(value);
        }
        if (selectedSessionIds.length === 0) {
          setSubmissionError('Choose at least one session across Day 1 to Day 3.');
          setSubmissionErrorKind('session');
          submissionLock.current = false;
          return;
        }
      }
      const privacyQuestion = questions.find(question => question.id === 'privacy_acknowledgment');
      const consent = canonicalConsent(privacyQuestion, metadata.privacy_acknowledgment);
      if (consent) metadata.privacy_acknowledgment = consent;
      const payload: PreRegistrationPayload = { ...(fullName ? { full_name: fullName } : {}), ...(email ? { email } : {}), role_id: selectedRole.id, metadata };
      const response = await submitEventPreRegistration(eventId, payload);
      setSubmissionResult({ emailQueued: response.body?.data?.email_queued === true });
    } catch (error: any) {
      const statusCode = error.response?.status;
      const body = error.response?.data || {};
      if (statusCode === 410) setStatus('closed');
      else if (statusCode === 400) {
        setSubmissionFields(body.fields || body.errors || {});
        setSubmissionError('Review the highlighted answers and try again.');
      } else if (statusCode === 409) {
        const backendMessage = String(body.reason || body.message || '');
        const duplicate = /already registered|already exists/i.test(backendMessage);
        setSubmissionErrorKind(duplicate ? 'duplicate' : 'capacity');
        setSubmissionError(duplicate
          ? backendMessage || 'This participant is already registered for this event. Contact the event organizers if you need help.'
          : 'This participant category or a selected session has reached capacity. Please review your choices or contact the event organizers.');
      } else if (statusCode === 401 || statusCode === 503) setSubmissionError('The registration service is temporarily unavailable. Please try again shortly or contact the event organizers.');
      else setSubmissionError('We could not submit your registration. Please try again or contact the event organizers.');
    } finally {
      setSubmissionBusy(false);
      submissionLock.current = false;
    }
  };

  if (status === 'loading') return <PublicStatusCard title="Loading Registration Form" description="Please wait while we load the current event form." tone="neutral" statusLabel="Loading" />;
  if (status === 'closed') return <PublicStatusCard title="Registration is Currently Closed" description="Pre-registration is not accepting responses at this time. Please contact the event organizers for updates." tone="warning" statusLabel="Closed" />;
  if (status === 'unavailable') return <PublicStatusCard title="Registration Form Unavailable" description="We could not load a valid registration form for this link. Check the link or contact the event organizers for assistance." tone="error" statusLabel="Unavailable" actionLabel="Try Again" onAction={() => window.location.reload()} />;
  if (submissionResult) return <PublicStatusCard title="Registration Confirmed" description={<>Your pre-registration has been successfully recorded. Please take a screenshot of this page for your records. {submissionResult.emailQueued ? 'A registration confirmation is being sent to your email address. Please check your inbox (and spam/junk folder) for your event details.' : 'An email confirmation could not be queued. Please contact the event organizers for your event details.'}</>} tone="success" statusLabel="Complete" />;

  return <main className="max-w-3xl mx-auto glass-card p-5 md:p-8">
    {submissionError && <PublicStatusCard className="mt-5" tone={submissionErrorKind === 'session' || submissionErrorKind === 'capacity' ? 'warning' : submissionErrorKind === 'duplicate' || submissionErrorKind === 'info' ? 'info' : 'error'} statusLabel={submissionErrorKind === 'capacity' ? 'Capacity' : submissionErrorKind === 'duplicate' ? 'Already Registered' : submissionErrorKind === 'session' ? 'Action Needed' : submissionErrorKind === 'info' ? 'Checking' : 'Submission'} title={submissionErrorKind === 'capacity' ? 'Capacity Reached' : submissionErrorKind === 'duplicate' ? 'Registration Already Exists' : submissionErrorKind === 'session' ? 'Choose a Session' : submissionErrorKind === 'info' ? 'Please Wait' : 'Unable to Submit Registration'} description={submissionError} />}
    <FormProvider {...methods}>
      <form className="mt-6 space-y-6" onSubmit={handleSubmit(submit)} onBlurCapture={event => {
        const fieldId = event.target.getAttribute('name') || '';
        if (fieldId === duplicateFieldId) void checkDuplicateNow(String(methods.getValues(fieldId) || ''), duplicateByStudentNumber);
      }} noValidate>
        {roleFormLoading && <PublicStatusCard className="my-4" title="Loading Form Questions" description="Please wait while we prepare the registration form." tone="neutral" statusLabel="Loading" />}
        {roleError && <PublicStatusCard className="my-4" title="Form Questions Unavailable" description="We could not load the registration questions. Please try again or contact the event organizers." tone="error" statusLabel="Unavailable" actionLabel="Try Again" onAction={() => window.location.reload()} />}
        {roleForm && <div className="space-y-6">
          {roleForm.description && roleForm.description !== roleForm.pages[0]?.description && <p className="text-sm text-app-text-secondary">{roleForm.description}</p>}
          {roleForm.pages.map((page, index) => <section key={page.id || `${page.title}-${index}`} className="space-y-5">
            {page.title && <h2 className="text-xl font-semibold text-white">{page.title}</h2>}
            {page.description && <p className="text-sm text-app-text-secondary">{page.description}</p>}
            {(page.questions || []).map((question, questionIndex) => <div key={question.id || `${index}-${questionIndex}`}><DynamicQuestionRenderer question={{ ...question, required: questionRequired(question) }} />{question.id === duplicateFieldId && duplicateCheck.exists && duplicateCheck.value.toLowerCase() === watchedDuplicateValue.toLowerCase() && <p role="alert" className="mt-1 text-xs text-app-danger">{duplicateCheck.message}</p>}</div>)}
          </section>)}
        </div>}

        {submissionFields && Object.entries(submissionFields).filter(([key]) => !questions.some(question => question.id === key) && key !== 'full_name' && key !== 'email' && key !== 'role_id').length > 0 && <PublicStatusCard className="my-4" title="Review These Details" description="Please correct the following items before submitting." tone="error" statusLabel="Action Needed"><ul className="space-y-1 text-left">{Object.entries(submissionFields).filter(([key]) => !questions.some(question => question.id === key) && key !== 'full_name' && key !== 'email' && key !== 'role_id').map(([key, message]) => <li key={key}>{key.replace(/_/g, ' ')}: {message}</li>)}</ul></PublicStatusCard>}
        <LoadingButton type="submit" isLoading={submissionBusy} disabled={!selectedRoleId || !roleForm || roleFormLoading || duplicateCheck.checking || duplicateCheck.exists} loadingText="Submitting registration…">Submit pre-registration</LoadingButton>
      </form>
    </FormProvider>
  </main>;
};

function normalizedChoice(value: unknown) {
  return String(value ?? '').trim().toLowerCase();
}

export default PublicPreRegistrationPage;
