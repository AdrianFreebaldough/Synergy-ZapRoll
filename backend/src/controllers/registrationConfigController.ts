import { Request, Response } from 'express';
import { supabase } from '../supabase/client.js';
import { RegistrationConfig } from '../types/registrationConfig.js';

/**
 * Database adapter contract. Set these only after the mobile/database schema is finalized:
 * REGISTRATION_CONFIG_TABLE=<REGISTRATION_CONFIG_TABLE>
 * REGISTRATION_CONFIG_JSON_COLUMN=<CONFIG_FIELDS_JSON>
 * REGISTRATION_CONFIG_ID_COLUMN=<CONFIG_ID_COLUMN>
 * REGISTRATION_CONFIG_ACTIVE_COLUMN=<CONFIG_ACTIVE_COLUMN>
 * REGISTRATION_CONFIG_TOKEN_COLUMN=<CONFIG_TOKEN_REF_COLUMN> (optional)
 * REGISTRATION_CONFIG_CATEGORY_COLUMN=<CONFIG_CATEGORY_COLUMN> (optional)
 */
export async function resolveRegistrationConfig(selector: { configId?: string; token?: string; category?: string }) {
  const table = process.env.REGISTRATION_CONFIG_TABLE;
  const jsonColumn = process.env.REGISTRATION_CONFIG_JSON_COLUMN;
  const idColumn = process.env.REGISTRATION_CONFIG_ID_COLUMN;
  const activeColumn = process.env.REGISTRATION_CONFIG_ACTIVE_COLUMN;
  if (!table || !jsonColumn || !idColumn || !activeColumn) return { config: null, unmapped: true };

  let query = supabase.from(table).select(`${idColumn},${jsonColumn}`).eq(activeColumn, true);
  if (selector.configId) query = query.eq(idColumn, selector.configId);
  else if (selector.token && process.env.REGISTRATION_CONFIG_TOKEN_COLUMN) query = query.eq(process.env.REGISTRATION_CONFIG_TOKEN_COLUMN, selector.token);
  else if (selector.category && process.env.REGISTRATION_CONFIG_CATEGORY_COLUMN) query = query.eq(process.env.REGISTRATION_CONFIG_CATEGORY_COLUMN, selector.category);
  else return { config: null, unmapped: false };

  const { data, error } = await query.limit(1).maybeSingle();
  if (error) throw error;
  const row = data as Record<string, unknown> | null;
  const config = row?.[jsonColumn] as RegistrationConfig | undefined;
  return { config: config || null, unmapped: false };
}

export const getRegistrationConfig = async (req: Request, res: Response) => {
  try {
    const { config, unmapped } = await resolveRegistrationConfig({
      configId: String(req.query.config_id || '') || undefined,
      token: String(req.query.token || '') || undefined,
      category: String(req.query.category || '') || undefined,
    });
    if (unmapped) return res.status(503).json({ error: 'Registration config storage is not mapped', requiredPlaceholders: ['<REGISTRATION_CONFIG_TABLE>', '<CONFIG_FIELDS_JSON>', '<CONFIG_ID_COLUMN>', '<CONFIG_ACTIVE_COLUMN>'] });
    if (!config || config.status !== 'active') return res.status(404).json({ error: 'No active registration configuration found' });
    return res.json(config);
  } catch (error: any) {
    console.error('Registration Config Fetch Error:', error);
    return res.status(500).json({ error: 'Failed to fetch registration configuration' });
  }
};

export function validateConfiguredFields(config: RegistrationConfig, values: Record<string, unknown>) {
  const errors: Record<string, string> = {};
  const visibleFields = (config.fields || []).filter(field => (field.visibility || []).every(condition => {
    const actual = values[condition.fieldId];
    if (condition.operator === 'equals') return String(actual ?? '') === condition.value;
    if (condition.operator === 'notEquals') return String(actual ?? '') !== condition.value;
    return Array.isArray(actual) ? actual.map(String).includes(condition.value) : String(actual ?? '').includes(condition.value);
  }));
  for (const field of visibleFields) {
    const value = values[field.id];
    const empty = value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);
    if (field.required && empty) { errors[field.id] = `${field.label} is required`; continue; }
    if (empty) continue;
    const str = String(value);
    const rule = field.validation || {};
    if (rule.minLength !== undefined && str.length < rule.minLength) errors[field.id] = rule.message || `${field.label} is too short`;
    if (rule.maxLength !== undefined && str.length > rule.maxLength) errors[field.id] = rule.message || `${field.label} is too long`;
    if (rule.min !== undefined && Number(value) < rule.min) errors[field.id] = rule.message || `${field.label} is below the minimum`;
    if (rule.max !== undefined && Number(value) > rule.max) errors[field.id] = rule.message || `${field.label} exceeds the maximum`;
    if (rule.pattern && !new RegExp(rule.pattern).test(str)) errors[field.id] = rule.message || `${field.label} has an invalid format`;
    if (['select', 'radio', 'checkbox'].includes(field.type) && field.options?.length) {
      const allowed = field.options.map(option => typeof option === 'string' ? option : option.value);
      const selected = Array.isArray(value) ? value : [value];
      if (selected.some(item => !allowed.includes(String(item)))) errors[field.id] = `${field.label} contains an invalid option`;
    }
    if (field.type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(str)) errors[field.id] = 'Enter a valid email address';
  }
  const now = Date.now();
  if (config.availability?.opensAt && now < Date.parse(config.availability.opensAt)) errors._availability = 'Registration is not open yet';
  if (config.availability?.closesAt && now > Date.parse(config.availability.closesAt)) errors._availability = 'Registration is closed';
  return errors;
}
