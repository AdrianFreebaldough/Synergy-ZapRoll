import React, { useEffect } from 'react';
import { useFormContext, useWatch } from 'react-hook-form';
import { AttendanceQuestion } from '../../types/eventWorkspace';

const optionsFor = (options: unknown[] = []) => options.map(option => {
  if (typeof option === 'string' || typeof option === 'number') return { value: String(option), label: String(option) };
  if (!option || typeof option !== 'object') return { value: '', label: '' };
  const item = option as Record<string, unknown>;
  const label = String(item.label ?? item.name ?? item.value ?? item.id ?? '');
  return { value: String(item.value ?? item.id ?? label), label };
}).filter(option => option.value && option.label);

const AttendanceQuestionRenderer: React.FC<{ question: AttendanceQuestion }> = ({ question }) => {
  const { register, control, setValue } = useFormContext<Record<string, any>>();
  const value = useWatch({ control, name: question.id });
  const allValues = useWatch({ control }) || {};
  const rawType = String(question.type ?? (question as any).question_type ?? (question as any).questionType ?? (question as any).inputType ?? (question as any).input_type ?? (question as any).field_type ?? '').trim().toLowerCase();
  const typeAliases: Record<string, string> = {
    short_answer: 'short_text', textarea: 'paragraph', long_answer: 'paragraph', long_text: 'paragraph',
    single_choice: 'choice', select_one: 'choice', multiple_choice: 'choice', select: 'dropdown',
    multi_select: 'checkbox', select_multiple: 'checkbox', likert_scale: 'likert', rating_scale: 'rating',
    section_header: 'header', privacy_notice: 'display',
  };
  const type = typeAliases[rawType] || rawType || 'unsupported';
  const options = optionsFor(question.options as unknown[] | undefined);
  if (question.hasOther && !options.some(option => ['other', 'others'].includes(option.label.toLowerCase()) || ['other', 'others'].includes(option.value.toLowerCase()))) options.push({ value: 'other', label: 'Other' });
  const rules = { required: question.required ? 'This field is required.' : false };
  const label = question.label || '';
  const showIf = (question as any).showIf ?? (question as any).show_if;
  const conditionMet = !showIf || allValues[String(showIf.questionId ?? showIf.question_id ?? '')] === (showIf.equals ?? showIf.value);
  useEffect(() => {
    if (!conditionMet && value !== undefined) setValue(question.id, undefined, { shouldValidate: true });
  }, [conditionMet, question.id, setValue, value]);
  if (!conditionMet) return null;

  if (type === 'header') return <div className="space-y-1">{label && <h3 className="text-lg font-semibold text-white whitespace-pre-wrap">{label}</h3>}{question.description && <p className="whitespace-pre-wrap text-sm text-app-text-secondary">{question.description}</p>}</div>;
  if (['display', 'privacy_notice', 'notice'].includes(type)) return <aside className="space-y-2 rounded-lg border border-white/10 p-4 text-sm text-app-text-secondary">{label && <h3 className="font-semibold text-white whitespace-pre-wrap">{label}</h3>}{question.description && <p className="whitespace-pre-wrap">{question.description}</p>}{typeof question.content === 'string' && <p className="whitespace-pre-wrap">{question.content}</p>}</aside>;

  if (['text', 'short_text', 'short_answer', 'email', 'number', 'long_text', 'paragraph', 'signature'].includes(type)) {
    const long = ['long_text', 'paragraph'].includes(type) || (type === 'text' && ['long', 'paragraph'].includes(String(question.subtype || '').toLowerCase()));
    const inputType = type === 'email' || (type === 'text' && String(question.subtype).toLowerCase() === 'email') ? 'email' : 'text';
    return <label className="block space-y-2 text-sm font-semibold text-white">{label}{question.required && ' *'}{question.description && <span className="block whitespace-pre-wrap text-xs font-normal text-app-text-secondary">{question.description}</span>}{long ? <textarea className="w-full glass-input px-3.5 py-2.5 text-sm min-h-[90px]" {...register(question.id, rules)} /> : <input type={inputType} inputMode={type === 'number' || (type === 'text' && String(question.subtype).toLowerCase() === 'number') ? 'numeric' : undefined} className="w-full glass-input px-3.5 py-2.5 text-sm" {...register(question.id, rules)} />}</label>;
  }

  if (['radio', 'choice', 'multiple_choice', 'dropdown', 'select', 'checkbox'].includes(type)) {
    const showOther = Boolean(question.hasOther && (String(value || '').toLowerCase() === 'other' || (Array.isArray(value) && value.some(item => String(item).toLowerCase() === 'other'))));
    return <fieldset className="space-y-2"><legend className="text-sm font-semibold text-white">{label}{question.required && ' *'}</legend>{question.description && <p className="whitespace-pre-wrap text-sm text-app-text-secondary">{question.description}</p>}{['radio', 'choice', 'multiple_choice'].includes(type) ? <div className="space-y-2">{options.map(option => <label key={option.value} className="flex items-center gap-2 text-sm text-app-text-secondary"><input type="radio" value={option.value} {...register(question.id, rules)} />{option.label}</label>)}</div> : type === 'checkbox' ? <div className="space-y-2">{options.map(option => <label key={option.value} className="flex items-center gap-2 text-sm text-app-text-secondary"><input type="checkbox" value={option.value} {...register(question.id, rules)} />{option.label}</label>)}</div> : <select className="w-full glass-input px-3.5 py-2.5" defaultValue="" {...register(question.id, rules)}><option value="" />{options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select>}{question.hasOther && options.some(option => option.value.toLowerCase() === 'other' || option.label.toLowerCase() === 'other') && showOther && <input aria-label={label} className="w-full glass-input px-3.5 py-2.5" {...register(`${question.id}_other`, { required: true })} />}</fieldset>;
  }

  if (type === 'rating' || type === 'linear_scale') {
    const choices = options.length ? options : (() => {
      const min = Number((question as any).min ?? (question as any).config?.scale_start);
      const max = Number((question as any).max ?? (question as any).config?.scale_end);
      if (!Number.isInteger(min) || !Number.isInteger(max) || max < min || max - min > 20) return [];
      return Array.from({ length: max - min + 1 }, (_, index) => ({ value: String(min + index), label: String(min + index) }));
    })();
    return <fieldset className="space-y-2"><legend className="text-sm font-semibold text-white">{label}{question.required && ' *'}</legend>{question.description && <p className="text-sm text-app-text-secondary">{question.description}</p>}{choices.map(option => <label key={option.value} className="mr-4 inline-flex items-center gap-2 text-sm text-app-text-secondary"><input type="radio" value={option.value} {...register(question.id, rules)} />{option.label}</label>)}</fieldset>;
  }

  if (type === 'likert') {
    const statements = Array.isArray(question.statements) ? question.statements : [];
    const selected = value && typeof value === 'object' ? value as Record<string, unknown> : {};
    return <fieldset className="space-y-3"><legend className="text-sm font-semibold text-white">{label}{question.required && ' *'}</legend>{question.description && <p className="text-sm text-app-text-secondary">{question.description}</p>}{statements.map((statement, index) => <label key={`${question.id}-${index}`} className="block space-y-1 text-sm text-app-text-secondary">{statement}<select className="w-full glass-input px-3 py-2" value={String(selected[String(index)] ?? '')} onChange={event => setValue(question.id, { ...selected, [String(index)]: event.target.value }, { shouldValidate: true })}><option value="" />{options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>)}</fieldset>;
  }

  if (type === 'privacy') {
    return <fieldset className="space-y-2"><legend className="text-sm font-semibold text-white">{label}{question.required && ' *'}</legend>{question.description && <p className="whitespace-pre-wrap text-sm text-app-text-secondary">{question.description}</p>}{typeof question.content === 'string' && <p className="whitespace-pre-wrap text-sm text-app-text-secondary">{question.content}</p>}{options.length ? options.map(option => <label key={option.value} className="flex items-center gap-2 text-sm text-app-text-secondary"><input type="radio" value={option.value} {...register(question.id, rules)} />{option.label}</label>) : <input type="checkbox" aria-label={label} {...register(question.id, rules)} />}</fieldset>;
  }

  if (type === 'date' || type === 'time') return <label className="block space-y-2 text-sm font-semibold text-white">{label}{question.required && ' *'}<input type={type} className="w-full glass-input px-3.5 py-2.5" {...register(question.id, rules)} />{question.description && <span className="block text-xs font-normal text-app-text-secondary">{question.description}</span>}</label>;

  return <div role="alert" className="rounded border border-app-danger/30 p-3 text-xs text-app-danger">{label || question.id}: unsupported question type “{question.type}”.</div>;
};

export default AttendanceQuestionRenderer;
