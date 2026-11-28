import React from 'react';
import { useController, useFormContext, useWatch } from 'react-hook-form';
import { EventWorkspaceOption, EventWorkspaceQuestion } from '../../types/eventWorkspace';

type Values = Record<string, any>;
type Option = { value: string; label: string };

function normalizeOption(option: string | EventWorkspaceOption): Option {
  if (typeof option === 'string') return { value: option, label: option };
  const value = String(option.value ?? option.session_id ?? option.id ?? option.label ?? option.name ?? '');
  return { value, label: String(option.label ?? option.name ?? value) };
}

const isOtherChoice = (value: unknown, options: Option[]) => {
  const values = Array.isArray(value) ? value.map(String) : [String(value ?? '')];
  return values.some(answer => values.length > 0 && options.some(option =>
    ['other', 'others'].includes(option.label.trim().toLowerCase()) && (answer === option.value || answer === option.label)
  ));
};

interface Props {
  question: EventWorkspaceQuestion;
  required: boolean;
  serverError?: string;
}

const LikertQuestion: React.FC<Props> = ({ question, required, serverError }) => {
  const { control } = useFormContext<Values>();
  const statements = Array.isArray(question.statements) ? question.statements : [];
  const { field, fieldState } = useController({
    control,
    name: question.id,
    rules: { validate: value => !required || (statements.length > 0 && statements.every((_, index) => !isEmpty(value?.[index]))) || 'Answer every statement.' },
  });
  const values = field.value && typeof field.value === 'object' && !Array.isArray(field.value) ? field.value : {};
  const options = (question.options || []).map(normalizeOption).filter(option => option.value !== '');
  const scale = options.length ? options : ['1', '2', '3', '4', '5'].map(value => ({ value, label: value }));
  return <fieldset className="space-y-3"><legend className="text-sm font-semibold text-white">{question.label || ''}{required && ' *'}</legend>{question.description && <p className="text-sm text-app-text-secondary">{question.description}</p>}
    {statements.length ? statements.map((statement, index) => <label key={`${question.id}-${index}`} className="block space-y-1 text-sm text-app-text-secondary"><span>{statement}</span><select className="w-full glass-input px-3.5 py-2.5" value={values[index] ?? ''} onChange={event => field.onChange({ ...values, [index]: event.target.value })}><option value="">Select a response</option>{scale.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>) : <p className="text-sm text-app-text-muted">No statements were provided for this question.</p>}
    {fieldState.error && <p role="alert" className="text-xs text-app-danger">{fieldState.error.message}</p>}{serverError && <p role="alert" className="text-xs text-app-danger">{serverError}</p>}
  </fieldset>;
};

const RegistrationQuestionRenderer: React.FC<Props> = ({ question, required, serverError }) => {
  const { register, control, formState: { errors } } = useFormContext<Values>();
  const answer = useWatch({ control, name: question.id });
  const type = String(question.type || '').trim().toLowerCase();
  const label = String(question.label || '');
  const options = (question.options || []).map(normalizeOption).filter(option => option.value !== '');
  if (question.hasOther && !options.some(option => ['other', 'others'].includes(option.label.trim().toLowerCase()))) {
    options.push({ value: 'other', label: 'Other' });
  }
  const requiredRule = required ? `${label || 'This field'} is required.` : false;
  const showOther = Boolean(question.hasOther && isOtherChoice(answer, options));
  const otherKey = `${question.id}_other`;
  const error = errors[question.id] as any;

  if (type === 'header') {
    return <div className="border-b border-white/10 pb-2"><h3 className="text-lg font-semibold text-white">{question.header || label}</h3>{question.description && <p className="mt-1 text-sm text-app-text-secondary">{question.description}</p>}</div>;
  }

  if (type === 'likert') {
    return <LikertQuestion question={question} required={required} serverError={serverError} />;
  }

  let controlElement: React.ReactNode;
  if (type === 'privacy') {
    const privacyOptions = options.length ? options : [{ value: 'agree', label: 'Agree' }, { value: 'decline', label: 'Decline' }];
    controlElement = <fieldset className="space-y-2 rounded-xl border border-white/10 p-4"><legend className="px-1 text-sm font-semibold text-white">{label}{required && ' *'}</legend>{question.description && <p className="text-sm text-app-text-secondary">{question.description}</p>}{privacyOptions.map(option => <label key={option.value} className="flex items-center gap-2 text-sm text-app-text-secondary"><input type="radio" value={option.value} {...register(question.id, { required: requiredRule })} />{option.label}</label>)}{error && <p role="alert" className="text-xs text-app-danger">{String(error.message || 'Choose an option.')}</p>}</fieldset>;
  } else if (['radio', 'choice'].includes(type)) {
    controlElement = <div className="space-y-2">{options.map(option => <label key={option.value} className="flex items-center gap-2 text-sm text-app-text-secondary"><input type="radio" value={option.value} {...register(question.id, { required: requiredRule })} />{option.label}</label>)}</div>;
  } else if (type === 'checkbox') {
    controlElement = <div className="space-y-2">{options.map(option => <label key={option.value} className="flex items-center gap-2 text-sm text-app-text-secondary"><input type="checkbox" value={option.value} {...register(question.id, { required: requiredRule })} />{option.label}</label>)}</div>;
  } else if (['dropdown', 'select'].includes(type)) {
    controlElement = <select className="w-full glass-input px-3.5 py-2.5 text-sm" defaultValue="" {...register(question.id, { required: requiredRule })}><option value="">Select an option</option>{options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select>;
  } else if (['paragraph', 'textarea'].includes(type)) {
    controlElement = <textarea className="w-full glass-input px-3.5 py-2.5 text-sm min-h-[90px]" {...register(question.id, { required: requiredRule })} />;
  } else if (type === 'rating') {
    const ratings = options.length ? options : [1, 2, 3, 4, 5].map(value => ({ value: String(value), label: String(value) }));
    controlElement = <select className="w-full glass-input px-3.5 py-2.5 text-sm" defaultValue="" {...register(question.id, { required: requiredRule })}><option value="">Select a rating</option>{ratings.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select>;
  } else if (['linear_scale', 'scale'].includes(type)) {
    const min = Number((question as any).config?.scale_start ?? 1);
    const max = Number((question as any).config?.scale_end ?? 5);
    const values = Array.from({ length: Math.max(1, Math.min(20, max - min + 1)) }, (_, index) => String(min + index));
    controlElement = <select className="w-full glass-input px-3.5 py-2.5 text-sm" defaultValue="" {...register(question.id, { required: requiredRule })}><option value="">Select a value</option>{values.map(value => <option key={value} value={value}>{value}</option>)}</select>;
  } else {
    const subtype = String(question.subtype || type).toLowerCase();
    const keepString = /student_number|contact|phone|mobile|telephone/i.test(question.id);
    const inputType = keepString || subtype === 'number' ? 'text' : ['email', 'tel', 'date'].includes(subtype) ? subtype : 'text';
    controlElement = <input type={inputType} inputMode={subtype === 'number' ? 'numeric' : undefined} className="w-full glass-input px-3.5 py-2.5 text-sm" {...register(question.id, { required: requiredRule, pattern: subtype === 'email' ? { value: /^[^\s@]+@[^\s@]+\.[^\s@]+$/, message: 'Enter a valid email address.' } : undefined })} />;
  }

  return <div className="space-y-2">
    {question.header && <div className="text-sm font-semibold text-white">{question.header}</div>}
    {type !== 'privacy' && <label className="block text-sm font-semibold text-white">{label}{required && ' *'}</label>}
    {question.description && type !== 'privacy' && <p className="text-sm text-app-text-secondary">{question.description}</p>}
    {controlElement}
    {showOther && <div><label className="mb-1 block text-sm text-app-text-secondary">Please specify</label><input className="w-full glass-input px-3.5 py-2.5 text-sm" {...register(otherKey, { required: 'Please specify the other option.' })} />{errors[otherKey] && <p role="alert" className="text-xs text-app-danger">{String((errors[otherKey] as any)?.message)}</p>}</div>}
    {error && type !== 'likert' && type !== 'privacy' && <p role="alert" className="text-xs text-app-danger">{String(error.message || `${label} is required.`)}</p>}
    {serverError && <p role="alert" className="text-xs text-app-danger">{serverError}</p>}
  </div>;
};

function isEmpty(value: unknown) {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '') || (Array.isArray(value) && value.length === 0);
}

export default RegistrationQuestionRenderer;
