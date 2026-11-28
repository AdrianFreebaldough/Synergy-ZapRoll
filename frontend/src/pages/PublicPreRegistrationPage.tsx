import React, { useEffect, useMemo, useState } from 'react';
import { FormProvider, useForm } from 'react-hook-form';
import { useParams, useSearchParams } from 'react-router-dom';
import LoadingButton from '../components/ui/LoadingButton';
import RegistrationQuestionRenderer from '../components/forms/RegistrationQuestionRenderer';
import {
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
  const [selectedCategoryValue, setSelectedCategoryValue] = useState('');
  const [roleForm, setRoleForm] = useState<EventWorkspaceRoleFormResponse['data'] | null>(null);
  const [roleFormLoading, setRoleFormLoading] = useState(false);
  const [roleError, setRoleError] = useState('');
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
  const requiredIds = useMemo(
    () => getRequiredIds(roleForm?.requiredFields, selectedRole?.required_fields),
    [roleForm, selectedRole],
  );
  const isOtherRole = selectedCategory ? Boolean(selectedCategory.hasOther) : selectedRole?.name.trim().toLowerCase() === 'other';
  const hasPrivacyQuestion = questions.some(question => question.id === 'privacy_acknowledgment');
  const standaloneRequiredIds = useMemo(() => [...requiredIds].filter(id => !questions.some(question => question.id === id) && !['full_name', 'email', 'role_id', 'participant_category', 'participant_category_other'].includes(id) && !/^day_\d+_session_id$/.test(id)), [requiredIds, questions]);
  const sessionChoices = eventConfig?.sessionChoices || [];
  const sessionDays = [...new Set([1, 2, ...sessionChoices.map(choice => Number(choice.day)).filter(day => Number.isFinite(day))])].sort((a, b) => a - b);
  const questionRequired = (question: EventWorkspaceQuestion) => Boolean(question.required || requiredIds.has(question.id));
  const submit = async (answersData: AnswerValues) => {
    setSubmissionError('');
    setSubmissionFields({});
    const fullName = String(answersData.full_name || '').trim();
    const email = String(answersData.email || '').trim().toLowerCase();
    if (!selectedRole || !selectedCategory || !roleForm) { setSubmissionError('Select a participant category and wait for its form to load.'); return; }
    setSubmissionBusy(true);
    try {
      const metadata: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(answersData)) {
        if (['full_name', 'email', 'role_id'].includes(key) || isEmpty(value)) continue;
        metadata[key] = /^(student_number|.*(?:contact|phone|mobile|telephone).*)$/i.test(key) ? String(value) : value;
      }
      metadata.participant_category = selectedCategory.value;
      if (sessionChoices.length) {
        for (const day of [1, 2]) if (isEmpty(metadata[`day_${day}_session_id`])) {
          setSubmissionFields({ [`day_${day}_session_id`]: `Select a session for Day ${day}.` });
          setSubmissionBusy(false); return;
        }
        for (const day of sessionDays) {
          const key = `day_${day}_session_id`;
          if (!isEmpty(metadata[key]) && !sessionChoices.some(choice => Number(choice.day) === day && String(choice.id ?? choice.session_id ?? choice.value) === String(metadata[key]))) {
            setSubmissionFields({ [key]: `Choose a valid Day ${day} session.` }); setSubmissionBusy(false); return;
          }
        }
      }
      const privacyQuestion = questions.find(question => question.id === 'privacy_acknowledgment');
      const consent = canonicalConsent(privacyQuestion, metadata.privacy_acknowledgment);
      if (consent) metadata.privacy_acknowledgment = consent;
      if (hasPrivacyQuestion && normalizedChoice(metadata.privacy_acknowledgment) !== 'agree') {
        setSubmissionError('You must agree to the privacy notice to complete registration.');
        setSubmissionBusy(false);
        return;
      }
      for (const [key, value] of Object.entries(metadata)) {
        if (/^day_.*_session_id$/i.test(key) && (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value))) {
          setSubmissionFields({ [key]: 'Choose a valid session.' });
          setSubmissionBusy(false);
          return;
        }
      }
      if (isOtherRole) {
        if (isEmpty(metadata.participant_category_other)) { setSubmissionFields({ participant_category_other: 'Please describe your participant category.' }); setSubmissionBusy(false); return; }
        metadata.participant_category_other = String(metadata.participant_category_other).trim();
      } else delete metadata.participant_category_other;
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
      <form className="mt-6 space-y-6" onSubmit={handleSubmit(submit)} noValidate>
        <label className="block space-y-2 text-sm font-semibold text-white">Participant category *
          <select value={selectedCategoryValue} onChange={event => {
            const category = participantCategories.find(item => item.value === event.target.value);
            const currentAnswers = methods.getValues();
            setSelectedCategoryValue(event.target.value);
            setSelectedRoleId(category?.roleId || '');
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
          {sessionChoices.length > 0 && <section className="space-y-4 rounded-xl border border-white/10 p-4"><h2 className="font-semibold text-white">Session preferences</h2>{sessionDays.map(day => {
            const options = sessionChoices.filter(choice => Number(choice.day) === day);
            const required = day === 1 || day === 2;
            const field = `day_${day}_session_id`;
            return <label key={field} className="block space-y-1 text-sm text-white">Day {day}{required ? ' *' : ' (optional)'}
              <select defaultValue="" className="w-full glass-input px-3.5 py-2.5" {...register(field, { required: required ? `Choose a session for Day ${day}.` : false })}><option value="">{required ? 'Select a session' : 'No session selected'}</option>{options.map((choice, index) => <option key={String(choice.id ?? choice.session_id ?? choice.value ?? index)} value={String(choice.id ?? choice.session_id ?? choice.value ?? '')}>{choice.label || choice.id || choice.value}{choice.venue ? ` · ${choice.venue}` : ''}</option>)}</select>
              {(errors as any)[field] && <span role="alert" className="text-xs text-app-danger">{String((errors as any)[field].message)}</span>}{submissionFields[field] && <span role="alert" className="text-xs text-app-danger">{submissionFields[field]}</span>}
            </label>;
          })}</section>}
          {roleForm.title && roleForm.title !== roleForm.pages[0]?.title && <h2 className="text-xl font-semibold text-white">{roleForm.title}</h2>}
          {roleForm.description && roleForm.description !== roleForm.pages[0]?.description && <p className="text-sm text-app-text-secondary">{roleForm.description}</p>}
          {roleForm.pages.map((page, index) => <section key={page.id || `${page.title}-${index}`} className="space-y-5">
            {page.title && <h2 className="text-xl font-semibold text-white">{page.title}</h2>}
            {page.description && <p className="text-sm text-app-text-secondary">{page.description}</p>}
            {(page.questions || []).filter(question => question.id !== 'participant_category' && question.id !== 'participant_category_other' && !/^day_\d+_session_id$/.test(question.id)).map((question, questionIndex) => <RegistrationQuestionRenderer key={question.id || `${index}-${questionIndex}`} question={question} required={questionRequired(question)} serverError={submissionFields[question.id]} />)}
          </section>)}
          {standaloneRequiredIds.map(id => <label key={id} className="block space-y-1 text-sm font-semibold text-white">{id.replace(/_/g, ' ')} *<input {...register(id, { required: `${id.replace(/_/g, ' ')} is required.` })} className="w-full glass-input px-3.5 py-2.5 text-sm" />{errors[id] && <span role="alert" className="block text-xs text-app-danger">{String((errors[id] as any).message)}</span>}{submissionFields[id] && <span role="alert" className="block text-xs text-app-danger">{submissionFields[id]}</span>}</label>)}
          {isOtherRole && <div className="space-y-2"><label htmlFor="participant_category_other" className="block text-sm font-semibold text-white">Please describe your participant category *</label><input id="participant_category_other" {...register('participant_category_other', { required: 'Please describe your participant category.' })} className="w-full glass-input px-3.5 py-2.5 text-sm" />{errors.participant_category_other && <p role="alert" className="text-xs text-app-danger">{String(errors.participant_category_other.message)}</p>}</div>}
        </div>}

        {submissionFields && Object.entries(submissionFields).filter(([key]) => !questions.some(question => question.id === key) && key !== 'full_name' && key !== 'email' && key !== 'role_id').map(([key, message]) => <p key={key} role="alert" className="text-xs text-app-danger">{message}</p>)}
        <LoadingButton type="submit" isLoading={submissionBusy} disabled={!selectedRoleId || !selectedCategory || !roleForm} loadingText="Submitting registration…">Submit pre-registration</LoadingButton>
      </form>
    </FormProvider>
  </main>;
};

function normalizedChoice(value: unknown) {
  return String(value ?? '').trim().toLowerCase();
}

export default PublicPreRegistrationPage;
