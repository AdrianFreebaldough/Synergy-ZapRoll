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

const DynamicQuestionRenderer: React.FC<{ question: AttendanceQuestion }> = ({ question }) => {
  const { register, control, setValue } = useFormContext<Record<string, any>>();
  const value = useWatch({ control, name: question.id });
  const allValues = useWatch({ control }) || {};
  const rawType = String(question.type ?? (question as any).question_type ?? (question as any).questionType ?? (question as any).inputType ?? (question as any).input_type ?? (question as any).field_type ?? '').trim().toLowerCase().replace(/[ -]/g, '_');
  const typeAliases: Record<string, string> = {
    short_answer: 'text', short_text: 'text', textarea: 'textarea', paragraph: 'textarea', long_answer: 'textarea', long_text: 'textarea',
    single_choice: 'radio', choice: 'radio', multiple_choice: 'checkbox', select_one: 'radio', select: 'select', dropdown: 'select',
    multi_select: 'checkbox', select_multiple: 'checkbox', likert_scale: 'likert', rating_scale: 'rating',
    grid_multiple: 'grid_multiple_choice', multiple_choice_grid: 'grid_multiple_choice', checkbox_grid: 'grid_checkbox',
    section_header: 'header', privacy_notice: 'display',
  };
  const type = typeAliases[rawType] || rawType || 'text';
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
    const scale = (question as any).likertScaleType ?? (question as any).likert_scale_type ?? (question as any).config?.likertScaleType;
    const likertOptions = options.length ? options : Array.isArray(scale)
      ? optionsFor(scale)
      : typeof scale === 'string' && /[,|;]/.test(scale)
        ? optionsFor(scale.split(/[,|;]/).map(item => item.trim()).filter(Boolean))
        : (() => { const min = Number((question as any).config?.scale_start ?? (question as any).min ?? 1); const max = Number((question as any).config?.scale_end ?? (question as any).max ?? 5); return Number.isInteger(min) && Number.isInteger(max) && max >= min && max - min <= 20 ? Array.from({ length: max - min + 1 }, (_, i) => ({ value: String(min + i), label: String(min + i) })) : []; })();
    return <fieldset className="space-y-3"><legend className="text-sm font-semibold text-white">{label}{question.required && ' *'}</legend>{question.description && <p className="text-sm text-app-text-secondary">{question.description}</p>}{statements.map((statement, index) => <label key={`${question.id}-${index}`} className="block space-y-1 text-sm text-app-text-secondary">{typeof statement === 'object' ? String((statement as any)?.label ?? (statement as any)?.title ?? '') : statement}<select className="w-full glass-input px-3 py-2" value={String(selected[String(index)] ?? '')} onChange={event => setValue(question.id, { ...selected, [String(index)]: event.target.value }, { shouldValidate: true })}><option value="" />{likertOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>)}</fieldset>;
  }

  if (type === 'grid_multiple_choice' || type === 'grid_checkbox') {
    const rows = (question as any).config?.rows ?? (question as any).rows ?? question.statements ?? [];
    const columns = optionsFor((question as any).config?.cols ?? (question as any).columns ?? question.options as unknown[] ?? []);
    const rowValues = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
    const rowId = (row: any, index: number) => String(row?.id ?? row?.value ?? row?.label ?? row ?? `row_${index + 1}`);
    const setRow = (key: string, next: unknown) => setValue(question.id, { ...rowValues, [key]: next }, { shouldValidate: true });
    return <fieldset className="space-y-3"><legend className="text-sm font-semibold text-white">{label}{question.required && ' *'}</legend>{question.description && <p className="text-sm text-app-text-secondary">{question.description}</p>}<div className="space-y-4">{rows.map((row: any, index: number) => { const key = rowId(row, index); const rowLabel = String(row?.label ?? row?.title ?? row); const chosen = rowValues[key]; return <fieldset key={key} className="rounded-lg border border-white/10 p-3"><legend className="px-1 text-sm text-white">{rowLabel}</legend><div className="flex flex-wrap gap-x-4 gap-y-2">{columns.map(option => <label key={option.value} className="inline-flex items-center gap-2 text-sm text-app-text-secondary"><input type={type === 'grid_checkbox' ? 'checkbox' : 'radio'} name={`${question.id}.${key}`} checked={type === 'grid_checkbox' ? Array.isArray(chosen) && chosen.map(String).includes(option.value) : String(chosen ?? '') === option.value} onChange={event => { if (type === 'grid_checkbox') { const current = Array.isArray(chosen) ? chosen.map(String) : []; setRow(key, event.target.checked ? [...current, option.value] : current.filter(item => item !== option.value)); } else setRow(key, option.value); }} />{option.label}</label>)}</div></fieldset>; })}</div></fieldset>;
  }

  if (type === 'privacy') {
    return <fieldset className="space-y-2"><legend className="text-sm font-semibold text-white">{label}{question.required && ' *'}</legend>{question.description && <p className="whitespace-pre-wrap text-sm text-app-text-secondary">{question.description}</p>}{typeof question.content === 'string' && <p className="whitespace-pre-wrap text-sm text-app-text-secondary">{question.content}</p>}{options.length ? options.map(option => <label key={option.value} className="flex items-center gap-2 text-sm text-app-text-secondary"><input type="radio" value={option.value} {...register(question.id, rules)} />{option.label}</label>) : <input type="checkbox" aria-label={label} {...register(question.id, rules)} />}</fieldset>;
  }

  if (type === 'date' || type === 'time') return <label className="block space-y-2 text-sm font-semibold text-white">{label}{question.required && ' *'}<input type={type} className="w-full glass-input px-3.5 py-2.5" {...register(question.id, rules)} />{question.description && <span className="block text-xs font-normal text-app-text-secondary">{question.description}</span>}</label>;

  return <div role="alert" className="rounded border border-app-danger/30 p-3 text-xs text-app-danger">{label || question.id}: unsupported question type “{question.type}”.</div>;
};

export default DynamicQuestionRenderer;
