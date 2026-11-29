import { createHash, randomBytes } from 'node:crypto';
import { Request, Response } from 'express';
import { config } from '../config/index.js';
import { resolveAttendanceForm } from '../services/attendanceTemplateService.js';
import { findExistingStudentCheckIn } from '../services/attendanceCheckInService.js';
import { findEventParticipantDuplicate, saveEventParticipant } from '../services/participantRegistrationService.js';
import { resolveEvaluationTemplate } from '../services/evaluationTemplateService.js';
import { attendanceSupabase } from '../supabase/attendanceClient.js';

const SESSION_COOKIE = 'ccs_pre_reg_session';
const SESSION_TTL_MS = 60 * 60 * 1000;
const OTP_COOLDOWN_MS = 60 * 1000;
// ZapRoll role UUIDs are UUID-shaped but may not carry RFC 4122 version/variant nibbles.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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
    return sendUpstreamResponse(res, result);
  } catch (error) {
    console.error('ZapRoll event config request failed:', error);
    return res.status(503).json({ message: 'Unable to reach the registration service.' });
  }
};

export const checkEventParticipantDuplicate = async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const eventId = String(req.params.eventId || '');
  if (!UUID_PATTERN.test(eventId)) return res.status(400).json({ message: 'Invalid event ID.' });
  const studentNumber = String(req.query.studentNumber || '').trim();
  const email = String(req.query.email || '').trim().toLowerCase();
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
    console.error('Participant duplicate lookup failed:', { code: (error as any)?.code, message: (error as Error)?.message });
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
  const pages = rawPages.map((page: Record<string, any>, pageIndex: number) => ({
    ...page,
    id: page.id ?? page.key,
    title: page.title ?? page.section_title,
    description: page.description ?? page.subtitle,
    questions: (Array.isArray(page.questions) ? page.questions : []).map((question: unknown, questionIndex: number) => {
      const item = asRecord(question);
      if (!item) return question;
      return {
        ...item,
        id: item.id ?? item.key ?? item.name ?? `question_${pageIndex + 1}_${questionIndex + 1}`,
        label: item.label ?? item.title ?? item.header ?? '',
        type: item.type ?? item.input_type ?? 'text',
        required: item.required ?? item.is_required ?? false,
        options: item.options ?? item.choices,
        hasOther: item.hasOther ?? item.has_other,
        statements: item.statements ?? item.rows,
      };
    }),
  }));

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

export const getEventWorkspaceRoleForm = async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const roleId = String(req.params.roleId);
  const type = String(req.query.type || '');
  if (!['pre-registration', 'attendance', 'evaluation', 'walk-in'].includes(type)) return res.status(400).json({ message: 'The requested form type is not supported.' });
  if (!UUID_PATTERN.test(roleId)) return res.status(400).json({ message: type === 'attendance' ? 'Invalid attendance session ID.' : 'Invalid participant category ID.' });
  try {
    if (type === 'attendance') {
      const attendanceForm = await resolveAttendanceForm(roleId);
      return res.status(200).json(attendanceForm);
    }
    if (type === 'evaluation') {
      const session = await attendanceSupabase.from('event_schedule').select('event_id').eq('id', roleId).maybeSingle();
      if (session.error) throw session.error;
      if (!session.data?.event_id) return res.status(404).json({ message: 'Evaluation session was not found.' });
      const data = await resolveEvaluationTemplate(String(session.data.event_id), { sessionId: roleId });
      return res.status(200).json({ data });
    }
    if (type === 'walk-in') {
      const { data: event, error: eventError } = await attendanceSupabase.from('events')
        .select('id,name,event_mode,lifecycle,timezone,walkin_open').eq('id', roleId).maybeSingle();
      if (eventError) throw eventError;
      if (!event || event.event_mode !== 'scheduled' || event.lifecycle === 'draft') return res.status(404).json({ message: 'This walk-in form is unavailable.' });
      if (event.lifecycle === 'archived' || event.walkin_open !== true) return res.status(410).json({ message: 'Walk-in check-in is closed.' });
      const [rolesResult, venuesResult, sessionsResult] = await Promise.all([
        attendanceSupabase.from('event_roles').select('id,name,student_priority,registration_capacity,required_fields').eq('event_id', roleId).order('name'),
        attendanceSupabase.from('event_venues').select('id,name,capacity,role_caps').eq('event_id', roleId).order('name'),
        attendanceSupabase.from('event_schedule').select('id,venue_id,title,starts_at,ends_at,checkin_opens_at,attendance_open_override,capacity,role_caps,attendance_url,attendance_template,checkins:event_checkins(count)')
          .eq('event_id', roleId).order('starts_at'),
      ]);
      const lookupError = rolesResult.error || venuesResult.error || sessionsResult.error;
      if (lookupError) throw lookupError;
      const venues = venuesResult.data || [];
      const venueNames = new Map(venues.map(venue => [String(venue.id), venue.name]));
      const now = Date.now();
      const sessions = (sessionsResult.data || []).filter(session => {
        if (session.attendance_open_override !== null && session.attendance_open_override !== undefined) return session.attendance_open_override === true;
        const opensAt = Date.parse(String(session.checkin_opens_at || ''));
        const endsAt = Date.parse(String(session.ends_at || ''));
        return Number.isFinite(opensAt) && Number.isFinite(endsAt) && now >= opensAt && now < endsAt;
      }).map(session => {
        const checkedIn = Number(session.checkins?.[0]?.count || 0);
        const capacity = Number(session.capacity || 0);
        const remainingSeats = capacity > 0 ? Math.max(0, capacity - checkedIn) : null;
        return { id: session.id, title: session.title, venue: venueNames.get(String(session.venue_id)) || null, attendance_template: session.attendance_template,
          starts_at: session.starts_at, ends_at: session.ends_at, capacity, checkedIn, remainingSeats,
          full: capacity > 0 && remainingSeats === 0, role_caps: session.role_caps };
      });
      return res.status(200).json({ data: { event, roles: rolesResult.data || [], venues, sessions } });
    }
    const result = await callZapRoll(`/api/event-workspace/forms/${encodeURIComponent(roleId)}?type=${encodeURIComponent(type)}`);
    if (result.status === 200 && type === 'pre-registration') {
      const normalizedBody = normalizePreRegistrationTemplateResponse(result.body, roleId);
      if (!normalizedBody) return res.status(502).json({ message: 'ZapRoll returned an unsupported registration template structure.' });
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
    console.error(type === 'attendance' ? 'Attendance schedule form request failed:' : 'ZapRoll role form request failed:', error);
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

function requiredFieldIds(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(item => typeof item === 'string' ? item : String((item as any)?.id || (item as any)?.field || (item as any)?.key || (item as any)?.name || '')).filter(Boolean);
  if (value && typeof value === 'object') return Object.entries(value).filter(([, required]) => Boolean(required)).map(([id]) => id);
  return [];
}

function questionIsVisible(question: any, answers: Record<string, unknown>) {
  const condition = question?.showIf ?? question?.show_if;
  if (!condition) return true;
  return answers[String(condition.questionId ?? condition.question_id ?? '')] === (condition.equals ?? condition.value);
}

function validateMetadata(template: any, sourceMetadata: unknown, selectedCategory: any = null) {
  const errors: Record<string, string> = {};
  const metadata = sourceMetadata && typeof sourceMetadata === 'object' && !Array.isArray(sourceMetadata)
    ? { ...(sourceMetadata as Record<string, unknown>) }
    : {};
  const questions = collectQuestions(template.data.pages);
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
    if (question.id && question.required && String(question.type).toLowerCase() !== 'header' && questionIsVisible(question, metadata) && isEmpty(metadata[String(question.id)])) {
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
    if (normalized(question.type) === 'likert' && Array.isArray(question.statements)) {
      const answer = metadata[id];
      if (!answer || typeof answer !== 'object' || Array.isArray(answer)) {
        errors[id] = 'Answer each statement.';
        continue;
      }
      const entries = answer as Record<string, unknown>;
      if (question.required && (!question.statements.length || question.statements.some((_: unknown, index: number) => isEmpty(entries[String(index)])))) {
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
    if (id !== 'privacy_acknowledgment' && options.length && ['radio', 'choice', 'dropdown', 'select', 'checkbox'].includes(normalized(question.type))) {
      const values = Array.isArray(metadata[id]) ? metadata[id].map(String) : [String(metadata[id])];
      if (values.some(value => !options.some(option => option.value === value || option.label === value))) {
        errors[id] = 'Select a valid option.';
        continue;
      }
      if ((question.hasOther || id === 'referral_source') && isOtherAnswer(question, metadata[id])) {
        const otherKey = `${id}_other`;
        if (isEmpty(metadata[otherKey])) errors[otherKey] = 'Please provide the other option.';
      }
    }
  }

  const privacy = normalized(metadata.privacy_acknowledgment);
  if (privacy && !['agree', 'i agree', 'decline', 'i do not agree'].includes(privacy)) {
    errors.privacy_acknowledgment = 'Choose agree or decline for the privacy notice.';
  } else if (privacyQuestion?.required && (privacy === 'decline' || privacy === 'i do not agree')) {
    errors.privacy_acknowledgment = 'You must agree to the privacy notice to complete registration.';
  }

  for (const [key, value] of Object.entries(metadata)) {
    if (/^(student_number|.*(?:contact|phone|mobile|telephone).*)$/i.test(key) && value !== undefined && value !== null) {
      metadata[key] = String(value);
    }
  }

  return { metadata, errors };
}

export const submitPreRegistration = async (req: Request, res: Response) => {
  const eventId = String(req.params.eventId);
  if (!UUID_PATTERN.test(eventId)) return res.status(400).json({ message: 'Invalid event ID.' });

  let fullName = String(req.body?.full_name || '').trim();
  let email = String(req.body?.email || '').trim().toLowerCase();
  const roleId = String(req.body?.role_id || '');
  if (email && !EMAIL_PATTERN.test(email)) return res.status(400).json({ message: 'Enter a valid email address.', fields: { email: 'Enter a valid email address.' } });
  if (!UUID_PATTERN.test(roleId)) return res.status(400).json({ message: 'Choose a valid participant category.', fields: { role_id: 'Participant category is required.' } });
  const privacyNoticeVersion = config.zaproll.privacyNoticeVersion.trim();

  try {
    const configResult = await callZapRoll(`/api/event-workspace/${encodeURIComponent(eventId)}/config?form=pre-registration`);
    if (configResult.status === 410 || configResult.body?.data?.event?.pre_reg_open === false) {
      return res.status(410).json({ message: 'Pre-registration is closed.' });
    }
    if (configResult.status !== 200) return sendUpstreamResponse(res, configResult);

    const event = configResult.body?.data?.event;
    const roles = configResult.body?.data?.roles;
    const selectedRole = Array.isArray(roles) ? roles.find((role: any) => String(role.id) === roleId) : undefined;
    if (!event || (event.id && String(event.id) !== eventId) || !selectedRole) return res.status(400).json({ message: 'The selected participant category is not available for this event.' });

    const categories = Array.isArray(configResult.body?.data?.participantCategories) ? configResult.body.data.participantCategories : [];
    const categoryValue = String(req.body?.metadata?.participant_category || '');
    const selectedCategory = categories.find((category: any) => String(category.value) === categoryValue);
    if (categories.length && (!selectedCategory || String(selectedCategory.roleId) !== roleId)) {
      return res.status(400).json({ message: 'Choose a valid participant category.', fields: { participant_category: 'Choose a category for this event.' } });
    }

    let template: any = null;
    const usedConfigForm = Boolean(configResult.body?.data?.form);
    if (usedConfigForm) {
      template = normalizePreRegistrationTemplateResponse({ data: configResult.body.data.form }, roleId);
    } else {
      const formResult = await callZapRoll(`/api/event-workspace/forms/${encodeURIComponent(roleId)}?type=pre-registration`);
      if (formResult.status === 410) return res.status(410).json({ message: 'Pre-registration is closed.' });
      if (formResult.status !== 200) return sendUpstreamResponse(res, formResult);
      template = normalizePreRegistrationTemplateResponse(formResult.body, roleId);
    }
    if (!template) return res.status(502).json({ message: 'ZapRoll returned an unsupported registration template structure.' });
    if (usedConfigForm && !template.data.eventId) template.data.eventId = eventId;
    if (template?.data?.eventId !== eventId || (!usedConfigForm && template?.data?.roleId !== roleId)) {
      return res.status(400).json({ message: 'The participant category form does not match this event.' });
    }

    // Keep identity fields template-driven. Some templates call the email question
    // `email_address` or `student_email`; map its answer into the required DB column.
    const templateQuestions = collectQuestions(template.data.pages);
    const emailQuestion = templateQuestions.find(question => {
      const id = normalized(question?.id);
      const label = normalized(question?.label);
      return normalized(question?.subtype) === 'email' || id === 'email' || id.includes('email') || label === 'email' || label.includes('email address');
    });
    const nameQuestion = templateQuestions.find(question => {
      const id = normalized(question?.id).replace(/[^a-z0-9]/g, '');
      const label = normalized(question?.label);
      return ['name', 'fullname', 'studentname', 'studentfullname', 'participantname', 'participantfullname'].includes(id)
        || label.includes('full name')
        || label.includes('student name')
        || label.includes('participant name')
        || label === 'name';
    });
    const submittedMetadata = req.body?.metadata && typeof req.body.metadata === 'object' && !Array.isArray(req.body.metadata)
      ? req.body.metadata as Record<string, unknown>
      : {};
    if (!email && emailQuestion?.id) email = String(submittedMetadata[emailQuestion.id] || '').trim().toLowerCase();
    if (!fullName && nameQuestion?.id) fullName = String(submittedMetadata[nameQuestion.id] || '').trim();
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

    const { metadata, errors } = validateMetadata(template, req.body?.metadata, selectedCategory);
    if (Object.keys(errors).length) return res.status(400).json({ message: 'Review the highlighted answers.', fields: errors });
    if (privacyNoticeVersion) metadata.privacy_notice_version = privacyNoticeVersion;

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
    return res.status(saved.created ? 201 : 200).json({
      message: saved.created ? 'Pre-registration received.' : 'This participant is already registered.',
      data: { registration_id: saved.id, created: saved.created },
    });
  } catch (error) {
    const databaseError = error as any;
    const status = Number(databaseError?.status);
    if ((status === 400 && !databaseError?.code) || status === 409 || status === 503) return res.status(status).json({ message: (error as Error).message });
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
    // Supabase errors can include the full rejected row; log only safe diagnostics.
    console.error('Pre-registration database submission failed:', {
      operation: databaseError?.operation || 'participant registration service',
      code: databaseError?.code,
      message: databaseError?.message,
    });
    return res.status(503).json({ message: 'Unable to save the registration to the event participants database.' });
  }
};

function validateFeedbackAnswers(form: any, source: unknown) {
  const answers = source && typeof source === 'object' && !Array.isArray(source)
    ? { ...(source as Record<string, unknown>) }
    : {};
  const questions = collectQuestions(form?.data?.pages || []);
  const allowed = new Set(questions.filter(question => question?.id).map(question => String(question.id)));
  const requiredFields = requiredFieldIds(form?.data?.requiredFields);
  requiredFields.forEach(id => allowed.add(id));
  for (const question of questions) {
    if (question?.hasOther && question.id) allowed.add(`${question.id}_other`);
  }
  for (const key of Object.keys(answers)) if (!allowed.has(key)) delete answers[key];
  const errors: Record<string, string> = {};
  const visibleQuestions = questions.filter(question => feedbackQuestionVisible(question, answers));
  const hiddenQuestionIds = new Set(questions.filter(question => !feedbackQuestionVisible(question, answers)).map(question => String(question.id)));
  for (const id of requiredFields) if (!hiddenQuestionIds.has(id) && isEmpty(answers[id])) errors[id] = `${id.replace(/_/g, ' ')} is required.`;
  for (const question of visibleQuestions) {
    const id = String(question?.id || '');
    if (!id || ['header', 'display', 'privacy_notice', 'notice'].includes(normalized(question.type))) continue;
    if (normalized(question.type) === 'likert' && Array.isArray(question.statements)) {
      const response = answers[id] && typeof answers[id] === 'object' && !Array.isArray(answers[id]) ? answers[id] as Record<string, unknown> : {};
      const choices = choicesForLikert(question);
      for (let index = 0; index < question.statements.length; index++) {
        const answer = response[String(index)];
        if (question.required && isEmpty(answer)) errors[`${id}.${index}`] = 'Answer this statement.';
        else if (!isEmpty(answer) && choices.length
          ? !choices.some(option => option.value === String(answer) || option.label === String(answer))
          : !isEmpty(answer) && (!Number.isFinite(Number(answer)) || Number(answer) < 1 || Number(answer) > 5)) {
          errors[`${id}.${index}`] = 'Choose a valid response.';
        }
      }
      continue;
    }
    const value = answers[id];
    const privacyAccepted = value === true || ['agree', 'i agree'].includes(String(value ?? '').trim().toLowerCase());
    if (question.required && (isEmpty(value) || (normalized(question.type) === 'privacy' && !privacyAccepted))) {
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
      if (question.hasOther && isOtherAnswer(question, value) && isEmpty(answers[`${id}_other`])) errors[`${id}_other`] = 'Please provide the other option.';
    }
    if (normalized(question.type) === 'linear_scale') {
      const min = Number(question.config?.scale_start ?? question.min ?? 1);
      const max = Number(question.config?.scale_end ?? question.max ?? 5);
      if (!Number.isFinite(Number(value)) || Number(value) < min || Number(value) > max) errors[id] = 'Choose a valid scale value.';
    }
    if (normalized(question.type) === 'rating') {
      const valid = choices.length ? choices.some(option => option.value === String(value) || option.label === String(value)) : Number(value) >= 1 && Number(value) <= 5;
      if (!valid) errors[id] = 'Choose a valid rating.';
    }
    if (['grid_multiple_choice', 'grid_checkbox'].includes(normalized(question.type))) {
      const rows = question.config?.rows || question.rows || question.statements || [];
      const columns = question.config?.cols || question.columns || question.options || [];
      const rowAnswers = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
      for (const [index, row] of rows.entries()) {
        const rowId = String(row?.id ?? row?.value ?? row?.label ?? row ?? `row_${index + 1}`);
        const answer = rowAnswers[rowId];
        if (question.required && isEmpty(answer)) { errors[`${id}.${rowId}`] = 'Answer this row.'; continue; }
        const selected = Array.isArray(answer) ? answer.map(String) : isEmpty(answer) ? [] : [String(answer)];
        const allowedColumns = columns.map((column: any, columnIndex: number) => String(column?.value ?? column?.id ?? column?.label ?? column?.name ?? column ?? columnIndex));
        if (selected.some(item => !allowedColumns.includes(item))) errors[`${id}.${rowId}`] = 'Select a valid grid option.';
      }
    }
    if (['text', 'short_text'].includes(normalized(question.type)) && normalized(question.subtype) === 'email' && !isEmpty(value) && !EMAIL_PATTERN.test(String(value))) {
      errors[id] = 'Enter a valid email address.';
    }
  }
  return { answers, errors };
}

function feedbackQuestionVisible(question: any, answers: Record<string, unknown>) {
  const showIf = question?.showIf ?? question?.show_if;
  if (showIf && answers[String(showIf.questionId ?? showIf.question_id ?? '')] !== (showIf.equals ?? showIf.value)) return false;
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
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!EMAIL_PATTERN.test(email)) return res.status(400).json({ message: 'Enter a valid email address.', fields: { email: 'Enter a valid email address.' } });
  try {
    const form = { data: await resolveEvaluationTemplate(eventId, { sessionId }) };
    const validation = validateFeedbackAnswers(form, req.body?.answers);
    if (Object.keys(validation.errors).length) return res.status(400).json({ message: 'Review the highlighted feedback answers.', fields: validation.errors });
    const { data: participant, error: participantError } = await attendanceSupabase.from('event_participants')
      .select('id').eq('event_id', eventId).ilike('email', email).limit(1).maybeSingle();
    if (participantError) throw participantError;
    if (!participant) return res.status(404).json({ message: 'No participant with this email was found for the event.' });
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
      email,
      answers: validation.answers,
      submitted_at: new Date().toISOString(),
    }).select('id').single();
    if (error?.code === '23505') return res.status(409).json({ message: 'You have already submitted feedback for this session.' });
    if (error) throw error;
    return res.status(201).json({ message: 'Feedback submitted successfully.', data: { submission_id: data.id } });
  } catch (error) {
    const status = Number((error as any)?.status);
    if (status >= 400 && status <= 599) return res.status(status).json({ message: (error as Error).message });
    console.error('Evaluation feedback database submission failed:', error);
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
  const requiredFields = Array.isArray(template?.data?.requiredFields) ? template.data.requiredFields.map(String) : [];
  for (const id of requiredFields) allowed.add(id);
  for (const question of questions) {
    if (question?.hasOther && question.id) allowed.add(`${question.id}_other`);
  }
  for (const key of Object.keys(answers)) if (!allowed.has(key)) delete answers[key];

  for (const question of questions) {
    const id = String(question?.id || '');
    const condition = question?.showIf ?? question?.show_if;
    if (condition && answers[String(condition.questionId ?? condition.question_id ?? '')] !== (condition.equals ?? condition.value)) {
      delete answers[id];
      delete answers[`${id}_other`];
      continue;
    }
    if (!id || normalized(question.type) === 'header') continue;
    const value = answers[id];
    const required = Boolean(question.required);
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
      if (question.required && question.statements.some((_: unknown, index: number) => isEmpty(likert[String(index)]))) {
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
      if (question.hasOther && isOtherAnswer(question, value) && isEmpty(answers[`${id}_other`])) {
        errors[`${id}_other`] = 'Please provide the other option.';
      }
    }
  }
  for (const id of requiredFields) {
    const configuredQuestion = questions.find(question => String(question?.id || '') === id);
    const condition = configuredQuestion?.showIf ?? configuredQuestion?.show_if;
    if (condition && answers[String(condition.questionId ?? condition.question_id ?? '')] !== (condition.equals ?? condition.value)) continue;
    if (isEmpty(answers[id])) errors[id] = `${id.replace(/_/g, ' ')} is required.`;
  }
  return { answers, errors };
}

function choicesForLikert(question: any) {
  const direct = questionOptions({ ...question, type: 'choice' });
  if (direct.length) return direct;
  const scale = question.likertScaleType ?? question.likert_scale_type ?? question.config?.likertScaleType;
  if (Array.isArray(scale)) return scale.map((item: any, index: number) => ({ value: String(item?.value ?? item?.id ?? item?.label ?? item), label: String(item?.label ?? item?.name ?? item?.value ?? item) })).filter((item: any) => item.value && item.label);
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
      const email = String(req.body?.email || '').trim();
      const fullName = String(req.body?.full_name || '').trim();
      const roleId = String(req.body?.role_id || '');
      const metadata = req.body?.metadata && typeof req.body.metadata === 'object' && !Array.isArray(req.body.metadata)
        ? { ...(req.body.metadata as Record<string, unknown>) } : {};
      const answers = req.body?.answers && typeof req.body.answers === 'object' && !Array.isArray(req.body.answers)
        ? { ...(req.body.answers as Record<string, unknown>) } : {};
      if (!EMAIL_PATTERN.test(email)) return res.status(400).json({ message: 'Enter a valid email address.', fields: { email: 'Enter a valid email address.' } });
      if (!fullName) return res.status(400).json({ message: 'Full name is required.', fields: { full_name: 'Full name is required.' } });
      if (!UUID_PATTERN.test(roleId)) return res.status(400).json({ message: 'Choose a valid participant category.', fields: { role_id: 'Participant category is required.' } });
      const pData: Record<string, unknown> = { email, full_name: fullName, role_id: roleId, metadata };
      if (Object.keys(answers).length) pData.answers = answers;
      const { data, error } = await attendanceSupabase.rpc('submit_scheduled_walkin', { p_event: eventId, p_session: sessionId, p_data: pData });
      if (error) {
        const status = /^PT400$/.test(error.code || '') ? 400 : /^PT404$/.test(error.code || '') ? 404 : /^PT409$/.test(error.code || '') ? 409 : /^PT410$/.test(error.code || '') ? 410 : 503;
        return res.status(status).json({ message: error.code === 'PT409' && /already checked|duplicate/i.test(error.message)
          ? 'You have already checked in to this session.' : error.message || 'Unable to save walk-in check-in.' });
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
      const pData: Record<string, unknown> = { student_number: String(studentNumber) };
      if (Object.keys(rpcAnswers).length) pData.answers = rpcAnswers;
      const rpcName = eventId === 'dd191aad-6220-4683-96e0-c82e051acb9c' ? 'submit_summit_session_attendance' : 'submit_scheduled_student_attendance';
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
        const status = /^PT400$/.test(error.code || '') ? 400 : /^PT404$/.test(error.code || '') ? 404 : /^PT409$/.test(error.code || '') ? 409 : /^PT410$/.test(error.code || '') ? 410 : 503;
        return res.status(status).json({ message: error.code === 'PT409' && /already checked|duplicate/i.test(error.message)
          ? 'You have already checked in to this session.' : error.message || 'Unable to save attendance.' });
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
      const args = rpcName === 'submit_scheduled_event'
        ? { p_event: eventId, p_action: 'attendance', p_session: sessionId, p_data: pData }
        : { p_event: eventId, p_session: sessionId, p_data: pData };
      const { data, error } = await attendanceSupabase.rpc(rpcName, args as any);
      if (error) {
        const status = /^PT400$/.test(error.code || '') ? 400 : /^PT404$/.test(error.code || '') ? 404 : /^PT409$/.test(error.code || '') ? 409 : /^PT410$/.test(error.code || '') ? 410 : 503;
        return res.status(status).json({ message: error.code === 'PT409' && /already checked|duplicate/i.test(error.message)
          ? 'You have already checked in to this session.' : error.message || 'Unable to save attendance.' });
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
    console.error('Attendance database submission failed:', { code: (error as any)?.code || 'unknown' });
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
