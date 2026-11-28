import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { Request, Response } from 'express';
import { sendEmailVerificationCode } from '../utils/mailer.js';
import { config } from '../config/index.js';
import { resolveAttendanceForm } from '../services/attendanceTemplateService.js';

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
  if (!UUID_PATTERN.test(eventId)) return res.status(400).json({ message: 'Invalid event ID.' });
  if (!EMAIL_PATTERN.test(email)) return res.status(400).json({ message: 'Enter a valid email address.' });

  try {
    if (attendanceSessionId) {
      if (!UUID_PATTERN.test(attendanceSessionId)) return res.status(400).json({ message: 'Invalid attendance session ID.' });
      const attendanceForm = await callZapRoll(`/api/event-workspace/forms/${encodeURIComponent(attendanceSessionId)}?type=attendance`);
      if (attendanceForm.status !== 200) return sendUpstreamResponse(res, attendanceForm);
      if (attendanceForm.body?.data?.eventId !== eventId || attendanceForm.body?.data?.sessionId !== attendanceSessionId) {
        return res.status(400).json({ message: 'The attendance session does not match this event.' });
      }
    } else {
      const eventConfig = await callZapRoll(`/api/event-workspace/${encodeURIComponent(eventId)}/config?form=pre-registration`);
      if (eventConfig.status === 410 || (eventConfig.status === 200 && eventConfig.body?.data?.event?.pre_reg_open === false)) {
        return res.status(410).json({ message: 'Pre-registration is closed.' });
      }
      if (eventConfig.status !== 200) return sendUpstreamResponse(res, eventConfig);
    }
  } catch (error) {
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

function normalizePreRegistrationTemplateResponse(body: unknown, fallbackRoleId: string) {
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
  if (!['pre-registration', 'attendance'].includes(type)) return res.status(400).json({ message: 'The requested form type is not supported.' });
  if (!UUID_PATTERN.test(roleId)) return res.status(400).json({ message: type === 'attendance' ? 'Invalid attendance session ID.' : 'Invalid participant category ID.' });
  try {
    const result = await callZapRoll(`/api/event-workspace/forms/${encodeURIComponent(roleId)}?type=${encodeURIComponent(type)}`);
    if (result.status === 200 && type === 'pre-registration') {
      const normalizedBody = normalizePreRegistrationTemplateResponse(result.body, roleId);
      if (!normalizedBody) return res.status(502).json({ message: 'ZapRoll returned an unsupported registration template structure.' });
      return res.status(200).json(normalizedBody);
    }
    if (result.status === 200 && type === 'attendance') {
      const attendanceForm = await resolveAttendanceForm(roleId, result.body);
      return res.status(200).json(attendanceForm);
    }
    return sendUpstreamResponse(res, result);
  } catch (error) {
    const status = Number((error as any)?.status);
    if (status >= 400 && status <= 599) return res.status(status).json({ message: (error as Error).message });
    console.error('ZapRoll role form request failed:', error);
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
  if (normalized(question?.type) === 'privacy' && options.length === 0) {
    options.push({ value: 'agree', label: 'Agree' }, { value: 'decline', label: 'Decline' });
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

function validateMetadata(template: any, roleName: string, sourceMetadata: unknown) {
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
  ]);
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
  if (normalized(roleName) === 'student') required.add('student_college');
  if (normalized(roleName) === 'other') required.add('participant_category_other');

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
    if (options.length && ['radio', 'choice', 'dropdown', 'select', 'checkbox'].includes(normalized(question.type))) {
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

  if (normalized(roleName) === 'other' && isEmpty(metadata.participant_category_other)) {
    errors.participant_category_other = 'Please describe your participant category.';
  } else if (normalized(roleName) !== 'other') {
    delete metadata.participant_category_other;
  }
  const referralQuestion = questions.find(question => question.id === 'referral_source');
  if (isOtherAnswer(referralQuestion, metadata.referral_source) && isEmpty(metadata.referral_source_other)) {
    errors.referral_source_other = 'Please describe your referral source.';
  } else if (normalized(metadata.referral_source) !== 'other') {
    delete metadata.referral_source_other;
  }

  const privacy = normalized(metadata.privacy_acknowledgment);
  if (!['agree', 'decline'].includes(privacy)) {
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
    }
  }

  return { metadata, errors };
}

export const submitPreRegistration = async (req: Request, res: Response) => {
  const eventId = String(req.params.eventId);
  if (!UUID_PATTERN.test(eventId)) return res.status(400).json({ message: 'Invalid event ID.' });

  const session = findSession(req, eventId);
  if (!session?.state.verifiedEmail) return res.status(401).json({ message: 'Verify your email before submitting.' });
  const fullName = String(req.body?.full_name || '').trim();
  const roleId = String(req.body?.role_id || '');
  if (!fullName) return res.status(400).json({ message: 'Full name is required.', fields: { full_name: 'Full name is required.' } });
  if (!UUID_PATTERN.test(roleId)) return res.status(400).json({ message: 'Choose a valid participant category.', fields: { role_id: 'Participant category is required.' } });
  if (!config.zaproll.formsApiKey.trim()) return res.status(503).json({ message: 'Registration service is not configured.' });
  const privacyNoticeVersion = config.zaproll.privacyNoticeVersion.trim();
  if (!privacyNoticeVersion) return res.status(503).json({ message: 'The approved privacy notice version is not configured.' });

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

    const formResult = await callZapRoll(`/api/event-workspace/forms/${encodeURIComponent(roleId)}?type=pre-registration`);
    if (formResult.status === 410) return res.status(410).json({ message: 'Pre-registration is closed.' });
    if (formResult.status !== 200) return sendUpstreamResponse(res, formResult);
    const template = normalizePreRegistrationTemplateResponse(formResult.body, roleId);
    if (!template) return res.status(502).json({ message: 'ZapRoll returned an unsupported registration template structure.' });
    if (template?.data?.eventId !== eventId || template?.data?.roleId !== roleId) {
      return res.status(400).json({ message: 'The participant category form does not match this event.' });
    }

    template.data.requiredFields = [...new Set([
      ...requiredFieldIds(template.data.requiredFields),
      ...requiredFieldIds(selectedRole.required_fields),
    ])];

    const { metadata, errors } = validateMetadata(template, String(selectedRole.name), req.body?.metadata);
    if (Object.keys(errors).length) return res.status(400).json({ message: 'Review the highlighted answers.', fields: errors });
    metadata.privacy_notice_version = privacyNoticeVersion;

    const upstream = await callZapRoll(`/api/event-workspace/${encodeURIComponent(eventId)}/submissions/pre-registration`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-ZapRoll-Forms-Key': config.zaproll.formsApiKey,
      },
      body: JSON.stringify({
        email: session.state.verifiedEmail,
        full_name: fullName,
        role_id: roleId,
        metadata,
      }),
    });
    if (upstream.status === 410) return res.status(410).json({ message: 'Pre-registration is closed.' });
    return sendUpstreamResponse(res, upstream);
  } catch (error) {
    console.error('ZapRoll pre-registration submission failed:', error);
    return res.status(503).json({ message: 'Registration service is temporarily unavailable.' });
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
  if (!config.zaproll.formsApiKey.trim()) return res.status(503).json({ message: 'Registration service is not configured.' });

  try {
    const formResult = await callZapRoll(`/api/event-workspace/forms/${encodeURIComponent(sessionId)}?type=attendance`);
    if (formResult.status !== 200) return sendUpstreamResponse(res, formResult);
    const template = await resolveAttendanceForm(sessionId, formResult.body);
    if (template?.data?.eventId !== eventId || template?.data?.sessionId !== sessionId) {
      return res.status(400).json({ message: 'The attendance form does not match this event and session.' });
    }

    const mode = String(req.body?.identity_mode || '');
    const answersResult = validateAttendanceAnswers(template, req.body?.answers);
    if (Object.keys(answersResult.errors).length) {
      return res.status(400).json({ message: 'Review the highlighted answers.', fields: answersResult.errors });
    }
    const payload: Record<string, unknown> = { session_id: sessionId };
    if (req.body?.answers && Object.keys(answersResult.answers).length) payload.answers = answersResult.answers;

    if (mode === 'student_number') {
      const studentNumber = String(req.body?.student_number || '').trim();
      if (!studentNumber) return res.status(400).json({ message: 'Student number is required.', fields: { student_number: 'Enter your student number.' } });
      if (isStudentCheckInRateLimited(req, sessionId)) return res.status(429).json({ message: 'Too many student-number attempts. Please wait before trying again.' });
      payload.student_number = studentNumber;
    } else if (mode === 'verified_email') {
      const session = findSession(req, eventId);
      if (!session?.state.verifiedEmail) return res.status(401).json({ message: 'Verify your email before checking in.' });
      payload.email = session.state.verifiedEmail;

      const roleId = String(req.body?.role_id || '');
      const fullName = String(req.body?.full_name || '').trim();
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
        payload.full_name = fullName;
        payload.role_id = roleId;
        if (Object.keys(sourceMetadata).length) payload.metadata = sourceMetadata;
      }
    } else {
      return res.status(400).json({ message: 'Choose a supported check-in identity method.' });
    }

    const upstream = await callZapRoll(`/api/event-workspace/${encodeURIComponent(eventId)}/submissions/attendance`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-ZapRoll-Forms-Key': config.zaproll.formsApiKey,
      },
      body: JSON.stringify(payload),
    });
    return sendUpstreamResponse(res, upstream);
  } catch (error) {
    const status = Number((error as any)?.status);
    if (status >= 400 && status <= 599) return res.status(status).json({ message: (error as Error).message });
    console.error('ZapRoll attendance submission failed:', error);
    return res.status(503).json({ message: 'Attendance service is temporarily unavailable. Please try again.' });
  }
};

export const checkZapRollHealth = async (_req: Request, res: Response) => {
  try {
    const result = await callZapRoll('/api/health');
    if (result.status >= 200 && result.status < 300) {
      return res.status(200).json({ status: 'ok', zaproll: { status: 'reachable', httpStatus: result.status } });
    }
    return res.status(503).json({ status: 'degraded', zaproll: { status: 'unavailable', httpStatus: result.status } });
  } catch {
    return res.status(503).json({ status: 'degraded', zaproll: { status: 'unreachable' } });
  }
};
