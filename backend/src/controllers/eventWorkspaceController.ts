import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { Request, Response } from 'express';
import { sendEmailVerificationCode } from '../utils/mailer.js';
import { config } from '../config/index.js';
import { resolveAttendanceForm } from '../services/attendanceTemplateService.js';
import { saveEventCheckIn } from '../services/attendanceCheckInService.js';
import { saveEventParticipant } from '../services/participantRegistrationService.js';

const SESSION_COOKIE = 'ccs_pre_reg_session';
const SESSION_TTL_MS = 60 * 60 * 1000;
const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_COOLDOWN_MS = 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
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

function hashOtp(sessionId: string, code: string) {
  return createHash('sha256').update(`${sessionId}:${code}`).digest();
}

export const requestEmailVerification = async (req: Request, res: Response) => {
  const { eventId } = req.params;
  const email = String(req.body?.email || '').trim().toLowerCase();
  const attendanceSessionId = String(req.body?.attendance_session_id || '');
  const evaluationSessionId = String(req.body?.evaluation_session_id || '');
  if (!UUID_PATTERN.test(eventId)) return res.status(400).json({ message: 'Invalid event ID.' });
  if (!EMAIL_PATTERN.test(email)) return res.status(400).json({ message: 'Enter a valid email address.' });

  try {
    if (attendanceSessionId) {
      if (!UUID_PATTERN.test(attendanceSessionId)) return res.status(400).json({ message: 'Invalid attendance session ID.' });
      const attendanceForm = await resolveAttendanceForm(attendanceSessionId, eventId);
      if (attendanceForm.data.eventId !== eventId) return res.status(400).json({ message: 'The attendance session does not match this event.' });
    } else if (evaluationSessionId) {
      const sessionId = evaluationSessionId;
      if (!UUID_PATTERN.test(sessionId)) return res.status(400).json({ message: 'Invalid evaluation session ID.' });
      const form = await callZapRoll(`/api/event-workspace/forms/${encodeURIComponent(sessionId)}?type=evaluation`);
      if (form.status !== 200) return sendUpstreamResponse(res, form);
      const formData = form.body?.data || form.body;
      if (String(formData?.eventId || '') !== eventId || String(formData?.sessionId || formData?.id || '') !== sessionId) {
        return res.status(400).json({ message: 'The evaluation session does not match this event.' });
      }
    } else {
      const eventConfig = await callZapRoll(`/api/event-workspace/${encodeURIComponent(eventId)}/config?form=pre-registration`);
      if (eventConfig.status === 410 || (eventConfig.status === 200 && eventConfig.body?.data?.event?.pre_reg_open === false)) {
        return res.status(410).json({ message: 'Pre-registration is closed.' });
      }
      if (eventConfig.status !== 200) return sendUpstreamResponse(res, eventConfig);
    }
  } catch (error) {
    const status = Number((error as any)?.status);
    if (status >= 400 && status <= 599) return res.status(status).json({ message: (error as Error).message });
    console.error('ZapRoll event check before email verification failed:', error);
    return res.status(503).json({ message: 'Unable to reach the registration service.' });
  }

  const now = Date.now();
  const { id, state } = getOrCreateSession(req, res, eventId);
  const lastSentAt = emailSendTimes.get(email);
  if ((state.lastOtpSentAt && now - state.lastOtpSentAt < OTP_COOLDOWN_MS) || (lastSentAt && now - lastSentAt < OTP_COOLDOWN_MS)) {
    return res.status(429).json({ message: 'Please wait before requesting another verification code.' });
  }

  const code = String(randomInt(100000, 1_000_000));
  state.pendingEmail = email;
  state.verifiedEmail = undefined;
  state.otpHash = hashOtp(id, code).toString('hex');
  state.otpExpiresAt = now + OTP_TTL_MS;
  state.otpAttempts = 0;
  state.lastOtpSentAt = now;
  state.expiresAt = now + SESSION_TTL_MS;
  emailSendTimes.set(email, now);

  try {
    await sendEmailVerificationCode(email, code);
    return res.status(200).json({ message: 'Verification code sent. Check your email.' });
  } catch (error) {
    state.otpHash = undefined;
    state.otpExpiresAt = undefined;
    console.error('Email verification delivery failed:', error);
    return res.status(503).json({ message: 'Email verification is temporarily unavailable. Please try again later.' });
  }
};

export const confirmEmailVerification = (req: Request, res: Response) => {
  const { eventId } = req.params;
  const code = String(req.body?.code || '').trim();
  if (!UUID_PATTERN.test(eventId)) return res.status(400).json({ message: 'Invalid event ID.' });
  const session = findSession(req, eventId);
  if (!session?.state.pendingEmail || !session.state.otpHash || !session.state.otpExpiresAt) {
    return res.status(400).json({ message: 'Request a new verification code first.' });
  }
  if (session.state.otpExpiresAt <= Date.now()) {
    session.state.otpHash = undefined;
    return res.status(400).json({ message: 'The verification code expired. Request a new code.' });
  }
  if (session.state.otpAttempts >= OTP_MAX_ATTEMPTS) {
    session.state.otpHash = undefined;
    return res.status(429).json({ message: 'Too many incorrect attempts. Request a new code.' });
  }

  session.state.otpAttempts += 1;
  const expected = Buffer.from(session.state.otpHash, 'hex');
  const received = hashOtp(session.id, code);
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
    return res.status(400).json({ message: 'That verification code is incorrect.' });
  }

  session.state.verifiedEmail = session.state.pendingEmail;
  session.state.otpHash = undefined;
  session.state.otpExpiresAt = undefined;
  session.state.expiresAt = Date.now() + SESSION_TTL_MS;
  return res.status(200).json({ verified: true, email: session.state.verifiedEmail });
};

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

  const role = asRecord(source.role) || asRecord(source.event_role) || {};
  const requiredFields = source.requiredFields
    ?? source.required_fields
    ?? role.required_fields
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
  if (!['pre-registration', 'attendance', 'evaluation'].includes(type)) return res.status(400).json({ message: 'The requested form type is not supported.' });
  if (!UUID_PATTERN.test(roleId)) return res.status(400).json({ message: type === 'attendance' ? 'Invalid attendance session ID.' : 'Invalid participant category ID.' });
  try {
    if (type === 'attendance') {
      const attendanceForm = await resolveAttendanceForm(roleId);
      return res.status(200).json(attendanceForm);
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

function validateMetadata(template: any, roleName: string, sourceMetadata: unknown, configData: any = {}, selectedCategory: any = null) {
  const errors: Record<string, string> = {};
  const metadata = sourceMetadata && typeof sourceMetadata === 'object' && !Array.isArray(sourceMetadata)
    ? { ...(sourceMetadata as Record<string, unknown>) }
    : {};
  const questions = collectQuestions(template.data.pages);
  const privacyQuestion = questions.find(question => question.id === 'privacy_acknowledgment');
  if (!isEmpty(metadata.privacy_acknowledgment)) {
    const consent = canonicalConsent(privacyQuestion, metadata.privacy_acknowledgment);
    if (consent) metadata.privacy_acknowledgment = consent;
  }
  const allowedKeys = new Set<string>([
    ...questions.map(question => String(question.id || '')).filter(Boolean),
    ...requiredFieldIds(template.data.requiredFields),
    'participant_category_other', 'referral_source_other', 'privacy_acknowledgment',
    'participant_category',
  ]);
  const sessionChoices = Array.isArray(configData.sessionChoices) ? configData.sessionChoices : [];
  for (const choice of sessionChoices) if (choice?.day != null) allowedKeys.add(`day_${choice.day}_session_id`);
  if (sessionChoices.length) ['day_1_session_id', 'day_2_session_id', 'day_3_session_id'].forEach(key => allowedKeys.add(key));
  for (const question of questions) {
    if (question.hasOther && question.id) allowedKeys.add(`${question.id}_other`);
  }
  for (const key of Object.keys(metadata)) {
    if (!allowedKeys.has(key)) delete metadata[key];
  }

  const required = new Set(requiredFieldIds(template.data.requiredFields));
  for (const question of questions) {
    if (question.id && question.required && String(question.type).toLowerCase() !== 'header') required.add(String(question.id));
  }
  if (selectedCategory) required.add('participant_category');
  if (selectedCategory ? selectedCategory.hasOther === true : normalized(roleName) === 'other') required.add('participant_category_other');
  if (sessionChoices.length) { required.add('day_1_session_id'); required.add('day_2_session_id'); required.delete('day_3_session_id'); }

  for (const key of required) {
    if (key === 'full_name' || key === 'email' || key === 'role_id') continue;
    if (isEmpty(metadata[key])) errors[key] = `${key.replace(/_/g, ' ')} is required.`;
  }

  for (const question of questions) {
    const id = String(question.id || '');
    if (!id || normalized(question.type) === 'header' || isEmpty(metadata[id])) continue;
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
        required.add(otherKey);
        if (isEmpty(metadata[otherKey])) errors[otherKey] = 'Please provide the other option.';
      }
    }
  }

  const hasOtherCategory = selectedCategory ? selectedCategory.hasOther === true : normalized(roleName) === 'other';
  if (hasOtherCategory && isEmpty(metadata.participant_category_other)) {
    errors.participant_category_other = 'Please describe your participant category.';
  } else if (!hasOtherCategory) {
    delete metadata.participant_category_other;
  }
  const referralQuestion = questions.find(question => question.id === 'referral_source');
  if (isOtherAnswer(referralQuestion, metadata.referral_source) && isEmpty(metadata.referral_source_other)) {
    errors.referral_source_other = 'Please describe your referral source.';
  } else if (normalized(metadata.referral_source) !== 'other') {
    delete metadata.referral_source_other;
  }

  const privacy = normalized(metadata.privacy_acknowledgment);
  if (privacy && !['agree', 'decline'].includes(privacy)) {
    errors.privacy_acknowledgment = 'Choose agree or decline for the privacy notice.';
  } else if (privacy === 'decline') {
    errors.privacy_acknowledgment = 'You must agree to the privacy notice to complete registration.';
  }

  for (const [key, value] of Object.entries(metadata)) {
    if (/^(student_number|.*(?:contact|phone|mobile|telephone).*)$/i.test(key) && value !== undefined && value !== null) {
      metadata[key] = String(value);
    }
    if (/^day_.*_session_id$/i.test(key)) {
      if (typeof value !== 'string' || !UUID_PATTERN.test(value)) errors[key] = 'Choose a valid session.';
      else {
        const day = Number(String(key).match(/^day_(\d+)_session_id$/i)?.[1]);
        const dayChoices = sessionChoices.filter((choice: any) => Number(choice.day) === day);
        if (!dayChoices.length || !dayChoices.some((choice: any) => String(choice.id ?? choice.session_id ?? choice.value) === value)) errors[key] = 'Choose a valid session for this day.';
      }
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

    template.data.requiredFields = [...new Set([
      ...requiredFieldIds(template.data.requiredFields),
      ...requiredFieldIds(selectedRole.required_fields),
    ])];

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

    const { metadata, errors } = validateMetadata(template, String(selectedRole.name), req.body?.metadata, configResult.body?.data || {}, selectedCategory);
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
    const status = Number((error as any)?.status);
    if (status === 409 || status === 503) return res.status(status).json({ message: (error as Error).message });
    const databaseError = error as any;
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
    if (normalized(question?.type) === 'likert' && Array.isArray(question.statements)) question.statements.forEach((_: unknown, index: number) => allowed.add(`${question.id}_s${index}`));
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
      for (let index = 0; index < question.statements.length; index++) {
        const statementKey = `${id}_s${index}`;
        const answer = answers[statementKey];
        if (question.required && isEmpty(answer)) errors[statementKey] = 'Answer this statement.';
        else if (!isEmpty(answer) && (!Number.isFinite(Number(answer)) || Number(answer) < 1 || Number(answer) > 5)) errors[statementKey] = 'Choose a valid rating.';
      }
      continue;
    }
    const value = answers[id];
    if (question.required && (isEmpty(value) || (normalized(question.type) === 'privacy' && value !== true))) {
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
  return (Array.isArray(question?.visibility) ? question.visibility : []).every((condition: any) => {
    const actual = answers[String(condition.fieldId || '')];
    const expected = String(condition.value ?? '');
    if (condition.operator === 'equals') return String(actual ?? '') === expected;
    if (condition.operator === 'notEquals') return String(actual ?? '') !== expected;
    return Array.isArray(actual) ? actual.map(String).includes(expected) : String(actual ?? '').includes(expected);
  });
}

/** Server-side proxy for the documented ZapRoll session feedback contract. */
export const submitEvaluationFeedback = async (req: Request, res: Response) => {
  const eventId = String(req.params.eventId || '');
  const sessionId = String(req.body?.session_id || '');
  if (!UUID_PATTERN.test(eventId) || !UUID_PATTERN.test(sessionId)) return res.status(400).json({ message: 'Valid event and evaluation session IDs are required.' });
  const session = findSession(req, eventId);
  if (!session?.state.verifiedEmail) return res.status(401).json({ message: 'Verify your email before submitting feedback.' });
  try {
    const formResult = await callZapRoll(`/api/event-workspace/forms/${encodeURIComponent(sessionId)}?type=evaluation`);
    if (formResult.status !== 200) return sendUpstreamResponse(res, formResult);
    const form = normalizePreRegistrationTemplateResponse(formResult.body, sessionId);
    if (!form) return res.status(502).json({ message: 'ZapRoll returned an unsupported evaluation template structure.' });
    const formData = form.data;
    const resolvedSessionId = String(formData.sessionId ?? formData.session_id ?? formData.id ?? sessionId);
    if (String(formData.eventId || '') !== eventId || resolvedSessionId !== sessionId) return res.status(404).json({ message: 'The evaluation form does not match this event and session.' });
    const validation = validateFeedbackAnswers(form, req.body?.answers);
    if (Object.keys(validation.errors).length) return res.status(400).json({ message: 'Review the highlighted feedback answers.', fields: validation.errors });

    const upstream = await callZapRoll(`/api/event-workspace/${encodeURIComponent(eventId)}/submissions/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: sessionId, email: session.state.verifiedEmail, answers: validation.answers }),
    });
    if (upstream.status === 200 || upstream.status === 201) {
      verificationSessions.delete(session.id);
      res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; SameSite=${process.env.NODE_ENV === 'production' ? 'None' : 'Lax'}; Path=/api/event-workspace; Max-Age=0${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`);
    }
    return sendUpstreamResponse(res, upstream);
  } catch (error) {
    console.error('ZapRoll evaluation feedback submission failed:', error);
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
  return questionOptions({ ...question, type: 'choice' });
}

function roleMetadataFieldIds(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(item => typeof item === 'string'
    ? item
    : String((item as any)?.id || (item as any)?.field || (item as any)?.key || (item as any)?.name || ''))
    .map(field => field.replace(/^metadata\./, '')).filter(Boolean);
  if (value && typeof value === 'object') return Object.keys(value as Record<string, unknown>).map(field => field.replace(/^metadata\./, ''));
  return [];
}

function roleMetadataFieldDefinitions(value: unknown): Array<{ id: string; required: boolean; options: Array<{ value: string; label: string }> }> {
  const entries: Array<[string, any]> = Array.isArray(value)
    ? value.map((item: any, index) => [String(item?.id || item?.field || item?.key || item?.name || `field_${index + 1}`), item])
    : value && typeof value === 'object'
      ? Object.entries(value as Record<string, unknown>)
      : [];
  return entries.map(([rawId, raw]) => {
    const id = rawId.replace(/^metadata\./, '');
    const item = raw && typeof raw === 'object' ? raw as Record<string, any> : {};
    const options = Array.isArray(item.options) ? item.options.map((option: any) => {
      if (typeof option === 'string') return { value: option, label: option };
      const label = String(option?.label ?? option?.name ?? option?.value ?? option?.id ?? '');
      return { value: String(option?.value ?? option?.id ?? label), label };
    }).filter((option: { value: string; label: string }) => option.value && option.label) : [];
    return { id, required: Array.isArray(value) ? item.required !== false : Boolean(raw), options };
  }).filter(field => field.id);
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
  if (checkinMode && checkinMode !== 'student-checkin') return res.status(400).json({ message: 'The requested check-in mode is not supported.' });
  try {
    const template = await resolveAttendanceForm(sessionId, eventId);
    if (template?.data?.eventId !== eventId || template?.data?.sessionId !== sessionId) {
      return res.status(400).json({ message: 'The attendance form does not match this event and session.' });
    }

    const answersResult = validateAttendanceAnswers(template, req.body?.answers);
    if (Object.keys(answersResult.errors).length) {
      return res.status(400).json({ message: 'Review the highlighted answers.', fields: answersResult.errors });
    }
    const attendanceQuestionsConfigured = attendanceQuestions(template);
    const confirmationQuestion = attendanceQuestionsConfigured.find((question: any) => {
      const id = normalized(question?.id);
      const label = normalized(question?.label ?? question?.prompt ?? question?.text);
      return ['attendance_confirmation', 'confirm_attendance', 'attendance_confirmed'].includes(id)
        || /confirm.*(attendance|present)|physically present/.test(label);
    });
    if (!confirmationQuestion) {
      return res.status(400).json({ message: 'The attendance template must include a required attendance confirmation question.' });
    }
    const confirmationId = String(confirmationQuestion.id);
    const confirmationValue = answersResult.answers[confirmationId];
    const confirmationText = (Array.isArray(confirmationValue) ? confirmationValue : [confirmationValue])
      .map(value => String(value ?? '').trim().toLowerCase()).join(' ');
    if (isEmpty(confirmationValue) || !/(confirm|present|agree|^yes$|^true$)/.test(confirmationText)) {
      return res.status(400).json({
        message: 'Confirm that you are physically present before checking in.',
        fields: { [confirmationId]: 'Attendance confirmation is required.' },
      });
    }
    const attendanceAnswers = { ...(answersResult.answers as Record<string, unknown>) };

    // New clients submit only configured template answers. Identity is resolved from a
    // template answer (student number) or an existing server-verified email session.
    // Legacy clients may continue to send identity_mode during the transition.
    const identity = template?.data?.identity && typeof template.data.identity === 'object' ? template.data.identity : {};
    const studentNumberField = String(identity.studentNumberField || identity.student_number_field || 'student_number');
    const emailField = String(identity.emailField || identity.email_field || 'email');
    const answerRecord = answersResult.answers as Record<string, unknown>;
    const answerStudentNumber = String(answerRecord[studentNumberField] ?? '').trim();
    const answerEmail = String(answerRecord[emailField] ?? '').trim();
    const verifiedSession = findSession(req, eventId);
    if (!req.body?.identity_mode && answerStudentNumber && answerEmail) {
      return res.status(400).json({ message: 'Submit only the identity answer selected by the attendance template.', fields: { [studentNumberField]: 'Choose one identity method.' } });
    }
    const mode = String(req.body?.identity_mode || (answerStudentNumber ? 'student_number' : answerEmail || verifiedSession?.state.verifiedEmail ? 'verified_email' : ''));

    if (mode === 'student_number') {
      const studentNumber = String(req.body?.student_number || answerStudentNumber).trim();
      if (!studentNumber) return res.status(400).json({ message: 'Student number is required.', fields: { student_number: 'Enter your student number.' } });
      if (isStudentCheckInRateLimited(req, sessionId)) return res.status(429).json({ message: 'Too many student-number attempts. Please wait before trying again.' });
      const saved = await saveEventCheckIn({
        eventId,
        sessionId,
        identity: {
          kind: 'student_number',
          value: studentNumber,
          metadataField: String(identity.studentNumberMetadataField || identity.student_number_metadata_field || 'student_number'),
        },
        answers: attendanceAnswers,
      });
      return res.status(saved.existing ? 200 : 201).json({
        message: saved.existing ? 'Attendance was already recorded for this session.' : 'Attendance recorded successfully.',
        data: { checkin_id: saved.id, checked_in_at: saved.checkedInAt },
      });
    } else if (mode === 'verified_email') {
      const email = req.body?.identity_mode ? verifiedSession?.state.verifiedEmail : (answerEmail || verifiedSession?.state.verifiedEmail);
      if (!email) return res.status(400).json({ message: 'The attendance template must provide an email identity answer.' });
      if (req.body?.identity_mode && !verifiedSession?.state.verifiedEmail) return res.status(401).json({ message: 'Verify your email before checking in.' });
      const roleId = String(req.body?.role_id || answerRecord.role_id || '');
      const fullName = String(req.body?.full_name || answerRecord.full_name || '').trim();
      const sourceMetadata = req.body?.metadata && typeof req.body.metadata === 'object' && !Array.isArray(req.body.metadata)
        ? { ...(req.body.metadata as Record<string, unknown>) }
        : {};
      const isWalkIn = Boolean(roleId || fullName || Object.keys(sourceMetadata).length);
      if (isWalkIn) {
        if (!UUID_PATTERN.test(roleId)) return res.status(400).json({ message: 'Choose a valid participant category.', fields: { role_id: 'Participant category is required.' } });
        if (!fullName) return res.status(400).json({ message: 'Full name is required for walk-in check-in.', fields: { full_name: 'Full name is required.' } });

        const configResult = await callZapRoll(`/api/event-workspace/${encodeURIComponent(eventId)}/config`);
        if (configResult.status !== 200) return sendUpstreamResponse(res, configResult);
        const roles = configResult.body?.data?.roles;
        const selectedRole = Array.isArray(roles) ? roles.find((role: any) => String(role.id) === roleId) : undefined;
        if (!selectedRole) return res.status(400).json({ message: 'The selected category is not available for this event.', fields: { role_id: 'Choose a category for this event.' } });

        const errors: Record<string, string> = {};
        const definitions = roleMetadataFieldDefinitions(selectedRole.required_fields);
        const allowedMetadata = new Set(roleMetadataFieldIds(selectedRole.required_fields));
        for (const fieldId of allowedMetadata) {
          if (sourceMetadata[fieldId] === undefined && answerRecord[fieldId] !== undefined) sourceMetadata[fieldId] = answerRecord[fieldId];
        }
        for (const key of Object.keys(sourceMetadata)) if (!allowedMetadata.has(key)) delete sourceMetadata[key];
        for (const field of definitions) {
          const fieldValue = sourceMetadata[field.id];
          if (field.required && isEmpty(fieldValue)) errors[field.id] = `${field.id.replace(/_/g, ' ')} is required.`;
          else if (!isEmpty(fieldValue) && field.options.length) {
            const selected = Array.isArray(fieldValue) ? fieldValue.map(String) : [String(fieldValue)];
            if (selected.some(option => !field.options.some(allowed => allowed.value === option || allowed.label === option))) errors[field.id] = 'Select a valid option.';
          }
        }
        if (Object.keys(errors).length) return res.status(400).json({ message: 'Complete the required walk-in details.', fields: errors });
      }
      const saved = await saveEventCheckIn({
        eventId,
        sessionId,
        identity: { kind: 'email', value: email },
        answers: attendanceAnswers,
      });
      return res.status(saved.existing ? 200 : 201).json({
        message: saved.existing ? 'Attendance was already recorded for this session.' : 'Attendance recorded successfully.',
        data: { checkin_id: saved.id, checked_in_at: saved.checkedInAt },
      });
    } else return res.status(400).json({ message: 'The saved attendance template must include a student_number answer or use a verified email session.' });
  } catch (error) {
    const status = Number((error as any)?.status);
    if (status >= 400 && status <= 599) return res.status(status).json({ message: (error as Error).message });
    console.error('Attendance database submission failed:', { code: (error as any)?.code, message: (error as Error)?.message });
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
