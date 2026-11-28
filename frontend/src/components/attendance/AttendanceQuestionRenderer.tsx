import React from 'react';
import { useFormContext, useWatch } from 'react-hook-form';
import EvalQuestionRenderer from '../survey/EvalQuestionRenderer';
import { AttendanceQuestion } from '../../types/eventWorkspace';
import { EvalQuestion } from '../../types/survey';

const optionEntry = (option: unknown) => {
  if (typeof option === 'string' || typeof option === 'number') return { value: String(option), label: String(option) };
  if (!option || typeof option !== 'object') return { value: '', label: '' };
  const item = option as Record<string, unknown>;
  const label = String(item.label ?? item.name ?? item.value ?? item.id ?? '');
  return { value: String(item.value ?? item.id ?? label), label };
};

const isOther = (value: unknown, options: Array<{ value: string; label: string }>) => {
  const values = Array.isArray(value) ? value.map(String) : [String(value ?? '')];
  return values.some(item => ['other', 'others'].includes(item.trim().toLowerCase()) ||
    options.some(option => ['other', 'others'].includes(option.label.trim().toLowerCase()) && (item === option.value || item === option.label)));
};

const AttendanceQuestionRenderer: React.FC<{ question: AttendanceQuestion }> = ({ question }) => {
  const { register, control, setValue, formState: { errors } } = useFormContext<Record<string, any>>();
  const current = useWatch({ control, name: question.id });
  const type = String(question.type || '').toLowerCase();
  const choices = (question.options || []).map(optionEntry).filter(option => option.value && option.label);
  if (question.hasOther && !choices.some(choice => ['other', 'others'].includes(choice.label.toLowerCase()))) choices.push({ value: 'other', label: 'Other' });
  const showOther = Boolean(question.hasOther && isOther(current, choices));
  const displayHeader = typeof question.header === 'string' ? question.header : question.label || '';

  if (type === 'header') {
    return <div className="space-y-1"><h3 className="text-lg font-semibold text-white">{displayHeader}</h3>{question.description && <p className="text-sm text-app-text-secondary">{question.description}</p>}</div>;
  }

  if (['display', 'privacy_notice', 'notice'].includes(type)) {
    return <aside className="space-y-2 rounded-lg border border-white/10 p-4 text-sm text-app-text-secondary" aria-label={displayHeader || 'Form information'}>
      {displayHeader && <h3 className="font-semibold text-white">{displayHeader}</h3>}
      {question.description && <p>{question.description}</p>}
      {typeof question.content === 'string' && <p className="whitespace-pre-wrap">{question.content}</p>}
    </aside>;
  }

  if (type === 'likert') {
    const statements = Array.isArray(question.statements) ? question.statements : [];
    const currentAnswers = current && typeof current === 'object' ? current : {};
    const scale = choices.length ? choices : ['1', '2', '3', '4', '5'].map(value => ({ value, label: value }));
    return <fieldset className="space-y-3"><legend className="text-sm font-semibold text-white">{question.label || ''}{question.required && ' *'}</legend>
      {question.description && <p className="text-sm text-app-text-secondary">{question.description}</p>}
      {statements.length ? statements.map((statement, index) => <label key={`${question.id}-${index}`} className="block space-y-1 text-sm text-app-text-secondary"><span>{statement}</span><select className="w-full glass-input px-3 py-2" value={currentAnswers[index] ?? ''} onChange={event => setValue(question.id, { ...currentAnswers, [index]: event.target.value }, { shouldValidate: true })}><option value="">Choose a response</option>{scale.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>) : <p className="text-sm text-app-text-muted">This Likert question has no statements to display.</p>}
    </fieldset>;
  }

  if (type === 'signature') {
    return <label className="block space-y-2 text-sm font-semibold text-white">{question.label || 'Signature'}{question.required && ' *'}<textarea className="w-full glass-input px-3.5 py-2.5 text-sm min-h-[80px]" placeholder="Type your full name as your signature" {...register(question.id, { required: question.required ? 'This field is required.' : false })} />{question.description && <span className="block font-normal text-app-text-secondary">{question.description}</span>}<span className="block text-xs font-normal text-app-text-muted">Typed signature fallback.</span></label>;
  }

  if (type === 'privacy') {
    return <label className="flex items-start gap-3 rounded-xl border border-white/10 p-4 text-sm text-app-text-secondary"><input type="checkbox" className="mt-1" {...register(question.id, { required: question.required ? 'This acknowledgement is required.' : false })} /><span><span className="font-semibold text-white">{displayHeader || 'Privacy acknowledgement'}{question.required && ' *'}</span>{question.description && <span className="mt-1 block">{question.description}</span>}{typeof question.content === 'string' && <span className="mt-1 block whitespace-pre-wrap">{question.content}</span>}</span></label>;
  }

  if (['radio', 'choice', 'dropdown', 'select', 'checkbox'].includes(type) && choices.some(choice => choice.value !== choice.label)) {
    const required = question.required ? 'This field is required.' : false;
    const control = ['radio', 'choice'].includes(type)
      ? <div className="space-y-2">{choices.map(choice => <label key={choice.value} className="flex items-center gap-2 text-sm text-app-text-secondary"><input type="radio" value={choice.value} {...register(question.id, { required })} />{choice.label}</label>)}</div>
      : type === 'checkbox'
        ? <div className="space-y-2">{choices.map(choice => <label key={choice.value} className="flex items-center gap-2 text-sm text-app-text-secondary"><input type="checkbox" value={choice.value} {...register(question.id, { required })} />{choice.label}</label>)}</div>
        : <select className="w-full glass-input px-3.5 py-2.5" defaultValue="" {...register(question.id, { required })}><option value="">Select an option</option>{choices.map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}</select>;
    return <div className="space-y-2"><label className="block text-sm font-semibold text-white">{question.label || ''}{question.required && ' *'}</label>{question.description && <p className="text-sm text-app-text-secondary">{question.description}</p>}{control}{showOther && <label className="block space-y-1 text-sm text-app-text-secondary">Please specify<input className="w-full glass-input px-3.5 py-2.5 text-sm" {...register(`${question.id}_other`, { required: 'Please specify the other option.' })} /></label>}</div>;
  }

  if (['text', 'short_text', 'paragraph', 'radio', 'choice', 'checkbox', 'dropdown', 'rating'].includes(type)) {
    const normalized: EvalQuestion = {
      id: question.id,
      label: question.label || '',
      type: type as EvalQuestion['type'],
      required: Boolean(question.required),
      description: question.description,
      subtype: question.subtype,
      options: choices.map(choice => choice.label),
      statements: Array.isArray(question.statements) ? question.statements : [],
      likertScaleType: question.likertScaleType,
      hasOther: question.hasOther,
    };
    return <div className="space-y-2"><EvalQuestionRenderer question={normalized} />
      {showOther && <label className="block space-y-1 text-sm text-app-text-secondary">Please specify<input className="w-full glass-input px-3.5 py-2.5 text-sm" {...register(`${question.id}_other`, { required: 'Please specify the other option.' })} /></label>}
    </div>;
  }

  return <label className="block space-y-2 text-sm font-semibold text-white">{question.label || 'Additional question'}{question.required && ' *'}<textarea className="w-full glass-input px-3.5 py-2.5 text-sm min-h-[80px]" {...register(question.id, { required: question.required ? 'This field is required.' : false })} />{question.description && <span className="block font-normal text-app-text-secondary">{question.description}</span>}<span className="block text-xs font-normal text-app-text-muted">This question type is using the text response fallback.</span>{errors[question.id] && <span role="alert" className="block text-xs text-app-danger">This field is required.</span>}</label>;
};

export default AttendanceQuestionRenderer;
