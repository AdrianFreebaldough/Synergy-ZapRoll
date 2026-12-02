import { createHash, randomBytes } from 'node:crypto';
import { Request, Response } from 'express';
import { config } from '../config/index.js';
import { resolveAttendanceForm } from '../services/attendanceTemplateService.js';
import { findExistingStudentCheckIn } from '../services/attendanceCheckInService.js';
import { findEventParticipantDuplicate, isParticipantNameField, normalizeParticipantName, normalizeParticipantNameFields, normalizeParticipantStudentNumber, saveEventParticipant } from '../services/participantRegistrationService.js';
import { ensureSelectedSessionRegistration, findRegisteredStudentNumber } from '../services/sessionRegistrationService.js';
import { resolveEvaluationTemplate } from '../services/evaluationTemplateService.js';
import { sendParticipantRegistrationConfirmation } from '../services/registrationEmailService.js';
import { attendanceSupabase } from '../supabase/attendanceClient.js';

const SESSION_COOKIE = 'ccs_pre_reg_session';
const SESSION_TTL_MS = 60 * 60 * 1000;
const OTP_COOLDOWN_MS = 60 * 1000;
// ZapRoll role UUIDs are UUID-shaped but may not carry RFC 4122 version/variant nibbles.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CCS_SUMMIT_EVENT_ID = 'dd191aad-6220-4683-96e0-c82e051acb9c';
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function safeAttendanceErrorMessage(value: unknown): string {
  return String(value || 'No database message provided.')
    .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, '[email]')
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi, '[id]')
    .replace(/\b(?=[A-Z0-9-]*\d)[A-Z0-9]{1,4}-[A-Z0-9-]{2,12}\b/gi, '[student number]')
    .replace(/[\r\n\t]+/g, ' ').slice(0, 240);
}

function attendanceRpcPublicMessage(error: { code?: string; message?: string }): string {
  if (error.code === 'PT409' && /already checked|duplicate/i.test(error.message || '')) return 'You have already checked in to this session.';
  if (error.code === 'PT404') return 'No registration with this identity was found for this event or session. Please ask the check-in desk to verify your registration.';
  if (error.code === 'PT410') return 'Check-in is closed for this session.';
  if (error.code === 'PT400') return 'The submitted check-in details are invalid. Review the form and try again.';
  if (error.code === 'PT409') return 'This session has reached its check-in capacity. Please ask the check-in desk for assistance.';
  return 'The attendance service could not complete the check-in. Please try again or ask the check-in desk for assistance.';
}

interface VerificationSession {
  eventId: string;
  expiresAt: number;
  pendingEmail?: string;
  verifiedEmail?: string;
  otpHash?: string;
  otpExpiresAt?: number;
  otpAttempts: number;
  lastOtpSentAt?: number;
}

// This is deliberately server-side. Use a shared session store before running multiple backend instances.
const verificationSessions = new Map<string, VerificationSession>();
const emailSendTimes = new Map<string, number>();
const studentCheckInAttempts = new Map<string, number[]>();
const STUDENT_CHECKIN_WINDOW_MS = 10 * 60 * 1000;
const STUDENT_CHECKIN_MAX_ATTEMPTS = 10;

interface ZapRollResult { status: number; body: any }

const getZapRollBaseUrl = () => config.zaproll.apiBaseUrl.trim().replace(/\/+$/, '');

async function callZapRoll(path: string, init: RequestInit = {}): Promise<ZapRollResult> {
  const baseUrl = getZapRollBaseUrl();
  if (!baseUrl) throw new Error('ZapRoll API base URL is not configured');
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    signal: init.signal || AbortSignal.timeout(12_000),
  });
  const text = await response.text();
  let body: any = null;
  if (text) {
    try { body = JSON.parse(text); }
    catch { body = { message: text }; }
  }
  return { status: response.status, body };
}

function responseStatus(status: number) {
  if ([200, 201, 400, 401, 404, 409, 410, 503].includes(status)) return status;
  return status >= 500 ? 503 : 400;
}

function sendUpstreamResponse(res: Response, result: ZapRollResult) {
  return res.status(responseStatus(result.status)).json(result.body || {});
}

function cookieValue(req: Request, name: string) {
  const rawCookie = req.headers.cookie || '';
  const entry = rawCookie.split(';').map(value => value.trim()).find(value => value.startsWith(`${name}=`));
  return entry ? decodeURIComponent(entry.slice(name.length + 1)) : undefined;
}

function setSessionCookie(res: Response, sessionId: string) {
  const production = process.env.NODE_ENV === 'production';
  const secure = production ? '; Secure' : '';
  const sameSite = production ? 'None' : 'Lax';
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${encodeURIComponent(sessionId)}; HttpOnly; SameSite=${sameSite}; Path=/api/event-workspace; Max-Age=3600${secure}`);
}

function clearExpiredState(now: number) {
  for (const [id, session] of verificationSessions) {
    if (session.expiresAt <= now) verificationSessions.delete(id);
  }
  for (const [email, sentAt] of emailSendTimes) {
    if (sentAt + OTP_COOLDOWN_MS <= now) emailSendTimes.delete(email);
  }
}

function getOrCreateSession(req: Request, res: Response, eventId: string) {
  const now = Date.now();
  clearExpiredState(now);
  const existingId = cookieValue(req, SESSION_COOKIE);
  const existing = existingId ? verificationSessions.get(existingId) : undefined;
  if (existing && existing.eventId === eventId && existing.expiresAt > now) {
    setSessionCookie(res, existingId as string);
    return { id: existingId as string, state: existing };
  }

  const id = randomBytes(32).toString('hex');
  const state: VerificationSession = { eventId, expiresAt: now + SESSION_TTL_MS, otpAttempts: 0 };
  verificationSessions.set(id, state);
  setSessionCookie(res, id);
  return { id, state };
}

function findSession(req: Request, eventId: string) {
  const id = cookieValue(req, SESSION_COOKIE);
  if (!id) return null;
  const state = verificationSessions.get(id);
  if (!state || state.expiresAt <= Date.now() || state.eventId !== eventId) return null;
  return { id, state };
}

export const getEventWorkspaceConfig = async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const eventId = String(req.params.eventId);
  if (!UUID_PATTERN.test(eventId)) return res.status(400).json({ message: 'Invalid event ID.' });
  if (req.query.form && req.query.form !== 'pre-registration') return res.status(400).json({ message: 'The requested config form is not supported.' });
  try {
    const suffix = req.query.form === 'pre-registration' ? '?form=pre-registration' : '';
    const result = await callZapRoll(`/api/event-workspace/${encodeURIComponent(eventId)}/config${suffix}`);
    if (req.query.form === 'pre-registration' && (result.status === 410 || (result.status === 200 && result.body?.data?.event?.pre_reg_open === false))) {
      return res.status(410).json({ message: 'Pre-registration is closed.' });
    }
    if (result.status === 200 && req.query.form === 'pre-registration') {
      const body = asRecord(result.body) || {};
      const data = asRecord(body.data) || {};
      const sessionChoices = await resolveEventSessionChoices(eventId, data.sessionChoices);
      if (Array.isArray(data.sessionChoices)) data.sessionChoices = sessionChoices;
      if (data.form) {
        const form = normalizePreRegistrationTemplateResponse({ data: data.form }, eventId);
        if (form) {
          form.data.pages = await hydrateRegistrationSessionOptions(eventId, form.data.pages, sessionChoices);
          data.form = form.data;
        }
      }
      const databaseForm = await loadDatabaseRegistrationTemplate(eventId);
      if (databaseForm?.form) {
        databaseForm.form.pages = await hydrateRegistrationSessionOptions(eventId, databaseForm.form.pages, sessionChoices);
        data.form = databaseForm.form;
      }
      body.data = data;
      result.body = body;
    }
    return sendUpstreamResponse(res, result);
  } catch (error) {
    console.error('ZapRoll event config request failed.', { code: String((error as any)?.code || 'UPSTREAM_ERROR') });
    return res.status(503).json({ message: 'Unable to reach the registration service.' });
  }
};

export const checkEventParticipantDuplicate = async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const eventId = String(req.params.eventId || '');
  if (!UUID_PATTERN.test(eventId)) return res.status(400).json({ message: 'Invalid event ID.' });
  const studentNumber = String(req.body?.studentNumber || '').trim();
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!studentNumber && !EMAIL_PATTERN.test(email)) return res.status(400).json({ message: 'Enter a student number or valid email address.' });
  try {
    const result = await findEventParticipantDuplicate({ eventId, studentNumber, email });
    return res.status(200).json({
      ...result,
      ...(result.exists ? { message: result.matchedBy === 'student_number'
        ? 'This student ID is already registered for this event.'
        : 'This email is already registered for this event.' } : {}),
    });
  } catch (error) {
    console.error('Participant duplicate lookup failed.', { code: String((error as any)?.code || 'DB_ERROR') });
    return res.status(503).json({ message: 'Unable to check this participant right now.' });
  }
};

function asRecord(value: unknown): Record<string, any> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, any>
    : null;
}

function parseJsonValue(value: unknown): any {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); }
  catch { return value; }
}

function flattenRegistrationQuestions(items: unknown[], pageIndex: number, path = 'q', inheritedShowIf?: unknown): any[] {
  return (items || []).flatMap((value, index) => {
    const item = asRecord(parseJsonValue(value));
    if (!item) return [];
    const currentPath = `${path}_${index + 1}`;
    const showIf = item.showIf ?? item.show_if ?? inheritedShowIf;
    const required = item.required ?? item.is_required ?? item.isRequired ?? false;
    const children = Array.isArray(item.questions) ? item.questions : Array.isArray(item.sections) ? item.sections : null;
    if (children) {
      const heading = item.title || item.description ? [{
        id: String(item.id ?? `registration_group_${pageIndex + 1}_${currentPath}`),
        type: 'header', label: item.title ?? '', description: item.description ?? item.subtitle,
        required: false, ...(showIf ? { showIf } : {}),
      }] : [];
      return [...heading, ...flattenRegistrationQuestions(children, pageIndex, currentPath, showIf)];
    }
    return [{
      ...item,
      id: item.id ?? item.key ?? item.name ?? `question_${pageIndex + 1}_${currentPath}`,
      label: item.label ?? item.title ?? item.header ?? item.prompt ?? '',
      type: item.type ?? item.question_type ?? item.questionType ?? item.input_type ?? item.field_type ?? 'text',
      required,
      options: item.options ?? item.choices ?? [],
      hasOther: item.hasOther ?? item.has_other ?? false,
      statements: item.statements ?? item.rows ?? [],
      ...(showIf ? { showIf } : {}),
    }];
  });
}

function isOpeningSessionsGroupChoice(value: unknown) {
  const label = normalized(value).replace(/[^a-z0-9]+/g, ' ').trim();
  return label.includes('opening sessions') && label.includes('morning') && label.includes('afternoon');
}

function normalizeSessionLabel(value: unknown) {
  return String(value ?? '').normalize('NFKC').toLowerCase()
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\s+/g, ' ').trim();
}

function isSessionOptOutLabel(value: unknown) {
  return /^(?:none|not attending(?: day [1-3])?|no session|not participating|opt[ -]?out)$/.test(normalizeSessionLabel(value));
}

function sessionChoiceForSchedule(choice: any, schedules: any[]) {
  const initialLabel = typeof choice === 'string' || typeof choice === 'number'
    ? String(choice)
    : choice?.label ?? choice?.name ?? choice?.title ?? choice?.value ?? '';
  if (isOpeningSessionsGroupChoice(initialLabel)) return null;
  const identity = String(typeof choice === 'string' || typeof choice === 'number'
    ? choice
    : choice?.session_id ?? choice?.sessionId ?? choice?.id ?? choice?.value ?? '').trim();
  const label = normalizeSessionLabel(typeof choice === 'string' || typeof choice === 'number'
    ? choice
    : choice?.label ?? choice?.name ?? choice?.title ?? identity);
  const direct = schedules.find(schedule => String(schedule.id) === identity)
    || schedules.find(schedule => normalizeSessionLabel(schedule.title) === label)
    || schedules.find(schedule => label && normalizeSessionLabel(schedule.title).includes(label))
    || schedules.find(schedule => label && normalizeSessionLabel(schedule.title) && label.includes(normalizeSessionLabel(schedule.title)));
  if (direct) return direct;

  // Registration option labels often include venue/time text and omit words
  // used by event_schedule titles (for example, "Opening morning" vs
  // "Opening Morning Session"). Match the distinctive words instead of
  // discarding otherwise valid choices during UUID hydration.
  const tokens = (value: string) => new Set(value
    .replace(/\b\d{1,2}(?::\d{2})?\s*(?:am|pm)?\b/gi, ' ')
    .replace(/\b(?:am|pm|auditorium|venue|session|seminar|focusing|on|the|and|of|for|with|a|an)\b/gi, ' ')
    .match(/[a-z0-9]+/gi) || []);
  const choiceTokens = tokens(label);
  if (!choiceTokens.size) return null;
  const ranked = schedules.map(schedule => {
    const scheduleTokens = tokens(normalized(schedule.title));
    const overlap = [...choiceTokens].filter(token => scheduleTokens.has(token)).length;
    const score = overlap / new Set([...choiceTokens, ...scheduleTokens]).size;
    return { schedule, score, overlap };
  }).sort((left, right) => right.score - left.score || right.overlap - left.overlap);
  return ranked[0]?.overlap >= 2 && ranked[0]?.score >= 0.2 ? ranked[0].schedule : null;
}

async function resolveEventSessionChoices(eventId: string, source: unknown) {
  const { data: schedules, error } = await attendanceSupabase.from('event_schedule')
    .select('id,title,starts_at').eq('event_id', eventId).order('starts_at');
  if (error) throw error;
  const configured = Array.isArray(source) ? source : [];
  const resolved = configured.map((choice: any) => {
    const schedule = sessionChoiceForSchedule(choice, schedules || []);
    if (!schedule) return null;
    const id = String(schedule.id);
    const day = Number(choice?.day ?? String(choice?.label ?? choice?.name ?? schedule.title ?? '').match(/\bday\s*(\d+)\b/i)?.[1]);
    return { ...choice, ...(Number.isFinite(day) ? { day } : {}), id, value: id, session_id: id, label: String(choice?.label ?? choice?.name ?? schedule.title ?? id) };
  }).filter(Boolean);
  // Some upstream config responses omit sessionChoices (or provide labels that
  // no longer match edited schedule titles). Build choices from the live rows so
  // the registration form still receives valid event_schedule UUIDs.
  const configuredDays = new Set(resolved.map((choice: any) => Number(choice.day)).filter(day => Number.isFinite(day)));
  const derived = (schedules || []).flatMap((schedule: any) => {
    const day = Number(String(schedule.title || '').match(/\bday\s*(\d+)\b/i)?.[1]);
    if (![1, 2, 3].includes(day) || configuredDays.has(day)) return [];
    const id = String(schedule.id);
    return [{ day, id, value: id, session_id: id, label: String(schedule.title || id) }];
  });
  return [...resolved, ...derived];
}

async function hydrateRegistrationSessionOptions(eventId: string, pages: any[], configuredChoices: unknown) {
  const questions = collectQuestions(pages).filter(question => /^day_[123]_session_id$/i.test(String(question?.id || ''))
    || /^day_1_opening_sessions$/i.test(String(question?.id || '')));
  if (!questions.length) return pages;
  const { data: schedules, error } = await attendanceSupabase.from('event_schedule')
    .select('id,title,starts_at').eq('event_id', eventId).order('starts_at');
  if (error) throw error;
  const choices = Array.isArray(configuredChoices) ? configuredChoices : [];
  for (const question of questions) {
    const day = Number(String(question.id).match(/^day_(\d+)_/i)?.[1]);
    const dayChoices = choices.filter((choice: any) => Number(choice?.day) === day);
    const configuredOptions = Array.isArray(question.options) ? question.options : [];
    const candidates = configuredOptions.length ? configuredOptions : dayChoices;
    const hydrate = (options: any[]) => options.map((candidate: any) => {
      const label = String(typeof candidate === 'string' || typeof candidate === 'number'
        ? candidate
        : candidate?.label ?? candidate?.name ?? candidate?.title ?? candidate?.value ?? '');
      if (isOpeningSessionsGroupChoice(label)) return { value: String(candidate?.value ?? label), label };
      if (/^day_[123]_session_id$/i.test(String(question.id)) && isSessionOptOutLabel(label)) {
        return { value: String(candidate?.value ?? label), label };
      }
      const schedule = sessionChoiceForSchedule(candidate, schedules || []);
      return schedule ? {
        value: String(schedule.id),
        label: String(typeof candidate === 'string' || typeof candidate === 'number' ? candidate : candidate?.label ?? candidate?.name ?? schedule.title ?? schedule.id),
      } : null;
    }).filter(Boolean);
    let hydrated = hydrate(candidates);
    if (!hydrated.length && dayChoices.length && configuredOptions.length) hydrated = hydrate(dayChoices);
    if (!hydrated.length) {
      for (const schedule of schedules || []) {
        if (new RegExp(`\\bday\\s*${day}\\b`, 'i').test(String(schedule.title || ''))) {
          hydrated.push({ value: String(schedule.id), label: String(schedule.title || schedule.id) });
        }
      }
    }
    question.options = [...new Map(hydrated.map((option: any) => [String(option.value), option])).values()];
  }
  return pages;
}

function normalizePreRegistrationTemplateResponse(body: unknown, fallbackRoleId: string): any {
  const envelope = asRecord(parseJsonValue(body));
  const wrapped = asRecord(parseJsonValue(envelope?.data));
  const nested = asRecord(parseJsonValue(wrapped?.data));
  const source = nested ? { ...wrapped, ...nested } : wrapped || envelope;
  if (!source) return null;
  const template = asRecord(parseJsonValue(source.registration_template))
    || asRecord(parseJsonValue(source.registrationTemplate))
    || asRecord(parseJsonValue(source.template))
    || source;
  const rawPages = Array.isArray(source.pages)
    ? source.pages
    : Array.isArray(template.pages)
      ? template.pages
      : Array.isArray(parseJsonValue(source.registration_template)) || Array.isArray(parseJsonValue(source.template))
        ? (parseJsonValue(source.registration_template) || parseJsonValue(source.template))
        : Array.isArray(template.questions)
          ? [template]
          : null;
  if (!rawPages || rawPages.some((page: unknown) => !asRecord(page))) return null;
  const pages = rawPages.map((page: Record<string, any>, pageIndex: number) => {
    const title = page.title ?? page.section_title ?? '';
    const questions = flattenRegistrationQuestions(Array.isArray(page.questions) ? page.questions : [], pageIndex)
      .map((question: any) => question.type === 'header' && normalized(question.label) === normalized(title)
        ? { ...question, label: '' }
        : question);
    return {
      ...page,
      id: page.id ?? page.key,
      title,
      description: page.description ?? page.subtitle,
      questions,
    };
  });

  const requiredFields = source.requiredFields
    ?? source.required_fields
    ?? template.requiredFields
    ?? template.required_fields
    ?? [];
  const normalizedData = {
    ...source,
    eventId: source.eventId ?? source.event_id ?? template.eventId ?? template.event_id,
    roleId: source.roleId ?? source.role_id ?? template.roleId ?? template.role_id ?? fallbackRoleId,
    title: source.title ?? template.title,
    description: source.description ?? template.description,
    pages,
    requiredFields,
  };
  return { ...(envelope || {}), data: normalizedData };
}

async function loadDatabaseRegistrationTemplate(pathId: string) {
  let operation = 'query participant roles by event ID';
  try {
  let eventId = pathId;
  let rolesResult = await attendanceSupabase.from('event_roles')
    .select('id,event_id,name,registration_template,required_fields').eq('event_id', eventId).order('name');
  if (rolesResult.error) throw rolesResult.error;
  let roles = rolesResult.data || [];
  if (!roles.length) {
    operation = 'query participant role by role ID';
    const roleResult = await attendanceSupabase.from('event_roles')
      .select('id,event_id,name,registration_template,required_fields').eq('id', pathId).maybeSingle();
    if (roleResult.error) throw roleResult.error;
    if (roleResult.data) {
      eventId = String(roleResult.data.event_id);
      roles = [roleResult.data];
    }
  }
  operation = 'parse participant registration templates';
  const candidates = roles.map((role: any) => ({ role, template: asRecord(parseJsonValue(role.registration_template)) }))
    .filter((item: any) => item.template && (Array.isArray(item.template.pages) || Array.isArray(item.template.questions)));
  if (!candidates.length) return null;

  // Event-wide registration forms need the category question to select a role.
  // Prefer the most complete template when role rows carry nearly identical copies.
  const score = (template: any) => {
    const normalizedForm = normalizePreRegistrationTemplateResponse({ data: { eventId, registration_template: template } }, eventId);
    const questions = collectQuestions(normalizedForm?.data?.pages || []);
    return questions.filter((question: any) => /^day_[123]_session_id$/i.test(String(question.id || ''))).length * 10
      + (questions.some((question: any) => /^(participant_category|category)$/i.test(String(question.id || '')) || /participant category/i.test(String(question.label || ''))) ? 5 : 0)
      - (roles.length > 1 && questions.some((question: any) => /student.?number/i.test(`${question.id} ${question.label}`)) ? 2 : 0)
      + questions.length / 1000;
  };
  operation = 'normalize selected participant registration template';
  candidates.sort((left: any, right: any) => score(right.template) - score(left.template));
  const selected = candidates[0];
  const fallbackRoleId = roles.length === 1 ? String(selected.role.id) : eventId;
  const normalizedForm = normalizePreRegistrationTemplateResponse({
    data: {
      eventId,
      roleId: fallbackRoleId,
      registration_template: selected.template,
      required_fields: selected.role.required_fields,
    },
  }, fallbackRoleId);
  return { eventId, roleId: fallbackRoleId, form: normalizedForm?.data || null };
  } catch (caught) {
    const source = caught as any;
    const error = new Error(String(source?.message || 'Unable to load participant registration template.')) as Error & Record<string, any>;
    error.name = String(source?.name || 'RegistrationTemplateLoadError');
    error.operation = source?.operation || operation;
    for (const key of ['code', 'details', 'hint', 'status', 'statusCode', 'constraint', 'table', 'column']) {
      if (source?.[key] !== undefined) error[key] = source[key];
    }
    error.cause = caught;
    throw error;
  }
}

function normalizeWalkInQuestionList(items: any[], pageIndex: number, inheritedShowIf?: any, inheritedRequired = false): any[] {
  const combineConditions = (parent: any, own: any) => {
    const conditions = [parent, own].filter(Boolean).flatMap(condition => Array.isArray(condition?.all) ? condition.all : [condition]);
    return conditions.length > 1 ? { all: conditions } : conditions[0];
  };
  const normalizeCondition = (condition: any): any => {
    if (!condition || typeof condition !== 'object') return condition;
    if (Array.isArray(condition.all)) return { ...condition, all: condition.all.map(normalizeCondition) };
    if (Array.isArray(condition.any)) return { ...condition, any: condition.any.map(normalizeCondition) };
    const id = String(condition.questionId ?? condition.question_id ?? '').replace(/^metadata\./, '');
    return { ...condition, questionId: id };
  };
  return (items || []).flatMap((item: any, index: number) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const showIf = normalizeCondition(combineConditions(inheritedShowIf, item.showIf ?? item.show_if));
    const children = Array.isArray(item.questions) ? item.questions : Array.isArray(item.sections) ? item.sections : null;
    const required = item.required ?? item.is_required ?? item.isRequired ?? inheritedRequired;
    if (children) {
      const heading = item.title || item.description ? [{
        id: String(item.id ?? `walkin_group_${pageIndex}_${index}`).replace(/^metadata\./, ''),
        type: 'header', label: item.title ?? '', description: item.description ?? item.subtitle,
        required: false, ...(showIf ? { showIf } : {}),
      }] : [];
      return [...heading, ...normalizeWalkInQuestionList(children, pageIndex, showIf, required)];
    }
    return [{
      ...item,
      id: String(item.id ?? item.field ?? item.key ?? item.name ?? `walkin_${pageIndex}_${index}`).replace(/^metadata\./, ''),
      label: item.label ?? item.title ?? item.header ?? item.prompt ?? '',
      type: item.type ?? item.question_type ?? item.questionType ?? item.input_type ?? item.field_type ?? 'text',
      required,
      options: item.options ?? item.choices ?? [],
      statements: item.statements ?? item.rows ?? [],
      hasOther: item.hasOther ?? item.has_other ?? false,
      ...(showIf ? { showIf } : {}),
    }];
  });
}

function normalizeWalkInTemplate(value: unknown): any | null {
  let parsed: any = parseJsonValue(value);
  for (let depth = 0; depth < 4 && parsed && typeof parsed === 'object'; depth++) {
    const nested = parsed.walkin_template ?? parsed.walkInTemplate ?? parsed.template ?? parsed.data;
    if (!nested || nested === parsed) break;
    parsed = parseJsonValue(nested);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  let pageSource: any[];
  if (Array.isArray(parsed.pages)) pageSource = parsed.pages;
  else if (Array.isArray(parsed.questions)) {
    const grouped = parsed.questions.some((item: any) => Array.isArray(item?.questions) || Array.isArray(item?.sections));
    pageSource = grouped ? parsed.questions : [{ id: 'walkin_page_1', title: parsed.title, description: parsed.description ?? parsed.instructions, questions: parsed.questions }];
  } else if (Array.isArray(parsed.sections)) pageSource = parsed.sections;
  else return null;
  const pages = pageSource.map((page: any, index: number) => ({
    ...page,
    id: String(page?.id ?? page?.key ?? `walkin_page_${index + 1}`),
    title: page?.title ?? page?.section_title ?? '',
    description: page?.description ?? page?.instructions ?? page?.subtitle ?? '',
    questions: normalizeWalkInQuestionList(
      Array.isArray(page?.questions) ? page.questions : Array.isArray(page?.sections) ? page.sections : [],
      index,
      page?.showIf ?? page?.show_if,
      page?.required ?? page?.is_required ?? false,
    ),
  }));
  return { ...parsed, title: parsed.title ?? '', description: parsed.description ?? parsed.instructions ?? '', pages };
}

function walkInQuestionPurpose(question: any): 'full_name' | 'email' | 'role_id' | 'student_number' | '' {
  const identity = [question?.field, question?.name, question?.key, question?.id, question?.label]
    .filter(Boolean).join(' ').toLowerCase().replace(/[^a-z0-9]+/g, '_');
  if (/full_name|participant_name|attendee_name/.test(identity) || /full\s+name/.test(String(question?.label || '').toLowerCase())) return 'full_name';
  if (/email/.test(identity)) return 'email';
  if (/student.*(number|no|id)|studentnumber/.test(identity)) return 'student_number';
  if (/role_id|participant_category|participant_type|category/.test(identity) || /participant\s+(category|type)/i.test(String(question?.label || ''))) return 'role_id';
  return '';
}

function normalizeRoleMatch(value: unknown) {
  return String(value ?? '').trim().toLowerCase().normalize('NFKC').replace(/[–—−]/g, '-').replace(/[^a-z0-9]+/g, ' ').trim();
}

function hydrateWalkInRoleOptions(template: any, roles: any[]) {
  const questions = (template.pages || []).flatMap((page: any) => page.questions || []);
  for (const question of questions) {
    if (walkInQuestionPurpose(question) !== 'role_id' || !Array.isArray(question.options)) continue;
    question.options = question.options.map((raw: any) => {
      const label = typeof raw === 'string' || typeof raw === 'number'
        ? String(raw) : String(raw?.label ?? raw?.name ?? raw?.title ?? raw?.value ?? raw?.id ?? '');
      const explicitRoleId = typeof raw === 'object' && raw ? String(raw.role_id ?? raw.roleId ?? raw.role?.id ?? '') : '';
      let matched = roles.find((role: any) => String(role.id) === explicitRoleId || String(role.id) === String(typeof raw === 'object' && raw ? raw.value ?? '' : raw));
      if (!matched) {
        const optionName = normalizeRoleMatch(label);
        const configuredRole = (Array.isArray(template.roles) ? template.roles : []).find((item: any) =>
          normalizeRoleMatch(item?.label ?? item?.name ?? item?.title ?? item?.value) === optionName
          || String(item?.value ?? '') === String(typeof raw === 'object' && raw ? raw.value ?? '' : raw));
        const configuredId = String(configuredRole?.role_id ?? configuredRole?.roleId ?? configuredRole?.id ?? '');
        matched = roles.find((role: any) => String(role.id) === configuredId);
        if (!matched && configuredRole) {
          const configuredName = normalizeRoleMatch(configuredRole.role_name ?? configuredRole.roleName ?? configuredRole.role);
          matched = roles.find((role: any) => normalizeRoleMatch(role.name) === configuredName);
        }
        const exact = roles.filter((role: any) => normalizeRoleMatch(role.name) === optionName);
        const containing = roles.filter((role: any) => {
          const roleName = normalizeRoleMatch(role.name);
          return roleName && (optionName === roleName || optionName.endsWith(` ${roleName}`));
        });
        const matches = exact.length ? exact : containing;
        if (!matched && matches.length === 1) [matched] = matches;
      }
      if (!matched) return typeof raw === 'object' && raw ? raw : { value: label, label };
      return { ...(typeof raw === 'object' && raw ? raw : {}), value: String(matched.id), label };
    });
  }
  const roleQuestion = questions.find((question: any) => walkInQuestionPurpose(question) === 'role_id');
  const roleConfigurations = Array.isArray(template.roles) ? template.roles : [];
  for (const configuredRole of roleConfigurations) {
    const roleTemplateSource = configuredRole?.walkin_template ?? configuredRole?.registration_template ?? configuredRole?.template
      ?? (Array.isArray(configuredRole?.questions) ? configuredRole : null);
    if (!roleTemplateSource) continue;
    const configuredId = String(configuredRole?.role_id ?? configuredRole?.roleId ?? configuredRole?.id ?? '');
    const configuredName = normalizeRoleMatch(configuredRole?.role_name ?? configuredRole?.roleName ?? configuredRole?.name ?? configuredRole?.label ?? configuredRole?.role);
    const eventRole = roles.find((role: any) => String(role.id) === configuredId || normalizeRoleMatch(role.name) === configuredName);
    if (!eventRole || !roleQuestion) continue;
    const nestedTemplate = normalizeWalkInTemplate(roleTemplateSource);
    if (!nestedTemplate?.pages?.length) continue;
    const condition = { questionId: String(roleQuestion.id), equals: String(eventRole.id) };
    for (const page of nestedTemplate.pages) {
      const ownCondition = page.showIf ?? page.show_if;
      const pageCondition = ownCondition ? { all: [condition, ownCondition] } : condition;
      template.pages.push({
        ...page,
        id: `walkin_role_${eventRole.id}_${page.id}`,
        questions: (page.questions || []).map((question: any) => ({
          ...question,
          showIf: question.showIf || question.show_if
            ? { all: [pageCondition, question.showIf ?? question.show_if] }
            : pageCondition,
        })),
      });
    }
  }
  return template;
}

export const getEventWorkspaceRoleForm = async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const roleId = String(req.params.roleId);
  const type = String(req.query.type || '');
  if (!['pre-registration', 'attendance', 'evaluation', 'walk-in'].includes(type)) return res.status(400).json({ message: 'The requested form type is not supported.' });
  if (!UUID_PATTERN.test(roleId) && type !== 'evaluation') return res.status(400).json({ message: type === 'attendance' ? 'Invalid session ID.' : 'Invalid participant category ID.' });
  try {
    if (type === 'attendance') {
      const attendanceForm = await resolveAttendanceForm(roleId);
      return res.status(200).json(attendanceForm);
    }
    if (type === 'evaluation') {
      const data = await resolveEvaluationTemplate('', { sessionId: roleId });
      return res.status(200).json({ data });
    }
    if (type === 'walk-in') {
      const { data: event, error: eventError } = await attendanceSupabase.from('events')
        .select('id,name,event_mode,lifecycle,timezone,walkin_open,walkin_template').eq('id', roleId).maybeSingle();
      if (eventError) throw eventError;
      if (!event || event.event_mode !== 'scheduled' || event.lifecycle === 'draft') return res.status(404).json({ message: 'This walk-in form is unavailable.' });
      if (event.lifecycle === 'archived' || event.walkin_open !== true) return res.status(410).json({ message: 'Walk-in check-in is closed.' });
      const walkinTemplate = normalizeWalkInTemplate(event.walkin_template);
      if (!walkinTemplate || !walkinTemplate.pages.length) return res.status(404).json({ message: 'A walk-in form has not been configured for this event.' });
      const [rolesResult, venuesResult, sessionsResult] = await Promise.all([
        attendanceSupabase.from('event_roles').select('id,name,student_priority,registration_capacity').eq('event_id', roleId).order('name'),
        attendanceSupabase.from('event_venues').select('id,name,capacity,role_caps').eq('event_id', roleId).order('name'),
        attendanceSupabase.from('event_schedule').select('id,venue_id,title,starts_at,ends_at,checkin_opens_at,attendance_open_override,capacity,role_caps,checkins:event_checkins(count)')
          .eq('event_id', roleId).order('starts_at'),
      ]);
      const lookupError = rolesResult.error || venuesResult.error || sessionsResult.error;
      if (lookupError) throw lookupError;
      const venues = venuesResult.data || [];
      const venueNames = new Map(venues.map(venue => [String(venue.id), venue.name]));
      const now = Date.now();
      const timezone = event.timezone || 'Asia/Manila';
      const localDateKey = (value: string | Date) => new Intl.DateTimeFormat('en-CA', {
        timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
      }).format(value instanceof Date ? value : new Date(value));
      const allSessions = sessionsResult.data || [];
      const todayKey = localDateKey(new Date(now));
      const scheduledDays = [...new Set(allSessions.map(session => localDateKey(String(session.starts_at))))].sort();
      const dayNumberByDate = new Map(scheduledDays.map((date, index) => [date, index + 1]));
      const todayDayNumber = dayNumberByDate.get(todayKey) ?? null;
      const currentDay = todayDayNumber
        ? { number: todayDayNumber, date: todayKey, label: `Day ${todayDayNumber}` }
        : null;
      const openSessions = allSessions.filter(session => {
        const isOpen = session.attendance_open_override !== null && session.attendance_open_override !== undefined
          ? session.attendance_open_override === true
          : (() => {
            const opensAt = Date.parse(String(session.checkin_opens_at || ''));
            const endsAt = Date.parse(String(session.ends_at || ''));
            return Number.isFinite(opensAt) && Number.isFinite(endsAt) && now >= opensAt && now < endsAt;
          })();
        if (!isOpen) return false;
        const sessionEndDay = localDateKey(String(session.ends_at || session.starts_at));
        return !(sessionEndDay < todayKey);
      }).map(session => {
        const checkedIn = Number(session.checkins?.[0]?.count || 0);
        const capacity = Number(session.capacity || 0);
        const remainingSeats = Math.max(0, capacity - checkedIn);
        const date = localDateKey(String(session.starts_at));
        const dayNumber = dayNumberByDate.get(date) ?? null;
        return { id: session.id, title: session.title, venue: venueNames.get(String(session.venue_id)) || null,
          startsAt: session.starts_at, endsAt: session.ends_at, date, dayNumber,
          dayLabel: dayNumber ? `Day ${dayNumber}` : null, capacity, checkedIn, remainingSeats,
          full: capacity > 0 && remainingSeats === 0, role_caps: session.role_caps };
      });
      const { walkin_template: _storedTemplate, ...eventSummary } = event;
      return res.status(200).json({ data: { event: eventSummary, walkin_template: hydrateWalkInRoleOptions(walkinTemplate, rolesResult.data || []), roles: rolesResult.data || [], venues, currentDay, requireSessionSelection: openSessions.length > 1, openSessions } });
    }
    if (type === 'pre-registration') {
      const databaseForm = await loadDatabaseRegistrationTemplate(roleId);
      if (databaseForm?.form) {
        databaseForm.form.pages = await hydrateRegistrationSessionOptions(databaseForm.eventId, databaseForm.form.pages, databaseForm.form.sessionChoices);
        return res.status(200).json({ data: databaseForm.form });
      }
    }
    const result = await callZapRoll(`/api/event-workspace/forms/${encodeURIComponent(roleId)}?type=${encodeURIComponent(type)}`);
    if (result.status === 200 && type === 'pre-registration') {
      const normalizedBody = normalizePreRegistrationTemplateResponse(result.body, roleId);
      if (!normalizedBody) return res.status(502).json({ message: 'ZapRoll returned an unsupported registration template structure.' });
      let sessionChoices = normalizedBody.data.sessionChoices;
      if (!Array.isArray(sessionChoices) && collectQuestions(normalizedBody.data.pages).some(question => /^day_[123]_session_id$/i.test(String(question.id || '')))) {
        const configResult = await callZapRoll(`/api/event-workspace/${encodeURIComponent(normalizedBody.data.eventId || roleId)}/config?form=pre-registration`);
        sessionChoices = configResult.status === 200
          ? await resolveEventSessionChoices(String(normalizedBody.data.eventId || roleId), configResult.body?.data?.sessionChoices)
          : [];
      }
      normalizedBody.data.pages = await hydrateRegistrationSessionOptions(String(normalizedBody.data.eventId || roleId), normalizedBody.data.pages, sessionChoices);
      return res.status(200).json(normalizedBody);
    }
    if (result.status === 200 && type === 'evaluation') {
      const normalizedBody = normalizePreRegistrationTemplateResponse(result.body, roleId);
      if (!normalizedBody) return res.status(502).json({ message: 'ZapRoll returned an unsupported evaluation template structure.' });
      const data = normalizedBody.data;
      data.sessionId = String(data.sessionId ?? data.session_id ?? data.id ?? roleId);
      data.id = String(data.id ?? data.sessionId);
      data.type = 'evaluation';
      if (!data.eventId) return res.status(502).json({ message: 'ZapRoll evaluation form is missing its event ID.' });
      if (data.sessionId !== roleId) return res.status(404).json({ message: 'ZapRoll evaluation form does not match the requested session.' });
      return res.status(200).json(normalizedBody);
    }
    return sendUpstreamResponse(res, result);
  } catch (error) {
    const status = Number((error as any)?.status);
    if (status >= 400 && status <= 599) return res.status(status).json({ message: (error as Error).message });
    console.error(type === 'attendance' ? 'Attendance schedule form request failed.' : 'ZapRoll role form request failed.', { code: String((error as any)?.code || 'UPSTREAM_ERROR') });
    return res.status(503).json({ message: 'Unable to reach the registration service.' });
  }
};

const isEmpty = (value: unknown) => value === undefined || value === null || (typeof value === 'string' && value.trim() === '') || (Array.isArray(value) && value.length === 0);
const normalized = (value: unknown) => String(value ?? '').trim().toLowerCase();

function questionOptions(question: any): Array<{ value: string; label: string }> {
  const configuredOptions = Array.isArray(question?.options) ? question.options : [];
  const options: Array<{ value: string; label: string }> = configuredOptions.map((option: any) => {
    if (typeof option === 'string') return { value: option, label: option };
    const sessionField = /^day_.*_session_id$/i.test(String(question.id || ''));
    const value = String((sessionField ? option?.session_id : undefined) ?? option?.value ?? option?.session_id ?? option?.id ?? option?.label ?? '');
    return { value, label: String(option?.label ?? option?.name ?? value) };
  }).filter((option: { value: string }) => option.value !== '');
  if (question?.hasOther && !options.some(option => ['other', 'others'].includes(normalized(option.value)) || ['other', 'others'].includes(normalized(option.label)))) {
    options.push({ value: 'other', label: 'Other' });
  }
  return options;
}

function isOtherAnswer(question: any, answer: unknown) {
  const values = Array.isArray(answer) ? answer : [answer];
  const options = questionOptions(question);
  return values.some(value => ['other', 'others'].includes(normalized(value)) || options.some(option =>
    ['other', 'others'].includes(normalized(option.label)) && (String(value) === option.value || String(value) === option.label)
  ));
}

function canonicalConsent(question: any, answer: unknown): 'agree' | 'decline' | '' {
  const raw = normalized(answer);
  if (raw === 'agree' || raw === 'decline') return raw;
  const option = questionOptions(question).find(item => item.value === String(answer) || item.label === String(answer));
  if (!option) return '';
  const text = normalized(`${option.value} ${option.label}`);
  if (/\b(do not|don't|decline|disagree|reject|no)\b/.test(text)) return 'decline';
  if (/\b(agree|accept|consent|yes)\b/.test(text)) return 'agree';
  return '';
}

function collectQuestions(pages: any[]): any[] {
  return (pages || []).flatMap(page => Array.isArray(page?.questions) ? page.questions : []);
}

function collectTemplateQuestionNodes(template: unknown): any[] {
  let parsed: any = template;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch { return []; }
  }
  const questions: any[] = [];
  const combineConditions = (parent: any, own: any) => {
    const conditions = [parent, own].filter(Boolean).flatMap(condition => Array.isArray(condition?.all) ? condition.all : [condition]);
    return conditions.length > 1 ? { all: conditions } : conditions[0];
  };
  const visit = (node: any, inheritedIf?: any, inheritedRequired = false): void => {
    if (Array.isArray(node)) { node.forEach(item => visit(item, inheritedIf, inheritedRequired)); return; }
    if (!node || typeof node !== 'object') return;
    const ownIf = node.showIf ?? node.show_if;
    const showIf = combineConditions(inheritedIf, ownIf);
    const required = node.required ?? node.is_required ?? node.isRequired ?? inheritedRequired;
    const children = Array.isArray(node.questions) ? node.questions : Array.isArray(node.sections) ? node.sections : null;
    if (children) {
      visit(children, showIf, required);
      return;
    }
    if (node.id || node.field || node.name) questions.push({
      ...node,
      id: String(node.id ?? node.field ?? node.name).replace(/^metadata\./, ''),
      required,
      ...(showIf ? { showIf } : {}),
    });
    if (Array.isArray(node.pages)) visit(node.pages, showIf, required);
    if (node.template && node.template !== node) visit(node.template, showIf, required);
    if (node.data && node.data !== node) visit(node.data, showIf, required);
    if (node.attendance_template && node.attendance_template !== node) visit(node.attendance_template, showIf, required);
  };
  visit(parsed);
  return questions;
}

function normalizeNamedAnswers(answers: unknown, template: unknown): Record<string, unknown> {
  const normalized = normalizeParticipantNameFields(answers && typeof answers === 'object' && !Array.isArray(answers) ? answers : {}) as Record<string, unknown>;
  for (const question of collectTemplateQuestionNodes(template)) {
    const id = String(question.id || question.field || question.name || '');
    if (!id) continue;
    if (!questionIsVisible(question, normalized)) {
      delete normalized[id];
      delete normalized[`${id}_other`];
      continue;
    }
    if (id && isParticipantNameQuestion(question) && typeof normalized[id] === 'string') {
      normalized[id] = normalizeParticipantName(normalized[id]);
    }
    if (question.required !== true && isEmpty(normalized[id])) delete normalized[id];
    if (question.hasOther && isEmpty(normalized[`${id}_other`])) delete normalized[`${id}_other`];
  }
  return normalized;
}

function validateTemplateRequiredAnswers(answers: Record<string, unknown>, template: unknown) {
  const errors: Record<string, string> = {};
  for (const question of collectTemplateQuestionNodes(template)) {
    const id = String(question.id || question.field || question.name || '');
    if (!id || question.required !== true || normalized(question.type) === 'header' || !questionIsVisible(question, answers)) continue;
    const value = answers[id];
    if (normalized(question.type) === 'privacy') {
      const consent = normalized(value);
      if (!(value === true || consent === 'agree' || consent === 'i agree')) errors[id] = 'Please confirm the privacy notice.';
      continue;
    }
    if (isEmpty(value)) {
      errors[id] = `${question.label || id} is required.`;
      continue;
    }
    if (normalized(question.type) === 'likert' && Array.isArray(question.statements)) {
      const response = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
      if (question.statements.some((_: unknown, index: number) => isEmpty(response[String(index)]))) errors[id] = 'Answer each statement.';
    }
  }
  return errors;
}

function questionIsVisible(question: any, answers: Record<string, unknown>) {
  const condition = question?.showIf ?? question?.show_if;
  if (!condition) return true;
  const matches = (item: any): boolean => {
    if (!item) return true;
    if (Array.isArray(item.all)) return item.all.every(matches);
    if (Array.isArray(item.any)) return item.any.some(matches);
    const value = answers[String(item.questionId ?? item.question_id ?? '').replace(/^metadata\./, '')];
    const expected = item.equals ?? item.value;
    return Array.isArray(value) ? value.some(answer => String(answer) === String(expected)) : String(value ?? '') === String(expected ?? '');
  };
  return matches(condition);
}

function isParticipantNameQuestion(question: any) {
  return isParticipantNameField([question?.id, question?.field, question?.name, question?.label].filter(Boolean).join(' '));
}

function questionRegex(question: any): RegExp | null {
  const raw = question?.pattern ?? question?.validation?.pattern ?? question?.config?.pattern;
  const source = typeof raw === 'string' ? raw : raw && typeof raw === 'object' ? raw.value ?? raw.regex : undefined;
  if (typeof source !== 'string' || !source) return null;
  try { return new RegExp(source); } catch { return null; }
}

function validateMetadata(template: any, sourceMetadata: unknown, selectedCategory: any = null) {
  const errors: Record<string, string> = {};
  const metadata = sourceMetadata && typeof sourceMetadata === 'object' && !Array.isArray(sourceMetadata)
    ? normalizeParticipantNameFields(sourceMetadata) as Record<string, unknown>
    : {};
  const questions = collectQuestions(template.data.pages);
  const isSummit = String(template?.data?.eventId || '').toLowerCase() === CCS_SUMMIT_EVENT_ID;
  for (const question of questions) {
    const id = String(question?.id || '');
    if (id && isParticipantNameQuestion(question) && typeof metadata[id] === 'string') {
      metadata[id] = normalizeParticipantName(metadata[id]);
    }
  }
  const openingGroupSelected = isOpeningSessionsGroupChoice(metadata.day_1_session_id);
  const studentNumberQuestion = questions.find(question => /student.?number/i.test(`${question?.id || ''} ${question?.label || ''}`));
  if (studentNumberQuestion?.id && !isEmpty(metadata[String(studentNumberQuestion.id)])) {
    metadata.student_number = String(metadata[String(studentNumberQuestion.id)]).trim();
  }
  const privacyQuestion = questions.find(question => question.id === 'privacy_acknowledgment');
  if (!isEmpty(metadata.privacy_acknowledgment)) {
    const consent = canonicalConsent(privacyQuestion, metadata.privacy_acknowledgment);
    if (consent) metadata.privacy_acknowledgment = consent;
  }
  const allowedKeys = new Set<string>([
    ...questions.map(question => String(question.id || '')).filter(Boolean),
    'participant_category',
  ]);
  if (studentNumberQuestion) allowedKeys.add('student_number');
  for (const question of questions) {
    if (question.hasOther && question.id) allowedKeys.add(`${question.id}_other`);
  }
  for (const key of Object.keys(metadata)) {
    if (!allowedKeys.has(key)) delete metadata[key];
  }
  for (const question of questions) {
    if (question.id && !questionIsVisible(question, metadata)) {
      delete metadata[String(question.id)];
      delete metadata[`${question.id}_other`];
      if (question === studentNumberQuestion) delete metadata.student_number;
    }
  }

  // Keep the current day_N_session_id fields and also populate the legacy
  // shape consumed by existing event_participants database validation/triggers.
  // Existing rows store these UUIDs in session_selections and their labels in
  // day_N_session_preference; omitting that shape makes a valid selection look
  // like no session was chosen at insert time.
  const sessionSelections: Record<string, string | string[]> = {};
  const resolvedSessionIds: string[] = [];
  const resolveChoiceIds = (question: any, raw: unknown) => {
    const values = Array.isArray(raw) ? raw : [raw];
    const resolved = values.map(value => {
      const option = questionOptions(question).find(item => normalizeSessionLabel(item.value) === normalizeSessionLabel(value)
        || normalizeSessionLabel(item.label) === normalizeSessionLabel(value));
      const candidate = String(option?.value || '').trim();
      return UUID_PATTERN.test(candidate) ? candidate : '';
    });
    return { ids: [...new Set(resolved.filter(Boolean))], valid: resolved.every(Boolean) };
  };
  const isConfiguredOptOut = (question: any, value: unknown) => {
    const option = questionOptions(question).find(item => normalizeSessionLabel(item.value) === normalizeSessionLabel(value)
      || normalizeSessionLabel(item.label) === normalizeSessionLabel(value));
    return Boolean(option && (isSessionOptOutLabel(option.label) || isSessionOptOutLabel(option.value)));
  };
  for (const day of [1, 2, 3]) {
    const key = `day_${day}_session_id`;
    const rawValue = metadata[key];
    const question = questions.find(item => String(item.id || '').toLowerCase() === key);
    if (!question || !questionIsVisible(question, metadata) || isEmpty(rawValue)) continue;
    if (day === 1 && isOpeningSessionsGroupChoice(rawValue)) continue;
    if (isConfiguredOptOut(question, rawValue)) {
      delete metadata[key];
      continue;
    }
    const resolved = resolveChoiceIds(question, rawValue);
    const sessionIds = resolved.ids;
    if (!resolved.valid) errors[key] = `Choose a listed session for Day ${day}.`;
    if (sessionIds.length) {
      metadata[key] = sessionIds[0];
      sessionSelections[String(day)] = sessionIds.length === 1 ? sessionIds[0] : sessionIds;
      resolvedSessionIds.push(...sessionIds);
      const option = questionOptions(question).find(item => item.value === sessionIds[0]);
      if (option?.label) metadata[`day_${day}_session_preference`] = option.label;
    }
  }
  const openingQuestion = questions.find(item => String(item.id || '').toLowerCase() === 'day_1_opening_sessions');
  const openingSelection = metadata.day_1_opening_sessions;
  if (openingQuestion && !isEmpty(openingSelection)) {
    const resolved = resolveChoiceIds(openingQuestion, openingSelection);
    const sessionIds = resolved.ids;
    if (!resolved.valid) errors.day_1_opening_sessions = 'Choose one or more listed opening sessions.';
    metadata.day_1_opening_sessions = sessionIds;
    if (sessionIds.length) {
      sessionSelections['1'] = sessionIds.length === 1 ? sessionIds[0] : sessionIds;
      resolvedSessionIds.push(...sessionIds);
      const labels = sessionIds.map(id => questionOptions(openingQuestion).find(option => option.value === id)?.label || id);
      metadata.day_1_session_preference = labels.join('; ');
    }
  }
  const uniqueSessionIds = [...new Set(resolvedSessionIds)];
  if (isSummit && uniqueSessionIds.length === 0) {
    errors.session_selection = 'Choose at least one session across Day 1 to Day 3.';
  }
  if (uniqueSessionIds.length) metadata.session_ids = uniqueSessionIds;
  if (Object.keys(sessionSelections).length) metadata.session_selections = sessionSelections;

  for (const question of questions) {
    const isSummitSessionQuestion = isSummit && /^day_[123]_session_id$/i.test(String(question.id || ''));
    if (question.id && question.required === true && !isSummitSessionQuestion && String(question.type).toLowerCase() !== 'header' && questionIsVisible(question, metadata)
      && !(String(question.id).toLowerCase() === 'day_1_session_id' && openingGroupSelected)
      && isEmpty(metadata[String(question.id)])) {
      errors[String(question.id)] = `${question.label || String(question.id)} is required.`;
    }
  }
  if (selectedCategory && isEmpty(metadata.participant_category)) errors.participant_category = 'Choose a participant category.';

  for (const question of questions) {
    const id = String(question.id || '');
    if (!id) continue;
    if (!questionIsVisible(question, metadata)) {
      delete metadata[id];
      delete metadata[`${id}_other`];
      if (question === studentNumberQuestion) delete metadata.student_number;
      continue;
    }
    if (normalized(question.type) === 'header' || isEmpty(metadata[id])) continue;
    const identity = [id, question.field, question.name, question.label, question.type, question.subtype, question.input_type, question.inputType]
      .filter(Boolean).join(' ').toLowerCase().replace(/[\s-]+/g, '_');
    const value = String(metadata[id]).trim();
    const isStudentNumber = /student.?number|student.?id/.test(identity);
    if (isStudentNumber && /^(?:na|n\/a)$/i.test(value)) continue;
    const isPhone = /(?:^|_)(?:contact_number|mobile(?:_number)?|phone(?:_number)?|telephone|tel)(?:$|_)/.test(identity)
      || /(?:^|\s)(?:tel|phone|mobile|telephone)(?:$|\s)/.test(identity);
    const isEmail = normalized(question.type) === 'email' || normalized(question.subtype) === 'email' || /email/.test(identity);
    if (isPhone && !/^\d{11}$/.test(value)) {
      errors[id] = 'Enter an 11-digit contact number.';
      continue;
    }
    if (isEmail && !EMAIL_PATTERN.test(value)) {
      errors[id] = 'Enter a valid email address.';
      continue;
    }
    const minLength = Number(question.minLength ?? question.min_length ?? question.validation?.minLength ?? question.config?.minLength);
    const maxLength = Number(question.maxLength ?? question.max_length ?? question.validation?.maxLength ?? question.config?.maxLength);
    if (Number.isFinite(minLength) && minLength > 0 && value.length < minLength) {
      errors[id] = `Enter at least ${minLength} characters.`;
      continue;
    }
    if (Number.isFinite(maxLength) && maxLength > 0 && value.length > maxLength) {
      errors[id] = `Enter no more than ${maxLength} characters.`;
      continue;
    }
    const pattern = questionRegex(question);
    if (pattern && !pattern.test(value)) {
      errors[id] = typeof question.pattern?.message === 'string' ? question.pattern.message
        : typeof question.validation?.message === 'string' ? question.validation.message : 'Enter a value in the required format.';
      continue;
    }
    if (normalized(question.type) === 'likert' && Array.isArray(question.statements)) {
      const answer = metadata[id];
      if (!answer || typeof answer !== 'object' || Array.isArray(answer)) {
        errors[id] = 'Answer each statement.';
        continue;
      }
      const entries = answer as Record<string, unknown>;
      if (question.required === true && (!question.statements.length || question.statements.some((_: unknown, index: number) => isEmpty(entries[String(index)])))) {
        errors[id] = 'Answer each statement.';
      }
      const scaleOptions = questionOptions(question);
      if (scaleOptions.length && Object.values(entries).some(value => !isEmpty(value) && !scaleOptions.some(option => option.value === String(value) || option.label === String(value)))) {
        errors[id] = 'Select a valid response for each statement.';
      }
      continue;
    }
    if (normalized(question.type) === 'rating') {
      const options = questionOptions(question);
      const value = String(metadata[id]);
      const valid = options.length
        ? options.some(option => option.value === value || option.label === value)
        : Number.isFinite(Number(value)) && Number(value) >= 1 && Number(value) <= 5;
      if (!valid) errors[id] = 'Choose a valid rating.';
      continue;
    }
    const options = questionOptions(question);
    // Privacy consent is canonicalized to "agree"/"decline" above. Its configured
    // display labels (for example, "I agree") are not the canonical payload values,
    // so validate it through the consent policy below instead of ordinary choices.
    if (id !== 'privacy_acknowledgment' && options.length && (['radio', 'choice', 'dropdown', 'select', 'checkbox'].includes(normalized(question.type))
      || Boolean(question.allowMultiple ?? question.allow_multiple))) {
      const values = Array.isArray(metadata[id]) ? metadata[id].map(String) : [String(metadata[id])];
      if (values.some(value => !options.some(option => option.value === value || option.label === value))) {
        errors[id] = 'Select a valid option.';
        continue;
      }
      if (question.required === true && (question.hasOther || id === 'referral_source') && isOtherAnswer(question, metadata[id])) {
        const otherKey = `${id}_other`;
        if (isEmpty(metadata[otherKey])) errors[otherKey] = 'Please provide the other option.';
      }
    }
  }

  const privacy = normalized(metadata.privacy_acknowledgment);
  if (privacy && !['agree', 'i agree', 'decline', 'i do not agree'].includes(privacy)) {
    errors.privacy_acknowledgment = 'Choose agree or decline for the privacy notice.';
  } else if (privacyQuestion?.required === true && (privacy === 'decline' || privacy === 'i do not agree')) {
    errors.privacy_acknowledgment = 'You must agree to the privacy notice to complete registration.';
  }

  for (const [key, value] of Object.entries(metadata)) {
    if (/^(student_number|.*(?:contact|phone|mobile|telephone).*)$/i.test(key) && value !== undefined && value !== null) {
      metadata[key] = String(value);
    }
  }

  for (const question of questions) {
    const id = String(question?.id || '');
    const optional = question.required !== true || (isSummit && /^day_[123]_session_id$/i.test(id));
    if (optional && isEmpty(metadata[id])) delete metadata[id];
    if (question.hasOther && isEmpty(metadata[`${id}_other`])) delete metadata[`${id}_other`];
  }
  if (openingGroupSelected) {
    const openingIds = sessionSelections['1'];
    const firstOpeningId = Array.isArray(openingIds) ? openingIds[0] : openingIds;
    if (firstOpeningId) metadata.day_1_session_id = firstOpeningId;
  }

  return { metadata, errors };
}

export const submitPreRegistration = async (req: Request, res: Response) => {
  const eventId = String(req.params.eventId);
  if (!UUID_PATTERN.test(eventId)) return res.status(400).json({ message: 'Invalid event ID.' });

  let fullName = normalizeParticipantName(req.body?.full_name);
  let email = String(req.body?.email || '').trim().toLowerCase();
  let roleId = String(req.body?.role_id || '').trim();
  if (email && !EMAIL_PATTERN.test(email)) return res.status(400).json({ message: 'Enter a valid email address.', fields: { email: 'Enter a valid email address.' } });
  if (roleId && !UUID_PATTERN.test(roleId)) return res.status(400).json({ message: 'Choose a valid participant category.', fields: { role_id: 'Participant category is invalid.' } });
  const submittedMetadata = req.body?.metadata && typeof req.body.metadata === 'object' && !Array.isArray(req.body.metadata)
    ? { ...(req.body.metadata as Record<string, unknown>) }
    : {};
  const privacyNoticeVersion = config.zaproll.privacyNoticeVersion.trim();
  let failureStage = 'registration request preparation';

  try {
    failureStage = 'load event registration configuration';
    const configResult = await callZapRoll(`/api/event-workspace/${encodeURIComponent(eventId)}/config?form=pre-registration`);
    if (configResult.status === 410 || configResult.body?.data?.event?.pre_reg_open === false) {
      return res.status(410).json({ message: 'Pre-registration is closed.' });
    }
    if (configResult.status !== 200) return sendUpstreamResponse(res, configResult);

    const event = configResult.body?.data?.event;
    const roles = configResult.body?.data?.roles;
    failureStage = 'resolve event session choices';
    const sessionChoices = await resolveEventSessionChoices(eventId, configResult.body?.data?.sessionChoices);
    const availableRoles = Array.isArray(roles) ? roles : [];
    const categories = Array.isArray(configResult.body?.data?.participantCategories) ? configResult.body.data.participantCategories : [];
    if (!event || (event.id && String(event.id) !== eventId)) return res.status(400).json({ message: 'The event configuration does not match this submission.' });
    failureStage = 'normalize event registration template';
    const configTemplate = configResult.body?.data?.form
      ? normalizePreRegistrationTemplateResponse({ data: configResult.body.data.form }, eventId)
      : null;
    const configQuestions = collectQuestions(configTemplate?.data?.pages || []);
    const categoryQuestion = configQuestions.find(question => /^(participant_category|category)$/i.test(String(question?.id || ''))
      || /participant category/i.test(String(question?.label || '')));
    const roleQuestion = configQuestions.find(question => /^(role_id|participant_role|role)$/i.test(String(question?.id || ''))
      || /participant role/i.test(String(question?.label || '')));
    const categoryValue = String((categoryQuestion?.id && submittedMetadata[String(categoryQuestion.id)])
      ?? submittedMetadata.participant_category ?? submittedMetadata.category ?? '').trim();
    if (categoryValue && categoryQuestion?.id) submittedMetadata.participant_category = categoryValue;
    const selectedCategory = categories.find((category: any) => String(category.value).toLowerCase() === categoryValue.toLowerCase()
      || String(category.label || '').toLowerCase() === categoryValue.toLowerCase());
    const roleAnswer = String((roleQuestion?.id && submittedMetadata[String(roleQuestion.id)])
      ?? submittedMetadata.role_id ?? '').trim();
    const roleFromAnswer = availableRoles.find((role: any) => String(role.id) === roleAnswer
      || String(role.name || '').toLowerCase() === roleAnswer.toLowerCase());
    if (!roleId) roleId = String(selectedCategory?.roleId || roleFromAnswer?.id || '');
    if (!roleId && configTemplate?.data?.roleId && availableRoles.some((role: any) => String(role.id) === String(configTemplate.data.roleId))) {
      roleId = String(configTemplate.data.roleId);
    }
    if (!roleId && availableRoles.length === 1) roleId = String(availableRoles[0].id);
    if (!UUID_PATTERN.test(roleId)) {
      return res.status(400).json({ message: 'The registration template must provide a participant category or role answer.', fields: { [categoryQuestion?.id || roleQuestion?.id || 'participant_category']: 'Choose a participant category.' } });
    }
    const selectedRole = availableRoles.find((role: any) => String(role.id) === roleId);
    if (!selectedRole) return res.status(400).json({ message: 'The selected participant category is not available for this event.' });
    if (selectedCategory && String(selectedCategory.roleId) !== roleId) {
      return res.status(400).json({ message: 'The participant category does not match the selected role.', fields: { [categoryQuestion?.id || 'participant_category']: 'Choose a valid category.' } });
    }
    if (!categoryValue) {
      const onlyRoleCategory = categories.filter((category: any) => String(category.roleId) === roleId);
      if (onlyRoleCategory.length === 1) submittedMetadata.participant_category = onlyRoleCategory[0].value;
      else submittedMetadata.participant_category = selectedRole.name;
    }

    let template: any = null;
    // Resolve the selected role's current template from the same Supabase rows
    // used by the public form GET route. The event-wide ZapRoll config is useful
    // for category/role selection, but may be absent or stale and must not decide
    // whether the role template is loaded from the database.
    failureStage = 'load selected participant role template from database';
    const databaseRoleForm = await loadDatabaseRegistrationTemplate(roleId);
    const usedRoleDatabaseForm = Boolean(databaseRoleForm?.form);
    const usedConfigForm = !usedRoleDatabaseForm && Boolean(configTemplate);
    if (usedRoleDatabaseForm) {
      // loadDatabaseRegistrationTemplate returns the normalized form data
      // object, while the upstream normalizer returns an { data } envelope.
      // Keep one shape here because the validation and hydration below read
      // template.data.*.
      template = {
        data: {
          ...databaseRoleForm!.form,
          eventId: databaseRoleForm!.eventId,
          roleId: databaseRoleForm!.roleId,
        },
      };
    } else if (usedConfigForm) {
      template = configTemplate;
    } else {
      failureStage = 'fetch selected participant role template from ZapRoll';
      const formResult = await callZapRoll(`/api/event-workspace/forms/${encodeURIComponent(roleId)}?type=pre-registration`);
      if (formResult.status === 410) return res.status(410).json({ message: 'Pre-registration is closed.' });
      if (formResult.status !== 200) return sendUpstreamResponse(res, formResult);
      template = normalizePreRegistrationTemplateResponse(formResult.body, roleId);
    }
    if (!template) return res.status(502).json({ message: 'ZapRoll returned an unsupported registration template structure.' });
    if (usedConfigForm && !template.data.eventId) template.data.eventId = eventId;
    if (template?.data?.eventId !== eventId || ((!usedConfigForm || usedRoleDatabaseForm) && template?.data?.roleId !== roleId)) {
      console.error('Selected registration template identity mismatch.', { operation: usedRoleDatabaseForm ? 'database template' : usedConfigForm ? 'event config template' : 'upstream template' });
      return res.status(400).json({ message: 'The participant category form does not match this event.' });
    }
    failureStage = 'hydrate registration session choices';
    template.data.pages = await hydrateRegistrationSessionOptions(eventId, template.data.pages, sessionChoices.length ? sessionChoices : template.data.sessionChoices);

    // Keep identity fields template-driven. Some templates call the email question
    // `email_address` or `student_email`; map its answer into the required DB column.
    const templateQuestions = collectQuestions(template.data.pages);
    const emailQuestion = templateQuestions.find(question => {
      const id = normalized(question?.id);
      const label = normalized(question?.label);
      return normalized(question?.subtype) === 'email' || id === 'email' || id.includes('email') || label === 'email' || label.includes('email address');
    });
    const nameQuestions = templateQuestions.filter(isParticipantNameQuestion);
    const nameQuestion = nameQuestions.find(question => /full.?name|participant.?name|student.?name/i.test(`${question?.id || ''} ${question?.label || ''}`))
      || nameQuestions[0];
    if (!email && emailQuestion?.id) email = String(submittedMetadata[emailQuestion.id] || '').trim().toLowerCase();
    if (!fullName && nameQuestion?.id) {
      const directName = nameQuestions.find(question => /full.?name|participant.?name|student.?name|^name$/i.test(`${question?.id || ''} ${question?.label || ''}`));
      const nameParts = nameQuestions.filter(question => /first.?name|middle.?name|last.?name|surname|suffix/i.test(`${question?.id || ''} ${question?.label || ''}`));
      const sourceQuestions = directName ? [directName] : nameParts.length ? nameParts : [nameQuestion];
      fullName = normalizeParticipantName(sourceQuestions.map(question => submittedMetadata[String(question.id)] || '').filter(Boolean).join(' '));
    }
    if (!email) {
      const fieldId = emailQuestion?.id ? String(emailQuestion.id) : 'email';
      return res.status(400).json({
        message: 'An email answer is required to save this registration. Add a required email question to the mobile registration template.',
        fields: { [fieldId]: 'Enter an email address.' },
      });
    }
    if (!EMAIL_PATTERN.test(email)) {
      const fieldId = emailQuestion?.id ? String(emailQuestion.id) : 'email';
      return res.status(400).json({ message: 'Enter a valid email address.', fields: { [fieldId]: 'Enter a valid email address.' } });
    }
    if (!fullName) {
      const fieldId = nameQuestion?.id ? String(nameQuestion.id) : 'full_name';
      return res.status(400).json({
        message: 'A name answer is required to save this registration. Add a required full name or student name question to the mobile registration template.',
        fields: { [fieldId]: 'Enter your name.' },
      });
    }

    for (const question of collectQuestions(template.data.pages).filter(question => /^day_[123]_session_id$/i.test(String(question?.id || '')))) {
      const key = String(question.id);
      const rawValue = submittedMetadata[key];
      if (isEmpty(rawValue)) continue;
      const option = questionOptions(question).find(item => item.value === String(rawValue) || item.label.toLowerCase() === String(rawValue).trim().toLowerCase());
      if (option) submittedMetadata[key] = option.value;
    }
    failureStage = 'validate registration answers';
    const { metadata, errors } = validateMetadata(template, submittedMetadata, selectedCategory || { value: submittedMetadata.participant_category });
    if (Object.keys(errors).length) return res.status(400).json({
      message: errors.session_selection || 'Review the highlighted answers.',
      fields: errors,
    });
    if (privacyNoticeVersion) metadata.privacy_notice_version = privacyNoticeVersion;

    failureStage = 'save event participant';
    const saved = await saveEventParticipant({
      eventId,
      roleId,
      email,
      fullName,
      metadata,
      source: config.participantRegistration.source,
      capacity: selectedRole.registration_capacity !== null
        && selectedRole.registration_capacity !== undefined
        && selectedRole.registration_capacity !== ''
        && Number.isFinite(Number(selectedRole.registration_capacity))
        ? Number(selectedRole.registration_capacity)
        : null,
    });
    const emailTask = sendParticipantRegistrationConfirmation({
        eventId,
        fallbackEventName: String(event.name || ''),
        email,
        fullName,
        roleCategory: String(metadata.participant_category || selectedRole.name),
        metadata,
      }).catch(() => false);
    try {
      if (process.env.VERCEL) {
        const { waitUntil } = await import('@vercel/functions');
        waitUntil(emailTask);
      } else {
        void emailTask;
      }
    } catch (emailSchedulingError) {
      console.warn('Registration email could not be scheduled.', { code: String((emailSchedulingError as any)?.code || 'EMAIL_SCHEDULING_ERROR') });
      void emailTask;
    }
    return res.status(saved.created ? 201 : 200).json({
      message: saved.created ? 'Pre-registration received.' : 'This participant is already registered.',
      data: { registration_id: saved.id, created: saved.created, email_queued: true },
    });
  } catch (error) {
    const databaseError = error as any;
    const status = Number(databaseError?.status);
    if (databaseError?.code === 'PT400') return res.status(400).json({ message: databaseError.message || 'The registration contains an invalid session selection.' });
    if (databaseError?.code === 'PT409') return res.status(409).json({ message: databaseError.message || 'This registration conflicts with an existing event record.' });
    if (databaseError?.code === '23505') return res.status(409).json({ message: 'This participant is already registered for this event.' });
    if ((status === 400 && !databaseError?.code) || (status === 409 && !databaseError?.code)
      || (status === 503 && !databaseError?.code && !databaseError?.operation)) {
      return res.status(status).json({ message: (error as Error).message });
    }
    const requiredColumn = databaseError?.code === '23502'
      ? String(databaseError?.message || '').match(/null value in column "([^"]+)"/)?.[1]
      : undefined;
    if (requiredColumn) {
      const fieldId = requiredColumn === 'full_name' ? 'full_name' : requiredColumn;
      const label = requiredColumn.replace(/_/g, ' ');
      return res.status(400).json({
        message: `A ${label} answer is required by the participant database. Add a required ${label} question to the mobile registration template.`,
        fields: { [fieldId]: `Enter ${label}.` },
      });
    }
    // Supabase errors can include participant values in details. Keep diagnostics
    // useful while redacting emails, UUIDs, student numbers, phone numbers, and
    // unique-key values before they reach runtime logs.
    const operation = String(databaseError?.operation || failureStage);
    const code = String(databaseError?.code || 'UNCLASSIFIED_REGISTRATION_ERROR');
    console.error('Pre-registration request failed.', { operation, code });
    return res.status(503).json({
      message: `Unable to complete registration during ${operation}. Reference: ${code}.`,
      database_error: { code, operation },
    });
  }
};

function validateFeedbackAnswers(form: any, source: unknown) {
  const answers = source && typeof source === 'object' && !Array.isArray(source)
    ? { ...(source as Record<string, unknown>) }
    : {};
  const questions = collectQuestions(form?.data?.pages || []);
  const allowed = new Set(questions.filter(question => question?.id).map(question => String(question.id)));
  for (const question of questions) {
    if (question?.hasOther && question.id) allowed.add(`${question.id}_other`);
  }
  for (const key of Object.keys(answers)) if (!allowed.has(key)) delete answers[key];
  const errors: Record<string, string> = {};
  const visibleQuestions = questions.filter(question => feedbackQuestionVisible(question, answers));
  const hiddenQuestionIds = new Set(questions.filter(question => !feedbackQuestionVisible(question, answers)).map(question => String(question.id)));
  for (const id of hiddenQuestionIds) {
    delete answers[id];
    delete answers[`${id}_other`];
  }
  for (const question of visibleQuestions) {
    const id = String(question?.id || '');
    if (!id || ['header', 'display', 'privacy_notice', 'notice'].includes(normalized(question.type))) continue;
    if (normalized(question.type) === 'likert' && Array.isArray(question.statements)) {
      const response = answers[id] && typeof answers[id] === 'object' && !Array.isArray(answers[id]) ? answers[id] as Record<string, unknown> : {};
      const choices = choicesForLikert(question);
      for (let index = 0; index < question.statements.length; index++) {
        const answer = response[String(index)];
        if (question.required === true && isEmpty(answer)) errors[`${id}.${index}`] = 'Answer this statement.';
        else if (!isEmpty(answer) && choices.length
          ? !choices.some(option => option.value === String(answer) || option.label === String(answer))
          : !isEmpty(answer) && (!Number.isFinite(Number(answer)) || Number(answer) < 1 || Number(answer) > 5)) {
          errors[`${id}.${index}`] = 'Choose a valid response.';
        }
      }
      continue;
    }
    const value = answers[id];
    const privacyAnswer = String(value ?? '').trim();
    const privacyAccepted = value === true
      || ['agree', 'i agree', 'yes', 'true'].includes(privacyAnswer.toLowerCase())
      // Some evaluation templates submit their full affirmative privacy
      // statement as the answer instead of a boolean consent value.
      || /^i have read\b.*\band agree\b/i.test(privacyAnswer);
    if (question.required === true && (isEmpty(value) || (normalized(question.type) === 'privacy' && !privacyAccepted))) {
      errors[id] = `${question.label || id} is required.`;
      continue;
    }
    if (isEmpty(value)) continue;
    const choices = questionOptions(question);
    if (choices.length && ['choice', 'radio', 'multiple_choice', 'dropdown', 'select', 'checkbox'].includes(normalized(question.type))) {
      const selected = Array.isArray(value) ? value.map(String) : [String(value)];
      if (selected.some(item => !choices.some(choice => choice.value === item || choice.label === item))) {
        errors[id] = 'Select a valid option.';
        continue;
      }
      if (question.required === true && question.hasOther && isOtherAnswer(question, value) && isEmpty(answers[`${id}_other`])) errors[`${id}_other`] = 'Please provide the other option.';
    }
    if (normalized(question.type) === 'linear_scale') {
      const min = Number(question.config?.scale_start ?? question.min ?? 1);
      const max = Number(question.config?.scale_end ?? question.max ?? 5);
      if (!Number.isFinite(Number(value)) || Number(value) < min || Number(value) > max) errors[id] = 'Choose a valid scale value.';
    }
    if (normalized(question.type) === 'rating') {
      const min = Number(question.min ?? question.config?.scale_start ?? 1);
      const max = Number(question.maxRating ?? question.max_rating ?? question.max ?? question.config?.scale_end ?? 5);
      const valid = choices.length ? choices.some(option => option.value === String(value) || option.label === String(value))
        : Number.isFinite(Number(value)) && Number(value) >= min && Number(value) <= max;
      if (!valid) errors[id] = 'Choose a valid rating.';
    }
    if (['grid_multiple_choice', 'grid_checkbox'].includes(normalized(question.type))) {
      const rows = question.config?.rows || question.rows || question.statements || [];
      const columns = question.config?.cols || question.columns || question.options || [];
      const rowAnswers = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
      for (const [index, row] of rows.entries()) {
        const rowId = String(row?.id ?? row?.value ?? row?.label ?? row ?? `row_${index + 1}`);
        const answer = rowAnswers[rowId];
        if (question.required === true && isEmpty(answer)) { errors[`${id}.${rowId}`] = 'Answer this row.'; continue; }
        const selected = Array.isArray(answer) ? answer.map(String) : isEmpty(answer) ? [] : [String(answer)];
        const allowedColumns = columns.map((column: any, columnIndex: number) => String(column?.session_id ?? column?.sessionId ?? column?.value ?? column?.id ?? column?.label ?? column?.name ?? column ?? columnIndex));
        if (selected.some(item => !allowedColumns.includes(item))) errors[`${id}.${rowId}`] = 'Select a valid grid option.';
      }
    }
    if (['text', 'short_text'].includes(normalized(question.type)) && normalized(question.subtype) === 'email' && !isEmpty(value) && !EMAIL_PATTERN.test(String(value))) {
      errors[id] = 'Enter a valid email address.';
    }
  }
  for (const question of visibleQuestions) {
    const id = String(question?.id || '');
    if (!id || question.required === true) continue;
    if (isEmpty(answers[id])) delete answers[id];
    if (question.hasOther && isEmpty(answers[`${id}_other`])) delete answers[`${id}_other`];
  }
  return { answers, errors };
}

function feedbackQuestionVisible(question: any, answers: Record<string, unknown>) {
  const showIf = question?.showIf ?? question?.show_if;
  const showValue = showIf ? answers[String(showIf.questionId ?? showIf.question_id ?? '')] : undefined;
  const expectedShowValue = showIf?.equals ?? showIf?.value;
  if (showIf && (Array.isArray(showValue)
    ? !showValue.some(value => String(value) === String(expectedShowValue))
    : String(showValue ?? '') !== String(expectedShowValue ?? ''))) return false;
  return (Array.isArray(question?.visibility) ? question.visibility : []).every((condition: any) => {
    const actual = answers[String(condition.fieldId || '')];
    const expected = String(condition.value ?? '');
    if (condition.operator === 'equals') return String(actual ?? '') === expected;
    if (condition.operator === 'notEquals') return String(actual ?? '') !== expected;
    return Array.isArray(actual) ? actual.map(String).includes(expected) : String(actual ?? '').includes(expected);
  });
}

/** Validate and persist feedback through the server-only scheduled-event client. */
export const submitEvaluationFeedback = async (req: Request, res: Response) => {
  const eventId = String(req.params.eventId || '');
  const sessionId = String(req.body?.session_id || '');
  if (!UUID_PATTERN.test(eventId) || !UUID_PATTERN.test(sessionId)) return res.status(400).json({ message: 'Valid event and evaluation session IDs are required.' });
  const checkinId = String(req.body?.checkin_id || '').trim();
  if (checkinId && !UUID_PATTERN.test(checkinId)) return res.status(400).json({ message: 'The session check-in receipt is invalid.' });
  try {
    const form = { data: await resolveEvaluationTemplate(eventId, { sessionId }) };
    const validation = validateFeedbackAnswers(form, req.body?.answers);
    if (Object.keys(validation.errors).length) return res.status(400).json({ message: 'Review the highlighted feedback answers.', fields: validation.errors });

    const identityQuestions = collectQuestions(form.data.pages);
    const identityFor = (question: any): 'email' | 'student_number' | undefined => {
      const id = normalized(question.id).replace(/[^a-z0-9]/g, '');
      const label = normalized(question.label);
      const configured = normalized(question.respondent_identity ?? question.respondentIdentity ?? question.identity);
      if (['email', 'studentnumber', 'student_number'].includes(configured)) return configured.replace(/[^a-z]/g, '') === 'email' ? 'email' : 'student_number';
      if (normalized(question.type) === 'email' || normalized(question.subtype) === 'email' || id.includes('email') || label.includes('email address')) return 'email';
      if (id.includes('studentnumber') || label.includes('student number')) return 'student_number';
      return undefined;
    };
    const identityQuestionsByKind = {
      email: identityQuestions.find(question => identityFor(question) === 'email'),
      student_number: identityQuestions.find(question => identityFor(question) === 'student_number'),
    };
    const email = String(req.body?.email ?? (identityQuestionsByKind.email
      ? validation.answers[String(identityQuestionsByKind.email.id)] : '') ?? '').trim().toLowerCase();
    const studentNumber = String(req.body?.student_number ?? (identityQuestionsByKind.student_number
      ? validation.answers[String(identityQuestionsByKind.student_number.id)] : '') ?? '').trim();
    if (email && !EMAIL_PATTERN.test(email)) {
      return res.status(400).json({ message: 'Enter a valid email address.', fields: { [String(identityQuestionsByKind.email?.id || 'email')]: 'Enter a valid email address.' } });
    }

    let identityParticipant: any = null;
    if (email) {
      const { data, error } = await attendanceSupabase.from('event_participants')
        .select('id,email,metadata').eq('event_id', eventId).ilike('email', email).limit(2);
      if (error) throw error;
      const matches = (data || []).filter((participant: any) => String(participant.email || '').trim().toLowerCase() === email);
      if (matches.length > 1) return res.status(404).json({ message: 'The respondent details do not identify a unique event participant.' });
      identityParticipant = matches[0] || null;
    } else if (studentNumber) {
      for (let offset = 0; ; offset += 1000) {
        const { data, error } = await attendanceSupabase.from('event_participants')
          .select('id,email,metadata').eq('event_id', eventId)
          .not('metadata->>student_number', 'is', 'null').range(offset, offset + 999);
        if (error) throw error;
        const rows = data || [];
        const matches = rows.filter((participant: any) => normalizeParticipantStudentNumber(participant.metadata?.student_number)
          === normalizeParticipantStudentNumber(studentNumber));
        if (matches.length > 1) return res.status(404).json({ message: 'The respondent details do not identify a unique event participant.' });
        identityParticipant = matches[0] || null;
        if (identityParticipant || rows.length < 1000) break;
      }
    }
    if ((email || studentNumber) && !identityParticipant) return res.status(404).json({ message: 'No event participant matches the identity answer in this feedback template.' });
    if (identityParticipant && studentNumber
      && normalizeParticipantStudentNumber(identityParticipant.metadata?.student_number) !== normalizeParticipantStudentNumber(studentNumber)) {
      return res.status(404).json({ message: 'The identity answers do not match the same event registration.' });
    }

    let participant = identityParticipant;
    if (checkinId) {
      const { data: receipt, error: receiptError } = await attendanceSupabase.from('event_checkins')
        .select('participant_id').eq('id', checkinId).eq('event_id', eventId).eq('session_id', sessionId).maybeSingle();
      if (receiptError) throw receiptError;
      // A stale or cross-session browser receipt must not override a usable
      // attendee identity. Resolve eligibility from the session's DB check-in below.
      if (receipt && (!identityParticipant || String(identityParticipant.id) === String(receipt.participant_id))) {
        const { data: receiptParticipant, error: receiptParticipantError } = await attendanceSupabase.from('event_participants')
          .select('id,email,metadata').eq('id', receipt.participant_id).eq('event_id', eventId).maybeSingle();
        if (receiptParticipantError) throw receiptParticipantError;
        participant = receiptParticipant;
      } else if (!identityParticipant) {
        return res.status(403).json({ message: 'The check-in receipt does not match this event session. Enter the email or student number used for registration.' });
      }
    }
    if (!identityParticipant && !checkinId && !email && !studentNumber) {
      return res.status(400).json({ message: 'The feedback template must define a respondent identity question, or feedback must be opened on the device with the session check-in receipt.' });
    }
    if (!participant) return res.status(404).json({ message: 'No event participant matches this feedback submission.' });
    const { data: attendance, error: attendanceError } = await attendanceSupabase.from('event_checkins')
      .select('id').eq('event_id', eventId).eq('session_id', sessionId).eq('participant_id', participant.id).limit(1).maybeSingle();
    if (attendanceError) throw attendanceError;
    if (!attendance) return res.status(403).json({ message: 'Feedback is available only to participants who checked in to this session.' });
    const { data: existing, error: duplicateError } = await attendanceSupabase.from('event_session_feedback')
      .select('id').eq('event_id', eventId).eq('session_id', sessionId).eq('participant_id', participant.id).limit(1).maybeSingle();
    if (duplicateError) throw duplicateError;
    if (existing) return res.status(409).json({ message: 'You have already submitted feedback for this session.' });
    const { data, error } = await attendanceSupabase.from('event_session_feedback').insert({
      event_id: eventId,
      session_id: sessionId,
      participant_id: participant.id,
      answers: validation.answers,
      submitted_at: new Date().toISOString(),
    }).select('id').single();
    if (error?.code === '23505') return res.status(409).json({ message: 'You have already submitted feedback for this session.' });
    if (error) throw error;
    return res.status(201).json({ message: 'Feedback submitted successfully.', data: { submission_id: data.id } });
  } catch (error) {
    const status = Number((error as any)?.status);
    if (status >= 400 && status <= 599) return res.status(status).json({ message: (error as Error).message });
    console.error('Evaluation feedback database submission failed:', {
      operation: (error as any)?.operation || 'event session feedback insert',
      code: (error as any)?.code || 'unknown',
      message: safeAttendanceErrorMessage((error as any)?.message),
    });
    return res.status(503).json({ message: 'Feedback service is temporarily unavailable.' });
  }
};

function attendanceQuestions(template: any): any[] {
  return collectQuestions(template?.data?.pages || []);
}

function validateAttendanceAnswers(template: any, source: unknown) {
  const errors: Record<string, string> = {};
  const answers = source && typeof source === 'object' && !Array.isArray(source)
    ? { ...(source as Record<string, unknown>) }
    : {};
  const questions = attendanceQuestions(template);
  const allowed = new Set(questions.map(question => String(question?.id || '')).filter(Boolean));
  for (const question of questions) {
    if (question?.hasOther && question.id) allowed.add(`${question.id}_other`);
  }
  for (const key of Object.keys(answers)) if (!allowed.has(key)) delete answers[key];

  for (const question of questions) {
    const id = String(question?.id || '');
    const condition = question?.showIf ?? question?.show_if;
    const conditionValue = condition ? answers[String(condition.questionId ?? condition.question_id ?? '')] : undefined;
    const conditionExpected = condition?.equals ?? condition?.value;
    if (condition && (Array.isArray(conditionValue)
      ? !conditionValue.some(value => String(value) === String(conditionExpected))
      : String(conditionValue ?? '') !== String(conditionExpected ?? ''))) {
      delete answers[id];
      delete answers[`${id}_other`];
      continue;
    }
    if (!id || normalized(question.type) === 'header') continue;
    const value = answers[id];
    const required = question.required === true;
    if (required && isEmpty(value)) {
      errors[id] = `${question.label || id} is required.`;
      continue;
    }
    if (isEmpty(value)) continue;
    if (normalized(question.type) === 'likert' && Array.isArray(question.statements)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        errors[id] = 'Answer each statement.';
        continue;
      }
      const likert = value as Record<string, unknown>;
      if (question.required === true && question.statements.some((_: unknown, index: number) => isEmpty(likert[String(index)]))) {
        errors[id] = 'Answer each statement.';
        continue;
      }
      if (choicesForLikert(question).length) {
        const allowedLikert = choicesForLikert(question);
        if (Object.values(likert).some(answer => !isEmpty(answer) && !allowedLikert.some(option => option.value === String(answer) || option.label === String(answer)))) {
          errors[id] = 'Select a valid response for each statement.';
        }
      }
      continue;
    }
    if (normalized(question.type) === 'rating' && (!Number.isFinite(Number(value)) || Number(value) < 1 || Number(value) > 5)) {
      errors[id] = 'Choose a valid rating.';
      continue;
    }
    const choices = questionOptions(question);
    if (choices.length && ['radio', 'choice', 'dropdown', 'select', 'checkbox'].includes(normalized(question.type))) {
      const selected = Array.isArray(value) ? value.map(String) : [String(value)];
      if (selected.some(item => !choices.some(choice => choice.value === item || choice.label === item))) {
        errors[id] = 'Select a valid option.';
        continue;
      }
      if (question.required === true && question.hasOther && isOtherAnswer(question, value) && isEmpty(answers[`${id}_other`])) {
        errors[`${id}_other`] = 'Please provide the other option.';
      }
    }
  }
  for (const question of questions) {
    const id = String(question?.id || '');
    const condition = question?.showIf ?? question?.show_if;
    const conditionValue = condition ? answers[String(condition.questionId ?? condition.question_id ?? '')] : undefined;
    const conditionExpected = condition?.equals ?? condition?.value;
    if (condition && (Array.isArray(conditionValue)
      ? !conditionValue.some(value => String(value) === String(conditionExpected))
      : String(conditionValue ?? '') !== String(conditionExpected ?? ''))) continue;
    if (question.required !== true) {
      if (isEmpty(answers[id])) delete answers[id];
      if (question.hasOther && isEmpty(answers[`${id}_other`])) delete answers[`${id}_other`];
    }
  }
  return { answers, errors };
}

function choicesForLikert(question: any) {
  const direct = questionOptions({ ...question, type: 'choice' });
  if (direct.length) return direct;
  const scale = question.likertScaleType ?? question.likert_scale_type ?? question.config?.likertScaleType;
  if (Array.isArray(scale)) return scale.map((item: any) => ({ value: String(item?.session_id ?? item?.sessionId ?? item?.value ?? item?.id ?? item?.label ?? item), label: String(item?.label ?? item?.name ?? item?.title ?? item?.value ?? item) })).filter((item: any) => item.value && item.label);
  if (typeof scale === 'string' && /[,|;]/.test(scale)) return scale.split(/[,|;]/).map((item: string) => item.trim()).filter(Boolean).map((item: string) => ({ value: item, label: item }));
  const min = Number(question.config?.scale_start ?? question.min ?? 1);
  const max = Number(question.config?.scale_end ?? question.max ?? (typeof scale === 'string' && /\d/.test(scale) ? 5 : 5));
  return Number.isInteger(min) && Number.isInteger(max) && max >= min && max - min <= 20
    ? Array.from({ length: max - min + 1 }, (_, index) => ({ value: String(min + index), label: String(min + index) }))
    : [];
}

function isStudentCheckInRateLimited(req: Request, sessionId: string) {
  const now = Date.now();
  const key = createHash('sha256').update(`${req.ip || 'unknown'}:${sessionId}`).digest('hex');
  const recent = (studentCheckInAttempts.get(key) || []).filter(time => now - time < STUDENT_CHECKIN_WINDOW_MS);
  if (recent.length >= STUDENT_CHECKIN_MAX_ATTEMPTS) {
    studentCheckInAttempts.set(key, recent);
    return true;
  }
  recent.push(now);
  studentCheckInAttempts.set(key, recent);
  if (studentCheckInAttempts.size > 5000) {
    for (const [attemptKey, timestamps] of studentCheckInAttempts) {
      if (!timestamps.some(time => now - time < STUDENT_CHECKIN_WINDOW_MS)) studentCheckInAttempts.delete(attemptKey);
    }
  }
  return false;
}

export const submitAttendanceCheckIn = async (req: Request, res: Response) => {
  const eventId = String(req.params.eventId || '');
  const sessionId = String(req.body?.session_id || '');
  const checkinMode = String(req.body?.checkin_mode || '');
  if (!UUID_PATTERN.test(eventId)) return res.status(400).json({ message: 'Invalid event ID.' });
  if (!UUID_PATTERN.test(sessionId)) return res.status(400).json({ message: 'A valid attendance session is required.' });
  if (checkinMode && !['student-checkin', 'walk-in'].includes(checkinMode)) return res.status(400).json({ message: 'The requested check-in mode is not supported.' });
  try {
    if (checkinMode === 'walk-in') {
      const { data: event, error: eventError } = await attendanceSupabase.from('events')
        .select('id,event_mode,lifecycle,walkin_open,walkin_template').eq('id', eventId).maybeSingle();
      if (eventError) throw Object.assign(new Error('Unable to load the event walk-in form.'), { status: 503, operation: 'walk-in template lookup', code: eventError.code });
      if (!event || event.event_mode !== 'scheduled' || event.lifecycle === 'draft') return res.status(404).json({ message: 'This walk-in form is unavailable.' });
      if (event.lifecycle === 'archived' || event.walkin_open !== true) return res.status(410).json({ message: 'Walk-in registration is closed for this event.' });
      const { data: schedule, error: scheduleError } = await attendanceSupabase.from('event_schedule')
        .select('id,attendance_open_override,checkin_opens_at,ends_at,capacity,checkins:event_checkins(count)')
        .eq('id', sessionId).eq('event_id', eventId).maybeSingle();
      if (scheduleError) throw Object.assign(new Error('Unable to verify the selected session.'), { status: 503, operation: 'walk-in session lookup', code: scheduleError.code });
      if (!schedule) return res.status(404).json({ message: 'The selected session is no longer available.' });
      const now = Date.now();
      const opensAt = Date.parse(String(schedule.checkin_opens_at || ''));
      const endsAt = Date.parse(String(schedule.ends_at || ''));
      const isOpen = schedule.attendance_open_override !== null && schedule.attendance_open_override !== undefined
        ? schedule.attendance_open_override === true
        : Number.isFinite(opensAt) && Number.isFinite(endsAt) && now >= opensAt && now < endsAt;
      if (!isOpen) return res.status(410).json({ message: 'Walk-in check-in is closed for this session.' });
      const sessionCapacity = Number(schedule.capacity || 0);
      const checkinCount = Number(schedule.checkins?.[0]?.count || 0);
      if (sessionCapacity > 0 && checkinCount >= sessionCapacity) return res.status(409).json({ message: 'This session has reached capacity. Please select another available session.' });

      const { data: roles, error: rolesError } = await attendanceSupabase.from('event_roles')
        .select('id,name,registration_capacity').eq('event_id', eventId).order('name');
      if (rolesError) throw Object.assign(new Error('Unable to load participant categories.'), { status: 503, operation: 'walk-in role lookup', code: rolesError.code });
      const template = hydrateWalkInRoleOptions(normalizeWalkInTemplate(event.walkin_template), roles || []);
      if (!template?.pages?.length) return res.status(404).json({ message: 'A walk-in form has not been configured for this event.' });
      const answers = normalizeNamedAnswers(req.body?.answers, template);
      const answerErrors = validateTemplateRequiredAnswers(answers, template);
      if (Object.keys(answerErrors).length) return res.status(400).json({ message: 'Review the highlighted walk-in form answers.', fields: answerErrors });
      const questions = template.pages.flatMap((page: any) => page.questions || []);
      const identityQuestion = (purpose: string) => questions.find((question: any) => walkInQuestionPurpose(question) === purpose);
      const nameQuestion = identityQuestion('full_name');
      const emailQuestion = identityQuestion('email');
      const roleQuestion = identityQuestion('role_id');
      const studentNumberQuestion = identityQuestion('student_number');
      if (!nameQuestion || !emailQuestion) return res.status(400).json({ message: 'The walk-in template must define participant name and email questions.' });
      const fullName = normalizeParticipantName(answers[String(nameQuestion.id)]);
      const email = String(answers[String(emailQuestion.id)] ?? '').trim().toLowerCase();
      const studentNumber = String(studentNumberQuestion ? answers[String(studentNumberQuestion.id)] ?? '' : '').trim();
      const selectedRole = roleQuestion ? String(answers[String(roleQuestion.id)] ?? '').trim() : '';
      let role = (roles || []).find((item: any) => String(item.id) === selectedRole);
      if (!role && selectedRole && roleQuestion) {
        const selectedOption = (roleQuestion.options || []).find((option: any) =>
          String(typeof option === 'object' ? option.value ?? option.role_id ?? '' : option) === selectedRole
          || String(typeof option === 'object' ? option.label ?? option.name ?? '' : option) === selectedRole);
        const optionLabel = typeof selectedOption === 'object' && selectedOption
          ? String(selectedOption.label ?? selectedOption.name ?? selectedOption.value ?? '') : String(selectedOption ?? selectedRole);
        const exactMatches = (roles || []).filter((item: any) => normalizeRoleMatch(item.name) === normalizeRoleMatch(optionLabel));
        const roleMatches = exactMatches.length ? exactMatches : (roles || []).filter((item: any) => {
          const roleName = normalizeRoleMatch(item.name);
          const selectedLabel = normalizeRoleMatch(optionLabel);
          return roleName && selectedLabel.endsWith(` ${roleName}`);
        });
        if (roleMatches.length === 1) [role] = roleMatches;
      }
      if (!role && !roleQuestion && (roles || []).length === 1) [role] = roles || [];
      if (!role) return res.status(400).json({ message: 'Choose a participant category linked to an event role.', fields: roleQuestion ? { [String(roleQuestion.id)]: 'Choose a configured participant category.' } : {} });
      if (!EMAIL_PATTERN.test(email)) return res.status(400).json({ message: 'Enter a valid email address.', fields: { [String(emailQuestion.id)]: 'Enter a valid email address.' } });
      if (!fullName) return res.status(400).json({ message: 'Enter a participant name.', fields: { [String(nameQuestion.id)]: 'Enter a participant name.' } });

      const normalizedAnswers = normalizeParticipantNameFields(answers) as Record<string, unknown>;
      const metadata: Record<string, unknown> = { ...normalizedAnswers, full_name: fullName };
      if (studentNumber) metadata.student_number = studentNumber;
      const pData: Record<string, unknown> = { email, full_name: fullName, role_id: String(role.id), metadata, answers: normalizedAnswers };
      const { data, error } = await attendanceSupabase.rpc('submit_scheduled_walkin', { p_event: eventId, p_session: sessionId, p_data: pData });
      if (error) {
        const status = /^PT400$/.test(error.code || '') ? 400 : /^PT404$/.test(error.code || '') ? 404 : /^PT409$|^23505$/.test(error.code || '') ? 409 : /^PT410$/.test(error.code || '') ? 410 : 503;
        const rawMessage = String(error.message || '');
        const message = error.code === 'PT410' || error.code === 'PT409' ? rawMessage
          : status === 409 && /student.*(registered|exist)|student number/i.test(rawMessage)
          ? 'This student ID is already registered for this event.'
          : status === 409 && /email/i.test(rawMessage)
            ? 'This email address is already registered. Please use a different email address or contact the organizers for assistance.'
            : status === 409 && /already checked|duplicate/i.test(rawMessage)
              ? 'You have already checked in to this session.'
              : status === 409 && /role|category/i.test(rawMessage)
                ? 'This participant category has reached capacity.'
                : status === 409
                  ? 'This session has reached capacity. Please select another available session.'
                  : error.code === 'PT410' ? 'Walk-in check-in is closed for this session.'
                    : error.code === 'PT404' ? 'The selected session or participant category is no longer available.'
                      : error.code === 'PT400' ? safeAttendanceErrorMessage(rawMessage)
                        : 'The walk-in service could not complete check-in. Please try again or ask the check-in desk for assistance.';
        console.warn('Walk-in registration RPC rejected the request.', { code: String(error.code || 'UNKNOWN'), status });
        return res.status(status).json({ message });
      }
      const result: any = Array.isArray(data) ? data[0] : data;
      return res.status(result?.created === false ? 200 : 201).json({ message: 'Check-in confirmed!', data: {
        checkin_id: result?.checkin_id, checked_in_at: result?.checked_in_at, created: result?.created !== false,
        participant: { id: result?.participant_id, full_name: fullName }, session: { id: result?.session_id || sessionId },
      } });
    }
    const template = await resolveAttendanceForm(sessionId, eventId);
    if (template?.data?.eventId !== eventId || template?.data?.sessionId !== sessionId) {
      return res.status(400).json({ message: 'The attendance form does not match this event and session.' });
    }

    const identity = template?.data?.identity && typeof template.data.identity === 'object' ? template.data.identity : {};
    const studentNumberField = String(identity.studentNumberField || identity.student_number_field || 'student_number');
    const emailField = String(identity.emailField || identity.email_field || 'email');
    const submittedAnswers = req.body?.answers && typeof req.body.answers === 'object' && !Array.isArray(req.body.answers)
      ? { ...(req.body.answers as Record<string, unknown>) } : {};
    if (req.body?.student_number !== undefined) submittedAnswers[studentNumberField] = String(req.body.student_number);
    if (req.body?.email !== undefined) submittedAnswers[emailField] = String(req.body.email);
    const answersResult = validateAttendanceAnswers(template, submittedAnswers);
    if (Object.keys(answersResult.errors).length) {
      return res.status(400).json({ message: 'Review the highlighted answers.', fields: answersResult.errors });
    }
    // Identity stays in its dedicated top-level RPC field; only non-identity answers
    // are sent in p_data.answers.
    const answerRecord = answersResult.answers as Record<string, unknown>;
    const answerStudentNumber = String(req.body?.student_number ?? answerRecord[studentNumberField] ?? '').trim();
    const answerEmail = String(req.body?.email ?? answerRecord[emailField] ?? '').trim();
    const verifiedSession = findSession(req, eventId);
    if (!req.body?.identity_mode && answerStudentNumber && answerEmail) {
      return res.status(400).json({ message: 'Submit only the identity answer selected by the attendance template.', fields: { [studentNumberField]: 'Choose one identity method.' } });
    }
    const mode = String(answerStudentNumber ? 'student_number' : answerEmail || verifiedSession?.state.verifiedEmail ? 'verified_email' : '');
    if (answerStudentNumber && answerEmail) return res.status(400).json({ message: 'Submit either a student number or email, not both.' });
    const rpcAnswers = { ...answerRecord };
    delete rpcAnswers[studentNumberField];
    delete rpcAnswers[emailField];
    if (mode === 'student_number') {
      const studentNumber = answerStudentNumber;
      if (!studentNumber) return res.status(400).json({ message: 'Student number is required.', fields: { student_number: 'Enter your student number.' } });
      if (isStudentCheckInRateLimited(req, sessionId)) return res.status(429).json({ message: 'Too many student-number attempts. Please wait before trying again.' });
      const storedStudentNumber = await findRegisteredStudentNumber(eventId, studentNumber);
      if (!storedStudentNumber) return res.status(404).json({ message: 'No registration with this student number was found for this event. Check the number or ask the check-in desk for assistance.' });
      const pData: Record<string, unknown> = { student_number: storedStudentNumber };
      if (Object.keys(rpcAnswers).length) pData.answers = rpcAnswers;
      const rpcName = eventId === 'dd191aad-6220-4683-96e0-c82e051acb9c' ? 'submit_summit_session_attendance' : 'submit_scheduled_student_attendance';
      if (rpcName === 'submit_summit_session_attendance') {
        await ensureSelectedSessionRegistration({ eventId, sessionId, identity: { kind: 'student_number', value: storedStudentNumber } });
      }
      const { data, error } = await attendanceSupabase.rpc(rpcName, { p_event: eventId, p_session: sessionId, p_data: pData });
      if (error) {
        if (error.code === 'PT404') {
          try {
            const existing = await findExistingStudentCheckIn({ eventId, sessionId, studentNumber });
            if (existing) return res.status(409).json({
              message: 'You have already checked in to this session.',
              data: { checkin_id: existing.id, checked_in_at: existing.checkedInAt, created: false, participant: existing.participant, session: { id: sessionId, title: template.data.sessionTitle } },
            });
          } catch {
            // Preserve the RPC's roster error when the diagnostic lookup is unavailable.
          }
        }
        console.warn('Student attendance RPC rejected the submission.', { operation: rpcName, code: error.code || 'unknown', message: safeAttendanceErrorMessage(error.message) });
        const status = /^PT400$/.test(error.code || '') ? 400 : /^PT404$/.test(error.code || '') ? 404 : /^PT409$/.test(error.code || '') ? 409 : /^PT410$/.test(error.code || '') ? 410 : 503;
        const message = error.code === 'PT409' && /already checked|duplicate/i.test(error.message)
          ? 'You have already checked in to this session.'
          : error.code === 'PT404' ? 'Your registration was found, but it is not listed for this session. Please ask the check-in desk to verify your session selection.'
          : error.code === 'PT410' ? 'Check-in is closed for this session.'
          : error.code === 'PT400' ? 'The submitted check-in details are invalid. Review the form and try again.'
          : error.code === 'PT409' ? 'This session has reached its check-in capacity. Please ask the check-in desk for assistance.'
          : 'The attendance service could not complete the check-in. Please try again or ask the check-in desk for assistance.';
        return res.status(status).json({ message });
      }
      const result: any = Array.isArray(data) ? data[0] : data;
      return res.status(result?.created === false ? 200 : 201).json({ message: 'Attendance recorded successfully.', data: {
        checkin_id: result?.checkin_id, checked_in_at: result?.checked_in_at, created: result?.created !== false,
        participant: { id: result?.participant_id }, session: { id: result?.session_id || sessionId, title: template.data.sessionTitle },
      } });
    } else if (mode === 'verified_email') {
      const email = answerEmail || verifiedSession?.state.verifiedEmail || '';
      if (!email) return res.status(400).json({ message: 'The attendance template must provide an email identity answer.' });
      const pData: Record<string, unknown> = { email: email.trim() };
      if (Object.keys(rpcAnswers).length) pData.answers = rpcAnswers;
      const rpcName = eventId === 'dd191aad-6220-4683-96e0-c82e051acb9c'
        ? 'submit_summit_session_attendance'
        : Object.keys(rpcAnswers).length ? 'submit_scheduled_attendance' : 'submit_scheduled_event';
      if (rpcName === 'submit_summit_session_attendance') {
        await ensureSelectedSessionRegistration({ eventId, sessionId, identity: { kind: 'email', value: email } });
      }
      const args = rpcName === 'submit_scheduled_event'
        ? { p_event: eventId, p_action: 'attendance', p_session: sessionId, p_data: pData }
        : { p_event: eventId, p_session: sessionId, p_data: pData };
      const { data, error } = await attendanceSupabase.rpc(rpcName, args as any);
      if (error) {
        console.warn('Attendance RPC rejected the submission.', { operation: rpcName, code: error.code || 'unknown', message: safeAttendanceErrorMessage(error.message) });
        const status = /^PT400$/.test(error.code || '') ? 400 : /^PT404$/.test(error.code || '') ? 404 : /^PT409$/.test(error.code || '') ? 409 : /^PT410$/.test(error.code || '') ? 410 : 503;
        return res.status(status).json({ message: attendanceRpcPublicMessage(error) });
      }
      const result: any = Array.isArray(data) ? data[0] : data;
      return res.status(result?.created === false ? 200 : 201).json({ message: 'Attendance recorded successfully.', data: {
        checkin_id: result?.checkin_id, checked_in_at: result?.checked_in_at, created: result?.created !== false,
        participant: { id: result?.participant_id }, session: { id: result?.session_id || sessionId, title: template.data.sessionTitle },
      } });
    } else return res.status(400).json({ message: 'The saved attendance template must include a student_number answer or use a verified email session.' });
  } catch (error) {
    const status = Number((error as any)?.status);
    if (status >= 400 && status <= 599) return res.status(status).json({ message: (error as Error).message });
    console.error('Attendance database submission failed:', {
      operation: (error as any)?.operation || 'attendance RPC submission',
      code: (error as any)?.code || 'unknown',
      message: safeAttendanceErrorMessage((error as any)?.message),
    });
    return res.status(503).json({ message: 'Unable to save attendance to the database. Please try again.' });
  }
};

export const checkZapRollHealth = async (_req: Request, res: Response) => {
  const attendanceSubmissionConfig = {
    apiBaseUrlConfigured: Boolean(getZapRollBaseUrl()),
    databaseConfigured: Boolean(process.env.SUPABASE_URL?.trim() && process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()),
  };
  try {
    const result = await callZapRoll('/api/health');
    if (result.status >= 200 && result.status < 300) {
      return res.status(200).json({ status: 'ok', zaproll: { status: 'reachable', httpStatus: result.status }, attendanceSubmissionConfig });
    }
    return res.status(503).json({ status: 'degraded', zaproll: { status: 'unavailable', httpStatus: result.status }, attendanceSubmissionConfig });
  } catch {
    return res.status(503).json({ status: 'degraded', zaproll: { status: 'unreachable' }, attendanceSubmissionConfig });
  }
};
