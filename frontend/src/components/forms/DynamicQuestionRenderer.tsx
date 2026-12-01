import React, { useEffect } from 'react';
import { useFormContext, useWatch } from 'react-hook-form';
import { AttendanceQuestion } from '../../types/eventWorkspace';
import { isParticipantNameQuestion, normalizeParticipantName } from '../../utils/participantNames';
import { isNotAttendingOption } from '../../utils/dynamicForm';

const optionsFor = (options: unknown[] = []) => options.map(option => {
  if (typeof option === 'string' || typeof option === 'number') return { value: String(option), label: String(option) };
  if (!option || typeof option !== 'object') return { value: '', label: '' };
  const item = option as Record<string, unknown>;
  const label = String(item.label ?? item.name ?? item.title ?? item.value ?? item.id ?? item.session_id ?? '');
  return { value: String(item.session_id ?? item.sessionId ?? item.value ?? item.id ?? label), label };
}).filter(option => option.value && option.label);

const questionIdentity = (question: AttendanceQuestion) => String([
  question.id, (question as any).field, (question as any).name, question.label,
  question.type, question.subtype, (question as any).input_type, (question as any).inputType,
].filter(Boolean).join(' ')).toLowerCase().replace(/[\s-]+/g, '_');

const templatePattern = (question: AttendanceQuestion) => {
  const raw = (question as any).pattern ?? (question as any).validation?.pattern ?? (question as any).config?.pattern;
  const source = typeof raw === 'string' ? raw : raw && typeof raw === 'object' ? raw.value ?? raw.regex : undefined;
  if (typeof source !== 'string' || !source) return undefined;
  try { return new RegExp(source); } catch { return undefined; }
};

const conditionQuestionIds = (condition: any): string[] => {
  if (!condition || typeof condition !== 'object') return [];
  if (Array.isArray(condition.all)) return condition.all.flatMap(conditionQuestionIds);
  if (Array.isArray(condition.any)) return condition.any.flatMap(conditionQuestionIds);
  const id = String(condition.questionId ?? condition.question_id ?? '');
  return id ? [id] : [];
};

const DynamicQuestionRenderer: React.FC<{ question: AttendanceQuestion }> = ({ question }) => {
  const { register, control, setValue, clearErrors, formState: { errors } } = useFormContext<Record<string, any>>();
  const value = useWatch({ control, name: question.id });
  const rawType = String(question.type ?? (question as any).question_type ?? (question as any).questionType ?? (question as any).inputType ?? (question as any).input_type ?? (question as any).field_type ?? '').trim().toLowerCase().replace(/[ -]/g, '_');
  const typeAliases: Record<string, string> = {
    short_answer: 'text', short_text: 'text', textarea: 'paragraph', paragraph: 'paragraph', long_answer: 'paragraph', long_text: 'paragraph',
    single_choice: 'radio', choice: 'radio', multiple_choice: 'checkbox', select_one: 'radio', select: 'select', dropdown: 'select',
    multi_select: 'checkbox', select_multiple: 'checkbox', likert_scale: 'likert', rating_scale: 'rating',
    grid_multiple: 'grid_multiple_choice', multiple_choice_grid: 'grid_multiple_choice', checkbox_grid: 'grid_checkbox',
    section_header: 'header', privacy_notice: 'display', tel: 'text', phone: 'text', mobile: 'text', telephone: 'text',
  };
  const type = typeAliases[rawType] || rawType || 'text';
  const allowMultiple = type === 'checkbox' || Boolean((question as any).allowMultiple ?? (question as any).allow_multiple);
  const options = optionsFor(question.options as unknown[] | undefined);
  const matrixRows = (question as any).statements ?? (question as any).rows ?? (question as any).items ?? (question as any).subQuestions ?? (question as any).sub_questions;
  const isTemplateMatrix = Array.isArray(matrixRows) && matrixRows.length > 0 && options.length > 1
    && ['likert', 'choice', 'radio', 'scale', 'matrix', 'rating_grid', 'likert_grid'].includes(type);
  if (question.hasOther && !options.some(option => ['other', 'others'].includes(option.label.toLowerCase()) || ['other', 'others'].includes(option.value.toLowerCase()))) options.push({ value: 'other', label: 'Other' });
  const identity = questionIdentity(question);
  const isPhone = /(?:^|_)(?:contact_number|mobile(?:_number)?|phone(?:_number)?|telephone|tel)(?:$|_)/.test(identity)
    || /(?:^|\s)(?:tel|phone|mobile|telephone)(?:$|\s)/.test(identity);
  const isStudentNumber = /student.?number|student.?id/.test(identity);
  const isNameField = isParticipantNameQuestion(question);
  const isRequired = question.required === true;
  const isSessionPicker = /^day_[123]_session_id$/i.test(String(question.id || ''));
  const isEmail = type === 'email' || /email/.test(identity);
  const pattern = templatePattern(question);
  const minLength = Number((question as any).minLength ?? (question as any).min_length ?? (question as any).validation?.minLength ?? (question as any).config?.minLength);
  const maxLength = Number((question as any).maxLength ?? (question as any).max_length ?? (question as any).validation?.maxLength ?? (question as any).config?.maxLength);
  const rules = {
    required: isRequired ? 'This field is required.' : false,
    validate: (raw: unknown) => {
      const empty = raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim()) || (Array.isArray(raw) && raw.length === 0);
      if (empty) return isRequired ? 'This field is required.' : true;
      const text = String(raw).trim();
      if (isStudentNumber && /^(?:na|n\/a)$/i.test(text)) return true;
      if (isPhone && !/^\d{11}$/.test(text)) return 'Enter an 11-digit contact number.';
      if (isEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) return 'Enter a valid email address.';
      if (Number.isFinite(minLength) && minLength > 0 && text.length < minLength) return `Enter at least ${minLength} characters.`;
      if (Number.isFinite(maxLength) && maxLength > 0 && text.length > maxLength) return `Enter no more than ${maxLength} characters.`;
      if (pattern && !pattern.test(text)) {
        const configuredMessage = (question as any).pattern?.message ?? (question as any).validation?.message;
        return typeof configuredMessage === 'string' ? configuredMessage : 'Enter a value in the required format.';
      }
      return true;
    },
  };
  const fieldError = (errors as any)[question.id]?.message as string | undefined;
  const label = question.label || '';
  const showIf = (question as any).showIf ?? (question as any).show_if;
  const conditionIds = React.useMemo(() => conditionQuestionIds(showIf), [showIf]);
  const watchedConditions = useWatch({ control, name: conditionIds.length ? conditionIds : ['__no_condition_question'] });
  const matchesCondition = (condition: any): boolean => {
    if (!condition) return true;
    if (Array.isArray(condition.all)) return condition.all.every(matchesCondition);
    if (Array.isArray(condition.any)) return condition.any.some(matchesCondition);
    const index = conditionIds.indexOf(String(condition.questionId ?? condition.question_id ?? ''));
    const actual = Array.isArray(watchedConditions) ? watchedConditions[index] : watchedConditions;
    const expected = condition.equals ?? condition.value;
    return Array.isArray(actual) ? actual.some(item => String(item) === String(expected)) : String(actual ?? '') === String(expected ?? '');
  };
  const conditionMet = matchesCondition(showIf);
  useEffect(() => {
    if (showIf && !conditionMet) {
      if (value !== undefined && value !== null && value !== '' && !(Array.isArray(value) && value.length === 0)) {
        setValue(question.id, allowMultiple ? [] : '', { shouldDirty: true, shouldValidate: false });
      }
      clearErrors(question.id);
    }
  }, [allowMultiple, clearErrors, conditionMet, question.id, setValue, showIf, value]);
  if (!conditionMet) return null;

  if (type === 'header') return <div className="space-y-1">{label && <h3 className="text-lg font-semibold text-white whitespace-pre-wrap">{label}</h3>}{question.description && <p className="whitespace-pre-wrap text-sm text-app-text-secondary">{question.description}</p>}</div>;
  if (['display', 'privacy_notice', 'notice'].includes(type)) return <aside className="space-y-2 rounded-lg border border-white/10 p-4 text-sm text-app-text-secondary">{label && <h3 className="font-semibold text-white whitespace-pre-wrap">{label}</h3>}{question.description && <p className="whitespace-pre-wrap">{question.description}</p>}{typeof question.content === 'string' && <p className="whitespace-pre-wrap">{question.content}</p>}</aside>;

  if (['text', 'short_text', 'short_answer', 'email', 'number', 'long_text', 'paragraph', 'signature'].includes(type)) {
    const long = ['long_text', 'paragraph'].includes(type) || (type === 'text' && ['long', 'paragraph'].includes(String(question.subtype || '').toLowerCase()));
    const inputType = isEmail ? 'email' : 'text';
    const registration = register(question.id, rules);
    return <label className="block space-y-2 text-sm font-semibold text-white">{label}{isRequired && ' *'}{question.description && <span className="block whitespace-pre-wrap text-xs font-normal text-app-text-secondary">{question.description}</span>}{long ? <textarea aria-invalid={Boolean(fieldError)} maxLength={Number.isFinite(maxLength) && maxLength > 0 ? maxLength : undefined} className="w-full glass-input px-3.5 py-2.5 text-sm min-h-[90px]" {...registration} onChange={event => {
      if (isNameField) event.currentTarget.value = event.currentTarget.value.toUpperCase();
      void registration.onChange(event);
    }} onBlur={event => {
      void registration.onBlur(event);
      if (isNameField) {
        const normalized = normalizeParticipantName(event.currentTarget.value);
        event.currentTarget.value = normalized;
        setValue(question.id, normalized, { shouldDirty: true, shouldValidate: true });
      }
    }} /> : <input type={inputType} inputMode={isPhone ? 'numeric' : isStudentNumber ? 'text' : type === 'number' ? 'decimal' : undefined} maxLength={isPhone ? 11 : isStudentNumber ? 7 : Number.isFinite(maxLength) && maxLength > 0 ? maxLength : undefined} aria-invalid={Boolean(fieldError)} className="w-full glass-input px-3.5 py-2.5 text-sm" {...registration} onChange={event => {
      if (isNameField) {
        event.currentTarget.value = event.currentTarget.value.toUpperCase();
      } else if (isPhone) {
        const digits = event.currentTarget.value.replace(/\D/g, '').slice(0, 11);
        event.currentTarget.value = digits;
      } else if (isStudentNumber) {
        const rawValue = event.currentTarget.value;
        const trimmedValue = rawValue.trim();
        if (/^\d/.test(trimmedValue)) {
          const prefix = trimmedValue.slice(0, 2);
          const remainder = trimmedValue.slice(2);
          const formattedValue = trimmedValue.includes('-')
            ? `${prefix}${remainder.replace(/^-{2,}/, '-')}`
            : remainder ? `${prefix}-${remainder}` : trimmedValue;
          event.currentTarget.value = formattedValue.slice(0, 7);
        } else {
          event.currentTarget.value = rawValue.slice(0, 7);
        }
      }
      void registration.onChange(event);
    }} onBlur={event => {
      void registration.onBlur(event);
      if (isNameField) {
        const normalized = normalizeParticipantName(event.currentTarget.value);
        event.currentTarget.value = normalized;
        setValue(question.id, normalized, { shouldDirty: true, shouldValidate: true });
      }
    }} />}{fieldError && <span role="alert" className="block text-xs font-normal text-app-danger">{fieldError}</span>}</label>;
  }

  if (['radio', 'choice', 'multiple_choice', 'dropdown', 'select', 'checkbox'].includes(type)) {
    const selectedValues = (Array.isArray(value) ? value : [value]).map(item => String(item ?? '').toLowerCase());
    const showOther = Boolean(question.hasOther && (selectedValues.some(item => item === 'other')
      || options.some(option => selectedValues.includes(option.value.toLowerCase()) && ['other', 'others'].includes(option.label.toLowerCase()))));
    const clearOptionalChoice = () => setValue(question.id, allowMultiple ? [] : '', { shouldDirty: true, shouldTouch: true, shouldValidate: true });
    const choiceRegistration = register(question.id, rules);
    const chooseOption = (option: { value: string; label: string }) => {
      const nextValue = isSessionPicker && isNotAttendingOption(option.label) ? '' : option.value;
      setValue(question.id, nextValue, { shouldDirty: true, shouldTouch: true, shouldValidate: true });
    };
    return <fieldset className="space-y-2"><legend className="text-sm font-semibold text-white">{label}{isRequired && ' *'}</legend>{question.description && <p className="whitespace-pre-wrap text-sm text-app-text-secondary">{question.description}</p>}{allowMultiple ? <div className="space-y-2">{options.map(option => <label key={option.value} className="flex items-center gap-2 text-sm text-app-text-secondary"><input type="checkbox" value={option.value} {...register(question.id, rules)} />{option.label}</label>)}</div> : ['radio', 'choice', 'multiple_choice'].includes(type) ? <div className="space-y-2">{options.map(option => <label key={option.value} className="flex items-center gap-2 text-sm text-app-text-secondary"><input type="radio" name={choiceRegistration.name} ref={choiceRegistration.ref} value={option.value} checked={String(value ?? '') === option.value} onBlur={choiceRegistration.onBlur} onChange={() => chooseOption(option)} onClick={event => { if (!isRequired && String(value ?? '') === option.value) { event.preventDefault(); clearOptionalChoice(); } }} />{option.label}</label>)}</div> : <select aria-invalid={Boolean(fieldError)} className="w-full glass-input px-3.5 py-2.5" value={String(value ?? '')} name={choiceRegistration.name} ref={choiceRegistration.ref} onBlur={choiceRegistration.onBlur} onChange={event => { const option = options.find(item => item.value === event.currentTarget.value); if (!event.currentTarget.value) clearOptionalChoice(); else if (option) chooseOption(option); }}><option value="" />{options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select>}{!isRequired && !allowMultiple && String(value ?? '') !== '' && <button type="button" className="text-xs text-app-text-secondary underline" onClick={clearOptionalChoice}>Clear</button>}{fieldError && <p role="alert" className="text-xs text-app-danger">{fieldError}</p>}{question.hasOther && options.some(option => option.value.toLowerCase() === 'other' || option.label.toLowerCase() === 'other') && showOther && <input aria-label={label} className="w-full glass-input px-3.5 py-2.5" {...register(`${question.id}_other`, { required: isRequired ? 'Please provide the other option.' : false })} />}</fieldset>;
  }

  if (type === 'rating' || type === 'linear_scale') {
    const minValue = Number((question as any).min ?? (question as any).config?.scale_start ?? 1);
    const maxValue = Number((question as any).maxRating ?? (question as any).max_rating ?? (question as any).max ?? (question as any).config?.scale_end ?? 5);
    const choices = options.length ? options : Number.isInteger(minValue) && Number.isInteger(maxValue) && maxValue >= minValue && maxValue - minValue <= 20
      ? Array.from({ length: maxValue - minValue + 1 }, (_, index) => ({ value: String(minValue + index), label: String(minValue + index) }))
      : [];
    return <fieldset className="space-y-2"><legend className="text-sm font-semibold text-white">{label}{isRequired && ' *'}</legend>{question.description && <p className="text-sm text-app-text-secondary">{question.description}</p>}<div className="flex flex-wrap gap-x-4 gap-y-2">{choices.map(option => <label key={option.value} className="inline-flex items-center gap-2 text-sm text-app-text-secondary"><input type="radio" value={option.value} {...register(question.id, rules)} />{option.label}</label>)}</div>{fieldError && <p role="alert" className="text-xs text-app-danger">{fieldError}</p>}</fieldset>;
  }

  if (type === 'likert' || isTemplateMatrix) {
    const statements = Array.isArray(matrixRows) ? matrixRows : [];
    const selected = value && typeof value === 'object' ? value as Record<string, unknown> : {};
    const scale = (question as any).likertScaleType ?? (question as any).likert_scale_type ?? (question as any).config?.likertScaleType;
    const likertOptions = options.length ? options : Array.isArray(scale)
      ? optionsFor(scale)
      : typeof scale === 'string' && /[,|;]/.test(scale)
        ? optionsFor(scale.split(/[,|;]/).map(item => item.trim()).filter(Boolean))
        : (() => { const min = Number((question as any).config?.scale_start ?? (question as any).min ?? 1); const max = Number((question as any).config?.scale_end ?? (question as any).max ?? 5); return Number.isInteger(min) && Number.isInteger(max) && max >= min && max - min <= 20 ? Array.from({ length: max - min + 1 }, (_, i) => ({ value: String(min + i), label: String(min + i) })) : []; })();
    register(question.id, { validate: (answer: unknown) => {
      if (!isRequired) return true;
      if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return 'Answer each statement.';
      return statements.every((_, index) => String((answer as Record<string, unknown>)[String(index)] ?? '').trim() !== '') || 'Answer each statement.';
    } });
    return <fieldset className="min-w-0 space-y-4"><legend className="text-sm font-semibold text-white">{label}{isRequired && ' *'}</legend>{question.description && <p className="text-sm text-app-text-secondary">{question.description}</p>}<div className="max-w-full overflow-x-auto rounded-xl border border-slate-800 pr-1"><table className="w-full min-w-[560px] table-fixed border-collapse text-sm"><colgroup><col className="w-[32%]" />{likertOptions.map(option => <col key={option.value} className="w-[13.6%]" />)}</colgroup><thead><tr className="border-b border-slate-800 bg-white/[0.03]"><th scope="col" className="sticky left-0 z-10 bg-app-surface px-3 py-3 text-left text-app-text-secondary">Statement</th>{likertOptions.map(option => <th key={option.value} scope="col" className="break-words px-2 py-3 text-center text-xs font-medium leading-tight text-app-text-secondary">{option.label}</th>)}</tr></thead><tbody>{statements.map((statement, index) => { const statementLabel = typeof statement === 'object' ? String((statement as any)?.label ?? (statement as any)?.title ?? '') : String(statement); return <tr key={`${question.id}-${index}`} className="border-b border-slate-800 last:border-0 hover:bg-slate-800/40"><th scope="row" className="sticky left-0 bg-app-surface px-3 py-3 text-left font-normal text-white">{statementLabel}</th>{likertOptions.map(option => <td key={option.value} className="px-1 py-2 text-center"><label className="flex min-h-10 cursor-pointer items-center justify-center rounded hover:bg-white/10" aria-label={`${statementLabel}: ${option.label}`}><input type="radio" name={`${question.id}.${index}`} value={option.value} checked={String(selected[String(index)] ?? '') === option.value} onChange={() => setValue(question.id, { ...selected, [String(index)]: option.value }, { shouldValidate: true, shouldDirty: true, shouldTouch: true })} /></label></td>)}</tr>; })}</tbody></table></div>{fieldError && <p role="alert" className="text-xs text-app-danger">{fieldError}</p>}</fieldset>;
  }

  if (type === 'grid_multiple_choice' || type === 'grid_checkbox') {
    const rows = (question as any).config?.rows ?? (question as any).rows ?? question.statements ?? [];
    const columns = optionsFor((question as any).config?.cols ?? (question as any).columns ?? question.options as unknown[] ?? []);
    const rowValues = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
    const rowId = (row: any, index: number) => String(row?.id ?? row?.value ?? row?.label ?? row ?? `row_${index + 1}`);
    const setRow = (key: string, next: unknown) => setValue(question.id, { ...rowValues, [key]: next }, { shouldValidate: true });
    return <fieldset className="space-y-3"><legend className="text-sm font-semibold text-white">{label}{isRequired && ' *'}</legend>{question.description && <p className="text-sm text-app-text-secondary">{question.description}</p>}<div className="space-y-4">{rows.map((row: any, index: number) => { const key = rowId(row, index); const rowLabel = String(row?.label ?? row?.title ?? row); const chosen = rowValues[key]; return <fieldset key={key} className="rounded-lg border border-white/10 p-3"><legend className="px-1 text-sm text-white">{rowLabel}</legend><div className="flex flex-wrap gap-x-4 gap-y-2">{columns.map(option => <label key={option.value} className="inline-flex items-center gap-2 text-sm text-app-text-secondary"><input type={type === 'grid_checkbox' ? 'checkbox' : 'radio'} name={`${question.id}.${key}`} checked={type === 'grid_checkbox' ? Array.isArray(chosen) && chosen.map(String).includes(option.value) : String(chosen ?? '') === option.value} onChange={event => { if (type === 'grid_checkbox') { const current = Array.isArray(chosen) ? chosen.map(String) : []; setRow(key, event.target.checked ? [...current, option.value] : current.filter(item => item !== option.value)); } else setRow(key, option.value); }} />{option.label}</label>)}</div></fieldset>; })}</div></fieldset>;
  }

  if (type === 'privacy') {
    return <fieldset className="space-y-2"><legend className="text-sm font-semibold text-white">{label}{isRequired && ' *'}</legend>{question.description && <p className="whitespace-pre-wrap text-sm text-app-text-secondary">{question.description}</p>}{typeof question.content === 'string' && <p className="whitespace-pre-wrap text-sm text-app-text-secondary">{question.content}</p>}{options.length ? options.map(option => <label key={option.value} className="flex items-center gap-2 text-sm text-app-text-secondary"><input type="radio" value={option.value} {...register(question.id, rules)} />{option.label}</label>) : <input type="checkbox" aria-label={label} {...register(question.id, rules)} />}{fieldError && <p role="alert" className="text-xs text-app-danger">{fieldError}</p>}</fieldset>;
  }

  if (type === 'date' || type === 'time') return <label className="block space-y-2 text-sm font-semibold text-white">{label}{isRequired && ' *'}<input type={type} className="w-full glass-input px-3.5 py-2.5" {...register(question.id, rules)} />{question.description && <span className="block text-xs font-normal text-app-text-secondary">{question.description}</span>}</label>;

  return <div role="alert" className="rounded border border-app-danger/30 p-3 text-xs text-app-danger">{label || question.id}: unsupported question type “{question.type}”.</div>;
};

export default DynamicQuestionRenderer;
