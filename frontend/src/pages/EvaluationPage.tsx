import React, { useEffect, useMemo, useState } from 'react';
import { FormProvider, useForm } from 'react-hook-form';
import { useParams, useSearchParams } from 'react-router-dom';
import { EvaluationTemplate, EvalQuestion } from '../types/survey';
import { fetchEvaluationWorkspaceForm, submitEvaluationFeedback } from '../services/eventWorkspaceService';
import DynamicQuestionRenderer from '../components/forms/DynamicQuestionRenderer';
import LoadingButton from '../components/ui/LoadingButton';

type Answers = Record<string, any>;
type PageState = 'loading' | 'ready' | 'closed' | 'unavailable';
const isVisible = (question: EvalQuestion, values: Answers) => {
  const showIf = (question as any).showIf ?? (question as any).show_if;
  if (showIf && values[String(showIf.questionId ?? showIf.question_id ?? '')] !== (showIf.equals ?? showIf.value)) return false;
  return (question.visibility || []).every(condition => {
  const actual = values[condition.fieldId];
  if (condition.operator === 'equals') return String(actual ?? '') === condition.value;
  if (condition.operator === 'notEquals') return String(actual ?? '') !== condition.value;
  return Array.isArray(actual) ? actual.map(String).includes(condition.value) : String(actual ?? '').includes(condition.value);
  });
};

const EvaluationPage: React.FC = () => {
  const { eventId: formId = '', token } = useParams<{ eventId?: string; token?: string }>();
  const [searchParams] = useSearchParams();
  const sessionId = searchParams.get('sessionId') || formId;
  const expectedEventId = searchParams.get('eventId') || (searchParams.has('sessionId') ? formId : '');
  const [template, setTemplate] = useState<EvaluationTemplate | null>(null);
  const [state, setState] = useState<PageState>('loading');
  const [loadError, setLoadError] = useState('');
  const [email, setEmail] = useState('');
  const [pageIndex, setPageIndex] = useState(0);
  const [submitBusy, setSubmitBusy] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [result, setResult] = useState<'success' | 'duplicate' | null>(null);
  const methods = useForm<Answers>({ mode: 'onChange', shouldUnregister: false });
  const values = methods.watch();

  useEffect(() => {
    let active = true;
    const load = async () => {
      setState('loading'); setLoadError('');
      try {
        if (token) throw new Error('This legacy evaluation link is no longer supported. Open the session feedback link from ZapRoll.');
        const response = await fetchEvaluationWorkspaceForm(sessionId);
        const data = response.data as EvaluationTemplate;
        if (!active) return;
        if (!data.eventId || !data.sessionId || data.sessionId !== sessionId || (expectedEventId && data.eventId !== expectedEventId)) throw new Error('The evaluation form does not match this session URL.');
        if (data.open === false || data.is_active === false) { setState('closed'); return; }
        setTemplate(data); setState('ready');
      } catch (error: any) {
        if (!active) return;
        if (error.response?.status === 410) setState('closed');
        else { setLoadError(error.response?.data?.message || error.response?.data?.error || error.message || 'Unable to load the feedback form.'); setState('unavailable'); }
      }
    };
    void load();
    return () => { active = false; };
  }, [sessionId, expectedEventId, token]);

  const pages = template?.pages || [];
  const currentPage = pages[pageIndex];
  const currentQuestions = useMemo(() => (currentPage?.questions || []).filter(question => isVisible(question, values)), [currentPage, values]);
  const submit = async () => {
    if (!template || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) { setSubmitError('Enter a valid email address.'); return; }
    setSubmitBusy(true); setSubmitError('');
    try {
      const currentValues = methods.getValues();
      const visibleIds = new Set(pages.flatMap(page => (page.questions || []).filter(question => isVisible(question, currentValues)).flatMap(question => question.hasOther ? [question.id, `${question.id}_other`] : [question.id])));
      const answers = Object.fromEntries(Object.entries(currentValues).filter(([key]) => visibleIds.has(key)));
      await submitEvaluationFeedback(template.eventId!, { session_id: template.sessionId!, email: email.trim(), answers });
      setResult('success');
    } catch (error: any) {
      const status = error.response?.status; const body = error.response?.data || {};
      if (status === 410) setState('closed');
      else if (status === 409) setResult('duplicate');
      else if (status === 400) { setSubmitError(body.message || 'Review the highlighted answers.'); Object.entries(body.fields || {}).forEach(([key, message]) => methods.setError(key, { type: 'server', message: String(message) })); }
      else if (status === 503) setSubmitError(body.message || 'The feedback service is temporarily unavailable.');
      else if (status === 404) setSubmitError(body.message || 'The feedback form or session was not found.');
      else setSubmitError(body.message || 'Feedback submission failed.');
    } finally { setSubmitBusy(false); }
  };
  const activeFieldIds = currentQuestions.flatMap(question => {
    const type = String(question.type).toLowerCase();
    if (type === 'header') return [];
    return [question.id];
  });
  const advance = async () => {
    if (!await methods.trigger(activeFieldIds)) return;
    if (pageIndex < pages.length - 1) { setPageIndex(index => index + 1); window.scrollTo({ top: 0, behavior: 'smooth' }); }
    else await submit();
  };

  if (state === 'loading') return <div className="glass-card mx-auto max-w-3xl p-6">Loading feedback form…</div>;
  if (state === 'closed') return <div role="status" className="glass-card mx-auto max-w-3xl p-6">This feedback form is closed.</div>;
  if (state === 'unavailable' || !template) return <div role="alert" className="glass-card mx-auto max-w-3xl p-6">{loadError || 'Feedback form is unavailable.'}</div>;
  if (result) return <div role="status" className="glass-card mx-auto max-w-3xl p-6"><h1 className="text-xl font-bold text-white">{result === 'duplicate' ? 'Feedback already submitted' : 'Feedback submitted'}</h1><p className="mt-2 text-app-text-secondary">{result === 'success' ? 'Thank you for sharing your feedback.' : 'An existing response is already recorded for this session.'}</p></div>;

  return <main className="glass-card mx-auto max-w-3xl overflow-hidden">
    <div className="border-b border-white/10 p-6 md:p-8"><p className="text-sm text-app-text-secondary">{template.eventName}</p><h1 className="text-2xl font-bold text-white">{template.title || 'Session feedback'}</h1>{template.sessionTitle && <p className="mt-1 text-app-text-secondary">{template.sessionTitle}</p>}{template.description && <p className="mt-3 text-sm text-app-text-secondary">{template.description}</p>}</div>
    <div className="space-y-3 p-6 md:p-8"><label className="block space-y-1 text-sm text-white">Email address *<input type="email" autoComplete="email" value={email} onChange={event => setEmail(event.target.value)} className="w-full glass-input px-3.5 py-2.5" /></label><FormProvider {...methods}><div className="space-y-6">{currentPage?.title && <h2 className="text-lg font-semibold text-white">{currentPage.title}</h2>}{currentPage?.description && <p className="text-sm text-app-text-secondary">{currentPage.description}</p>}{pages.length > 1 && <p className="text-xs text-app-text-muted">{pageIndex + 1} / {pages.length}</p>}{currentQuestions.map(question => <div key={question.id}><DynamicQuestionRenderer question={question as any} />{(methods.formState.errors as any)[question.id] && <p role="alert" className="mt-1 text-xs text-app-danger">{String((methods.formState.errors as any)[question.id]?.message || 'Check this response.')}</p>}</div>)}{submitError && <p role="alert" className="text-sm text-app-danger">{submitError}</p>}<div className="flex justify-between gap-3">{pageIndex > 0 ? <button type="button" onClick={() => setPageIndex(index => index - 1)} className="rounded border border-white/15 px-4 py-2 text-sm text-white">Back</button> : <span />}<LoadingButton type="button" isLoading={submitBusy} onClick={advance} loadingText="Submitting…">{pageIndex < pages.length - 1 ? 'Next' : 'Submit feedback'}</LoadingButton></div></div></FormProvider></div>
  </main>;
};

export default EvaluationPage;
