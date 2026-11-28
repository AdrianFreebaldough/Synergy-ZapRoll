import React from 'react';
import { useFormContext, useWatch } from 'react-hook-form';
import { EvalQuestion } from '../../types/survey';
import {
  HeaderBlock, PrivacyNotice, StarRating, EvalLikertTable, EvalShortText,
  EvalParagraph, EvalRadioGroup, EvalCheckboxGroup, EvalDropdown,
} from './EvalQuestionComponents';

const optionItems = (question: EvalQuestion) => ((question.options || []) as any[]).map(option => typeof option === 'string'
  ? { value: option, label: option }
  : { value: String(option.value), label: String(option.label) });

const rowId = (row: any, index: number) => String(row?.id ?? row?.value ?? row?.label ?? row ?? `row_${index + 1}`);
const rowLabel = (row: any) => String(row?.label ?? row?.name ?? row?.value ?? row);

const EvalQuestionRenderer: React.FC<{ question: EvalQuestion }> = ({ question }) => {
  const type = String(question.type || '').toLowerCase();
  const { register, control } = useFormContext<Record<string, any>>();
  const current = useWatch({ control, name: question.id });
  const opts = optionItems(question);
  const choices = [...opts];
  if (question.hasOther && !choices.some(option => ['other', 'others'].includes(option.value.toLowerCase()) || ['other', 'others'].includes(option.label.toLowerCase()))) choices.push({ value: 'Other', label: 'Other' });
  const otherSelected = Array.isArray(current)
    ? current.some(value => ['other', 'others'].includes(String(value).toLowerCase()) || choices.some(option => option.label.toLowerCase() === 'other' && String(value) === option.value))
    : ['other', 'others'].includes(String(current || '').toLowerCase()) || choices.some(option => option.label.toLowerCase() === 'other' && String(current || '') === option.value);
  const normalized = { ...question, options: choices.map(option => option.label) } as EvalQuestion;
  let rendered: React.ReactNode;

  switch (type) {
    case 'header': rendered = <HeaderBlock question={normalized} />; break;
    case 'privacy': rendered = <PrivacyNotice question={normalized} />; break;
    case 'rating': rendered = <StarRating question={normalized} />; break;
    case 'likert': rendered = <EvalLikertTable question={normalized} />; break;
    case 'text': case 'short_text': rendered = <EvalShortText question={normalized} />; break;
    case 'long_text': case 'paragraph': rendered = <EvalParagraph question={normalized} />; break;
    case 'radio': case 'choice': case 'multiple_choice': rendered = <EvalRadioGroup question={normalized} />; break;
    case 'checkbox': rendered = <EvalCheckboxGroup question={normalized} />; break;
    case 'dropdown': case 'select': rendered = <EvalDropdown question={normalized} />; break;
    case 'date': case 'time':
      rendered = <label className="block space-y-2 text-sm font-semibold text-white/90">{question.label}{question.required && ' *'}
        {question.description && <span className="block text-xs font-normal text-app-text-secondary">{question.description}</span>}
        <input type={type} className="w-full glass-input px-3.5 py-2.5 text-sm" {...register(question.id, { required: question.required ? 'This field is required.' : false })} />
      </label>;
      break;
    case 'linear_scale': {
      const min = Number(question.config?.scale_start ?? (question as any).min ?? 1);
      const max = Number(question.config?.scale_end ?? (question as any).max ?? 5);
      const scale = choices.length ? choices : Array.from({ length: Math.max(0, Math.min(20, max - min + 1)) }, (_, index) => ({ value: String(min + index), label: String(min + index) }));
      rendered = <fieldset className="space-y-3"><legend className="text-sm font-semibold text-white/90">{question.label}{question.required && ' *'}</legend>
        {question.description && <p className="text-xs text-app-text-secondary">{question.description}</p>}
        <div className="flex flex-wrap gap-4">{scale.map(option => <label key={option.value} className="flex items-center gap-2 text-sm text-app-text-secondary"><input type="radio" value={option.value} {...register(question.id, { required: question.required ? 'Choose a scale value.' : false })} />{option.label}</label>)}</div>
      </fieldset>;
      break;
    }
    case 'grid_multiple_choice': case 'grid_checkbox': {
      const rows = question.config?.rows || (question as any).rows || question.statements || [];
      const columns = question.config?.cols || (question as any).columns || question.options || [];
      rendered = <fieldset className="space-y-3"><legend className="text-sm font-semibold text-white/90">{question.label}{question.required && ' *'}</legend>
        {question.description && <p className="text-xs text-app-text-secondary">{question.description}</p>}
        <div className="space-y-4">{rows.map((row: any, index: number) => {
          const id = rowId(row, index);
          return <fieldset key={id} className="space-y-2 rounded-lg border border-white/10 p-3"><legend className="px-1 text-sm text-white">{rowLabel(row)}{question.required && ' *'}</legend>
            {columns.map((column: any, columnIndex: number) => {
              const value = typeof column === 'string' ? column : String(column.value ?? column.id ?? column.label ?? column.name ?? columnIndex);
              const label = typeof column === 'string' ? column : String(column.label ?? column.name ?? column.value ?? column.id ?? value);
              return <label key={value} className="flex items-center gap-2 text-sm text-app-text-secondary"><input type={type === 'grid_checkbox' ? 'checkbox' : 'radio'} value={value} {...register(`${question.id}.${id}`, { required: question.required ? 'Answer this row.' : false })} />{label}</label>;
            })}
          </fieldset>;
        })}</div>
      </fieldset>;
      break;
    }
    default:
      rendered = <div role="status" className="rounded border border-dashed border-white/15 p-4 text-xs text-app-text-muted">Unsupported evaluation question type: {question.type}</div>;
  }

  return <div className="space-y-3">{rendered}{question.hasOther && otherSelected && <label className="block space-y-1 text-sm text-app-text-secondary">Please specify
    <input className="w-full glass-input px-3.5 py-2.5 text-sm" {...register(`${question.id}_other`, { required: 'Please specify the other option.' })} />
  </label>}</div>;
};

export default EvalQuestionRenderer;
