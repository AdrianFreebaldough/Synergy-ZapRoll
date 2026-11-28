import React, { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import { useSubmission } from '../../hooks/useSubmission';
import { fetchRegistrationConfig, submitRegistration } from '../../services/registrationService';
import { RegistrationConfig, RegistrationField } from '../../types/registration';
import LoadingButton from '../ui/LoadingButton';
import SubmissionStatus from '../ui/SubmissionStatus';

interface Props { category: string; title: string; isWalkIn?: boolean; accessToken?: string }

const DynamicRegistrationForm: React.FC<Props> = ({ category, title, isWalkIn = false, accessToken }) => {
  const [params] = useSearchParams();
  const configId = params.get('config_id') || undefined;
  const token = accessToken || params.get('token') || undefined;
  const quotaId = params.get('quota_id') || undefined;
  const [config, setConfig] = useState<RegistrationConfig | null>(null);
  const [loadingConfig, setLoadingConfig] = useState(true);
  const [configError, setConfigError] = useState('');
  const { register, handleSubmit, watch, formState: { errors } } = useForm<Record<string, unknown>>({ shouldUnregister: true });
  const values = watch();
  const submit = useMemo(() => (data: Record<string, unknown>) => {
    const mappedValues = Object.fromEntries((config?.fields || []).filter(field => field.mapsTo).map(field => [field.mapsTo as string, data[field.id]]));
    return submitRegistration(category, {
    ...data, ...mappedValues, category, registrationConfigId: config?.id,
    quotaId: config?.capacity?.countsTowardQuota === false ? undefined : (quotaId || (config?.capacity?.countsTowardQuota ? config.capacity.quotaOrSessionRef : undefined)),
    isWalkIn
  } as any);
  }, [category, config, quotaId, isWalkIn]);
  const state = useSubmission(submit);

  useEffect(() => {
    let current = true;
    setLoadingConfig(true);
    setConfig(null);
    setConfigError('');
    fetchRegistrationConfig({ configId, token, category }).then(value => {
      if (current) setConfig(value);
    }).catch((error: any) => {
      if (current) setConfigError(error.response?.data?.error || 'Unable to load registration form');
    }).finally(() => { if (current) setLoadingConfig(false); });
    return () => { current = false; };
  }, [configId, token, category]);

  const mode = isWalkIn ? 'walk-in' : 'pre-registration';
  const open = !!config && config.modes.includes(mode) && (!config.availability?.opensAt || Date.now() >= Date.parse(config.availability.opensAt)) && (!config.availability?.closesAt || Date.now() <= Date.parse(config.availability.closesAt));
  const isVisible = (field: RegistrationField) => (field.visibility || []).every(condition => {
    const actual = values[condition.fieldId];
    if (condition.operator === 'equals') return String(actual ?? '') === condition.value;
    if (condition.operator === 'notEquals') return String(actual ?? '') !== condition.value;
    return Array.isArray(actual) ? actual.map(String).includes(condition.value) : String(actual ?? '').includes(condition.value);
  });
  const renderField = (field: RegistrationField) => {
    const common = { ...register(field.id, { required: field.required ? `${field.label} is required` : false,
      minLength: field.validation?.minLength, maxLength: field.validation?.maxLength,
      min: field.validation?.min, max: field.validation?.max,
      pattern: field.validation?.pattern ? { value: new RegExp(field.validation.pattern), message: field.validation.message || `${field.label} is invalid` } : undefined
    }), disabled: state.isSubmitting, required: field.required, className: 'w-full px-4 py-3.5 text-sm glass-input' };
    const options = (field.options || []).map(option => typeof option === 'string' ? { value: option, label: option } : option);
    let input: React.ReactNode;
    if (field.type === 'textarea') input = <textarea {...common} placeholder={field.placeholder} rows={4} />;
    else if (field.type === 'select') input = <select {...common} defaultValue=""><option value="" disabled>Select…</option>{options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}</select>;
    else if (field.type === 'radio' || field.type === 'checkbox') input = <div className="space-y-2">{options.map(o => <label key={o.value} className="flex items-center gap-2 text-sm text-white"><input type={field.type} value={o.value} {...register(field.id, { required: field.required ? `${field.label} is required` : false })} />{o.label}</label>)}</div>;
    else input = <input {...common} type={field.type} placeholder={field.placeholder} />;
    return <div key={field.id}><label className="block text-xs font-bold text-app-text-secondary mb-1.5">{field.label}{field.required && ' *'}</label>{input}{field.helpText && <p className="mt-1 text-xs text-app-text-muted">{field.helpText}</p>}{errors[field.id] && <p role="alert" className="mt-1 text-xs text-app-danger">{String(errors[field.id]?.message || 'Invalid value')}</p>}</div>;
  };

  if (state.hasAlreadySubmitted) return <SubmissionStatus type="already-submitted" title="Already Registered" message="A registration has already been submitted in this browser." />;
  if (state.success) return <SubmissionStatus type="success" title={config?.confirmation?.title || 'Registration Confirmed'} message={config?.confirmation?.message || 'Your registration has been recorded.'} />;
  if (loadingConfig) return <div className="glass-card p-6">Loading registration form…</div>;
  if (!config || !open) return <div role="alert" className="glass-card p-6 text-app-text-secondary">{configError || 'Registration is not available for this mode or time window.'}</div>;

  return <section className="glass-card p-6 md:p-8"><header className="mb-6"><h2 className="text-xl font-bold text-white">{config.title || title}</h2></header>
    {state.error && <div role="alert" className="mb-4 text-sm text-app-danger">{state.error}</div>}
    <form className="space-y-5" onSubmit={handleSubmit(data => state.execute(data))}>
      {config.fields.filter(isVisible).map(renderField)}
      <LoadingButton type="submit" isLoading={state.isSubmitting} loadingText="Submitting…">
        {isWalkIn && config.behavior?.walkInCheckIn !== false ? 'Submit & Enter Event' : 'Complete Registration'}
      </LoadingButton>
    </form>
  </section>;
};

export default DynamicRegistrationForm;
