import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FormProvider, useForm } from 'react-hook-form';
import { useParams, useSearchParams } from 'react-router-dom';
import LoadingButton from '../components/ui/LoadingButton';
import DynamicQuestionRenderer from '../components/forms/DynamicQuestionRenderer';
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

const questionValueSignature = (question: EventWorkspaceQuestion) => {
  const type = String(question.type || '').trim().toLowerCase();
  const label = normalizedChoice(question.label || '').replace(/\*/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return label ? `${type}:${label}` : '';
};

const sessionQuestion = (question: EventWorkspaceQuestion) => /^day_[123]_session_id$|^day_1_opening_sessions$/i.test(String(question.id || ''));
const normalizedSessionOption = (value: unknown) => String(value ?? '').normalize('NFKC').toLowerCase()
  .replace(/[\u2010-\u2015\u2212]/g, '-').replace(/\s+/g, ' ').trim();
const questionOptionValues = (question: EventWorkspaceQuestion) => (question.options || []).flatMap((option: any) => {
  if (typeof option === 'string' || typeof option === 'number') return [normalizedSessionOption(option)];
  if (!option || typeof option !== 'object') return [];
  return [option.value, option.session_id, option.sessionId, option.id, option.label, option.name]
    .filter(value => value !== undefined && value !== null && String(value).trim())
    .map(normalizedSessionOption);
});

function preserveAnswersAcrossTemplates(
  previous: EventWorkspaceRoleFormResponse['data'],
  next: EventWorkspaceRoleFormResponse['data'],
  getValue: (name: string) => unknown,
  setValue: (name: string, value: unknown) => void,
) {
  const previousQuestions = (previous.pages || []).flatMap(page => page.questions || []);
  const nextQuestions = (next.pages || []).flatMap(page => page.questions || []);
  const nextIds = new Set(nextQuestions.map(question => String(question.id)));
  for (const previousQuestion of previousQuestions) {
    if (sessionQuestion(previousQuestion) && !nextIds.has(String(previousQuestion.id))) {
      setValue(previousQuestion.id, /^day_1_opening_sessions$/i.test(previousQuestion.id) ? [] : '');
    }
  }
  for (const nextQuestion of nextQuestions) {
    const signature = questionValueSignature(nextQuestion);
    const previousQuestion = previousQuestions.find(question => question.id === nextQuestion.id)
      || (signature ? previousQuestions.find(question => questionValueSignature(question) === signature) : undefined);
    if (!previousQuestion) continue;
    const previousValue = getValue(previousQuestion.id);
    if (previousValue === undefined) continue;
    if (sessionQuestion(nextQuestion)) {
      const allowed = new Set(questionOptionValues(nextQuestion));
      if (Array.isArray(previousValue)) {
        const retained = previousValue.filter(value => allowed.has(normalizedSessionOption(value)));
        setValue(nextQuestion.id, retained);
      } else if (allowed.has(normalizedSessionOption(previousValue))) {
        setValue(nextQuestion.id, previousValue);
      } else {
        setValue(nextQuestion.id, '');
      }
      continue;
    }
    if (signature) setValue(nextQuestion.id, previousValue);
  }
}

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
  const [submissionResult, setSubmissionResult] = useState<{ emailSent: boolean } | null>(null);
  const [submissionError, setSubmissionError] = useState('');
  const [submissionFields, setSubmissionFields] = useState<Record<string, string>>({});
  const [duplicateCheck, setDuplicateCheck] = useState<{ value: string; exists: boolean; checking: boolean; message: string }>({ value: '', exists: false, checking: false, message: '' });
  const duplicateRequest = useRef(0);
  const submissionLock = useRef(false);
  // Keep values for fields temporarily unmounted by role-template changes,
  // conditional visibility, or "Other" subfields.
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
  const answers = methods.watch();
  const categoryQuestion = questions.find(question => /^(participant_category|category)$/i.test(question.id)
    || /participant category/i.test(`${question.label || ''}`));
  const roleQuestion = questions.find(question => /^(role_id|participant_role|role)$/i.test(question.id)
    || /participant role/i.test(`${question.label || ''}`));
  const categoryAnswer = String((categoryQuestion && answers[categoryQuestion.id]) ?? '');
  const roleAnswer = String((roleQuestion && answers[roleQuestion.id]) ?? '');
  const selectedCategory = participantCategories.find(category => category.value.toLowerCase() === categoryAnswer.toLowerCase()
    || String(category.label || '').toLowerCase() === categoryAnswer.toLowerCase());
  const roles = eventConfig?.roles || [];
  const answeredRole = roles.find(role => role.id === roleAnswer || role.name.toLowerCase() === roleAnswer.toLowerCase());
  const categoryRole = roles.find(role => role.id === categoryAnswer || role.name.toLowerCase() === categoryAnswer.toLowerCase());
  const roleIdFromForm = roles.some(role => role.id === roleForm?.roleId) ? roleForm?.roleId : '';
  const selectedRoleId = selectedCategory?.roleId || answeredRole?.id || categoryRole?.id || roleIdFromForm || (roles.length === 1 ? roles[0].id : '');
  const selectedRole = roles.find((role: EventWorkspaceRole) => role.id === selectedRoleId) || null;
  useEffect(() => {
    if (!roleForm || roles.length < 2 || !selectedRoleId || roleForm.roleId === selectedRoleId) return;
    let active = true;
    setRoleFormLoading(true);
    setRoleError('');
    fetchRolePreRegistrationForm(selectedRoleId).then(response => {
      if (!active) return;
      if (response.data?.eventId !== eventId || response.data?.roleId !== selectedRoleId) {
        setRoleError('The selected participant category form does not match this event.');
        return;
      }
      preserveAnswersAcrossTemplates(roleForm, response.data, methods.getValues, (name, value) => {
        methods.setValue(name, value, { shouldDirty: false, shouldTouch: false, shouldValidate: false });
      });
      setRoleForm(response.data);
    }).catch(error => {
      if (!active) return;
      setRoleError(error.response?.data?.message || 'Unable to load this participant category form.');
    }).finally(() => { if (active) setRoleFormLoading(false); });
    return () => { active = false; };
  }, [eventId, methods.getValues, methods.setValue, roleForm, roles.length, selectedRoleId]);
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

  const questionRequired = (question: EventWorkspaceQuestion) => question.required === true
    && !(eventId.toLowerCase() === CCS_SUMMIT_EVENT_ID && /^day_[123]_session_id$/i.test(question.id));
  const submit = async (answersData: AnswerValues) => {
    if (submissionLock.current) return;
    submissionLock.current = true;
    setSubmissionError('');
    setSubmissionFields({});
    const submittedAnswers = normalizeParticipantNameAnswers(answersData, questions);
    const fullName = normalizeParticipantName(submittedAnswers.full_name);
    const email = String(answersData.email || '').trim().toLowerCase();
    if (!selectedRole || !roleForm) { setSubmissionError('The registration template must identify a participant category.'); submissionLock.current = false; return; }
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
          submissionLock.current = false;
          return;
        }
      }
      const privacyQuestion = questions.find(question => question.id === 'privacy_acknowledgment');
      const consent = canonicalConsent(privacyQuestion, metadata.privacy_acknowledgment);
      if (consent) metadata.privacy_acknowledgment = consent;
      const payload: PreRegistrationPayload = { ...(fullName ? { full_name: fullName } : {}), ...(email ? { email } : {}), role_id: selectedRole.id, metadata };
      const response = await submitEventPreRegistration(eventId, payload);
      setSubmissionResult({ emailSent: response.body?.data?.email_sent === true });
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
  if (submissionResult) return <div className="glass-card p-6" role="status">
    <h1 className="text-xl font-bold text-white">Registration Confirmed</h1>
    <p className="mt-2 text-app-text-secondary">Your pre-registration has been successfully recorded.</p>
    {submissionResult.emailSent
      ? <p className="mt-3 text-sm text-app-text-secondary">Please take a screenshot of this page for your records. We have also sent a registration confirmation to your email address—please check your inbox (and spam/junk folder) for your event details.</p>
      : <p className="mt-3 text-sm text-app-text-secondary">Your pre-registration has been successfully recorded, but we could not send the confirmation email. Please take a screenshot of this page and contact the event organizers for your event details.</p>}
  </div>;

  return <main className="max-w-3xl mx-auto glass-card p-5 md:p-8">
    {submissionError && <div role="alert" className="mt-5 rounded-lg border border-app-danger/30 bg-app-danger/10 p-3 text-sm text-app-danger">{submissionError}</div>}
    <FormProvider {...methods}>
      <form className="mt-6 space-y-6" onSubmit={handleSubmit(submit)} onBlurCapture={event => {
        const fieldId = event.target.getAttribute('name') || '';
        if (fieldId === duplicateFieldId) void checkDuplicateNow(String(methods.getValues(fieldId) || ''), duplicateByStudentNumber);
      }} noValidate>
        {roleFormLoading && <p role="status" className="text-sm text-app-text-secondary">Loading category questions…</p>}
        {roleError && <p role="alert" className="text-sm text-app-danger">{roleError}</p>}
        {roleForm && <div className="space-y-6">
          {eventId.toLowerCase() === CCS_SUMMIT_EVENT_ID && <p className="text-sm text-app-text-secondary">Choose at least one session across Day 1 to Day 3.</p>}
          {roleForm.description && roleForm.description !== roleForm.pages[0]?.description && <p className="text-sm text-app-text-secondary">{roleForm.description}</p>}
          {roleForm.pages.map((page, index) => <section key={page.id || `${page.title}-${index}`} className="space-y-5">
            {page.title && <h2 className="text-xl font-semibold text-white">{page.title}</h2>}
            {page.description && <p className="text-sm text-app-text-secondary">{page.description}</p>}
            {(page.questions || []).map((question, questionIndex) => <div key={question.id || `${index}-${questionIndex}`}><DynamicQuestionRenderer question={{ ...question, required: questionRequired(question) }} />{question.id === duplicateFieldId && duplicateCheck.exists && duplicateCheck.value.toLowerCase() === watchedDuplicateValue.toLowerCase() && <p role="alert" className="mt-1 text-xs text-app-danger">{duplicateCheck.message}</p>}</div>)}
          </section>)}
        </div>}

        {submissionFields && Object.entries(submissionFields).filter(([key]) => !questions.some(question => question.id === key) && key !== 'full_name' && key !== 'email' && key !== 'role_id').map(([key, message]) => <p key={key} role="alert" className="text-xs text-app-danger">{message}</p>)}
        <LoadingButton type="submit" isLoading={submissionBusy} disabled={!selectedRoleId || !roleForm || roleFormLoading || duplicateCheck.checking || duplicateCheck.exists} loadingText="Submitting registration…">Submit pre-registration</LoadingButton>
      </form>
    </FormProvider>
  </main>;
};

function normalizedChoice(value: unknown) {
  return String(value ?? '').trim().toLowerCase();
}

export default PublicPreRegistrationPage;
