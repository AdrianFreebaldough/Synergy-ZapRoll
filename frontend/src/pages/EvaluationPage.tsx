import React, { useEffect, useMemo, useState } from 'react';
import { FormProvider, useForm } from 'react-hook-form';
import { useParams, useSearchParams } from 'react-router-dom';
import { EvaluationTemplate, EvalQuestion } from '../types/survey';
import { fetchEvaluationWorkspaceForm, submitEvaluationFeedback } from '../services/eventWorkspaceService';
import DynamicQuestionRenderer from '../components/forms/DynamicQuestionRenderer';
import LoadingButton from '../components/ui/LoadingButton';
import PublicStatusCard from '../components/ui/PublicStatusCard';
import { isEmptyFormAnswer } from '../utils/dynamicForm';
import { clearCheckInReceipt, readCheckInReceipt } from '../utils/checkInReceiptStorage';

type Answers = Record<string, any>;
type PageState = 'loading' | 'ready' | 'not-yet-open' | 'closed' | 'unavailable';
const isVisible = (question: EvalQuestion, values: Answers) => {
  const showIf = (question as any).showIf ?? (question as any).show_if;
  const showValue = showIf ? values[String(showIf.questionId ?? showIf.question_id ?? '')] : undefined;
  const expected = showIf?.equals ?? showIf?.value;
  if (showIf && (Array.isArray(showValue)
    ? !showValue.some(value => String(value) === String(expected))
    : String(showValue ?? '') !== String(expected ?? ''))) return false;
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
        if (token) throw Object.assign(new Error('Invalid link'), { status: 404 });
        const response = await fetchEvaluationWorkspaceForm(sessionId);
        const data = response.data as EvaluationTemplate;
        if (!active) return;
        if (!data.eventId || !data.sessionId || data.sessionId !== sessionId || (expectedEventId && data.eventId !== expectedEventId)) throw Object.assign(new Error('Invalid link'), { status: 404 });
        setTemplate(data); setState('ready');
      } catch (error: any) {
        if (!active) return;
        if (error.response?.status === 425) setState('not-yet-open');
        else if (error.response?.status === 410) setState('closed');
        else { setLoadError(error.response?.status === 404 || error.status === 404
          ? 'This feedback link is invalid or the form is no longer available. Please verify the link or contact the event organizers.'
          : 'We could not load the feedback form right now. Please try again or contact the event organizers.'); setState('unavailable'); }
      }
    };
    void load();
    return () => { active = false; };
  }, [sessionId, expectedEventId, token]);

  const pages = template?.pages || [];
  const currentPage = pages[pageIndex];
  const currentQuestions = useMemo(() => (currentPage?.questions || []).filter(question => isVisible(question, values)), [currentPage, values]);
  const submit = async () => {
    if (!template) return;
    setSubmitBusy(true); setSubmitError('');
    try {
      const currentValues = methods.getValues();
      const visibleIds = new Set(pages.flatMap(page => (page.questions || []).filter(question => isVisible(question, currentValues)).flatMap(question => question.hasOther ? [question.id, `${question.id}_other`] : [question.id])));
      const answers = Object.fromEntries(Object.entries(currentValues).filter(([key, value]) => visibleIds.has(key) && !isEmptyFormAnswer(value)));
      let checkinId: string | undefined;
      let receiptStudentNumber: string | undefined;
      try {
        const receipt = readCheckInReceipt(template.sessionId!);
        const receiptSessionId = String(receipt?.session_id ?? receipt?.schedule_id ?? template.sessionId);
        if (receiptSessionId === template.sessionId && typeof receipt?.checkin_id === 'string'
          && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(receipt.checkin_id)) {
          checkinId = receipt.checkin_id;
          receiptStudentNumber = String(receipt.student_number || '').trim() || undefined;
        }
      } catch { /* Dynamic identity questions can still identify the respondent. */ }
      const identityQuestionValue = (kind: 'email' | 'student_number') => {
        const question = pages.flatMap(page => page.questions || []).find(item => {
          const identity = String((item as any).respondent_identity ?? (item as any).respondentIdentity ?? (item as any).identity ?? '').toLowerCase();
          const key = `${item.id} ${item.label || ''}`.toLowerCase().replace(/[^a-z0-9]/g, '');
          return identity.replace(/[^a-z0-9]/g, '') === kind.replace(/_/g, '') || key.includes(kind.replace(/_/g, ''));
        });
        return question ? String(currentValues[question.id] || '').trim() : '';
      };
      const email = identityQuestionValue('email').toLowerCase();
      const studentNumber = identityQuestionValue('student_number') || receiptStudentNumber || '';
      await submitEvaluationFeedback(template.eventId!, { session_id: template.sessionId!, ...(checkinId ? { checkin_id: checkinId } : {}), ...(email ? { email } : {}), ...(studentNumber ? { student_number: studentNumber } : {}), answers });
      clearCheckInReceipt(template.sessionId!);
      setResult('success');
    } catch (error: any) {
      const status = error.response?.status; const body = error.response?.data || {};
      if (status === 425) setState('not-yet-open');
      else if (status === 410) setState('closed');
      else if (status === 409) setResult('duplicate');
      else if (status === 400) {
        const fields = body.fields && typeof body.fields === 'object' ? body.fields as Record<string, unknown> : {};
        const questionIds = new Set(pages.flatMap(page => (page.questions || []).map(question => question.id)));
        let firstInvalidPage = -1;
        for (const [key, message] of Object.entries(fields)) {
          // Validation keys can refer to a question, a grid row (question.row),
          // or its companion "Other" field. Attach the error to the visible question.
          const questionId = [...questionIds]
            .filter(id => key === id || key.startsWith(`${id}.`) || key === `${id}_other`)
            .sort((a, b) => b.length - a.length)[0];
          if (!questionId) continue;
          const pageForQuestion = pages.findIndex(page => page.questions?.some(question => question.id === questionId));
          if (pageForQuestion >= 0 && (firstInvalidPage < 0 || pageForQuestion < firstInvalidPage)) firstInvalidPage = pageForQuestion;
          methods.setError(questionId, { type: 'server', message: String(message) });
        }
        if (firstInvalidPage >= 0) {
          setPageIndex(firstInvalidPage);
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }
        setSubmitError(Object.keys(fields).length
          ? 'Some answers need attention. Review the highlighted questions and try again.'
          : String(body.message || 'Some answers need attention. Review your responses and try again.'));
      }
      else if (status === 403) setSubmitError(String(body.message || 'Feedback is available only to participants who checked in to this session. Open the evaluation link on your check-in device or contact the event organizers.'));
      else if (status === 503) setSubmitError('The feedback service is temporarily unavailable. Please try again shortly.');
      else if (status === 404) {
        const message = String(body.message || '');
        setSubmitError(/participant|registration|respondent/i.test(message)
          ? message
          : 'This feedback form or session is no longer available. Please confirm the link with the event organizers.');
      }
      else setSubmitError('We could not submit your feedback. Please try again or contact the event organizers.');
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

  if (state === 'loading') return <PublicStatusCard title="Loading Feedback Form" description="Please wait while we load the current session evaluation." tone="neutral" statusLabel="Loading" />;
  if (state === 'not-yet-open') return <PublicStatusCard title="Evaluation Has Not Opened Yet" description="This evaluation is not accepting responses yet. Please return when the evaluation window opens or contact the event organizers for the schedule." tone="warning" statusLabel="Not Yet Open" />;
  if (state === 'closed') return <PublicStatusCard title="Evaluation is Closed" description="This feedback form is no longer accepting responses. Please contact the event organizers if you need assistance." tone="warning" statusLabel="Closed" />;
  if (state === 'unavailable' || !template) return <PublicStatusCard title="Feedback Form Unavailable" description={loadError || 'This feedback form is unavailable. Please verify the link or contact the event organizers.'} tone="error" statusLabel="Unavailable" actionLabel="Try Again" onAction={() => window.location.reload()} />;
  if (result) return <PublicStatusCard title={result === 'duplicate' ? 'Feedback Already Submitted' : 'Feedback Submitted'} description={result === 'success' ? 'Thank you for sharing your feedback.' : 'A response has already been recorded for this session.'} tone={result === 'success' ? 'success' : 'info'} statusLabel={result === 'success' ? 'Complete' : 'Already Received'} />;

  return <main className="glass-card mx-auto max-w-3xl overflow-hidden">
    {template.title && <header className="border-b border-white/10 p-6 md:p-8"><h1 className="text-2xl font-bold text-white">{template.title}</h1></header>}
    <div className="space-y-3 p-6 md:p-8"><FormProvider {...methods}><div className="space-y-6">{currentPage?.title && <h2 className="text-lg font-semibold text-white">{currentPage.title}</h2>}{pages.length > 1 && <p className="text-xs text-app-text-muted">{pageIndex + 1} / {pages.length}</p>}{currentPage?.description && <p className="whitespace-pre-wrap text-sm text-app-text-secondary">{currentPage.description}</p>}{currentQuestions.map(question => <div key={question.id}><DynamicQuestionRenderer question={question as any} />{(methods.formState.errors as any)[question.id] && <p role="alert" className="mt-1 text-xs text-app-danger">{String((methods.formState.errors as any)[question.id]?.message || 'Check this response.')}</p>}</div>)}{submitError && <PublicStatusCard title="Unable to Submit Feedback" description={submitError} tone="error" statusLabel="Submission" />}{Object.keys(methods.formState.errors).length > 0 && submitError && <PublicStatusCard title="Review Your Answers" description="One or more responses need attention before the form can be submitted." tone="warning" statusLabel="Action Needed" /> }<div className="flex justify-between gap-3">{pageIndex > 0 ? <button type="button" onClick={() => setPageIndex(index => index - 1)} className="rounded border border-white/15 px-4 py-2 text-sm text-white">Back</button> : <span />}<LoadingButton type="button" isLoading={submitBusy} onClick={advance} loadingText="Submitting…">{pageIndex < pages.length - 1 ? 'Next' : 'Submit feedback'}</LoadingButton></div></div></FormProvider></div>
  </main>;
};

export default EvaluationPage;
