import { randomBytes } from 'node:crypto';
import { supabase } from '../supabase/client.js';
import { config } from '../config/index.js';
import { resolveEvaluationTemplate } from '../services/evaluationTemplateService.js';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COOKIE = 'ccs_evaluation_session';
const SESSION_TTL = 30 * 60 * 1000;
const eligibility = new Map();
function setCookie(res, id) {
    const production = process.env.NODE_ENV === 'production';
    res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(id)}; HttpOnly; SameSite=${production ? 'None' : 'Lax'}; Path=/api/events; Max-Age=1800${production ? '; Secure' : ''}`);
}
function getCookie(req) {
    const entry = (req.headers.cookie || '').split(';').map(item => item.trim()).find(item => item.startsWith(`${COOKIE}=`));
    return entry ? decodeURIComponent(entry.slice(COOKIE.length + 1)) : undefined;
}
function normalize(value) { return String(value ?? '').trim().toLowerCase(); }
function empty(value) { return value === undefined || value === null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && !value.length); }
function questions(template) { return (template.pages || []).flatMap((page) => page.questions || []); }
function options(question) {
    const result = (Array.isArray(question.options) ? question.options : []).map((option) => typeof option === 'string'
        ? { value: option, label: option }
        : { value: String(option?.value ?? option?.id ?? option?.label ?? option?.name ?? ''), label: String(option?.label ?? option?.name ?? option?.value ?? option?.id ?? '') })
        .filter((item) => item.value && item.label);
    if (question.hasOther && !result.some((item) => ['other', 'others'].includes(normalize(item.value)) || ['other', 'others'].includes(normalize(item.label))))
        result.push({ value: 'other', label: 'Other' });
    return result;
}
function visible(question, responses) {
    return (question.visibility || []).every((condition) => {
        const actual = responses[condition.fieldId];
        if (condition.operator === 'equals')
            return String(actual ?? '') === String(condition.value ?? '');
        if (condition.operator === 'notEquals')
            return String(actual ?? '') !== String(condition.value ?? '');
        return Array.isArray(actual) ? actual.map(String).includes(String(condition.value)) : String(actual ?? '').includes(String(condition.value));
    });
}
export const getEventEvaluationTemplate = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const eventId = String(req.params.eventId || '');
    const sessionId = String(req.query.sessionId || '') || undefined;
    const legacySession = String(req.query.session || '') || undefined;
    if (!UUID.test(eventId))
        return res.status(400).json({ message: 'A valid event ID is required.' });
    if (sessionId && !UUID.test(sessionId))
        return res.status(400).json({ message: 'A valid evaluation session ID is required.' });
    try {
        const data = await resolveEvaluationTemplate(eventId, { sessionId, legacySession });
        return res.status(200).json({ data });
    }
    catch (error) {
        const status = Number(error?.status) || 503;
        return res.status(status).json({ message: error.message || 'Unable to load evaluation template.' });
    }
};
/** Legacy verification/submission URLs are disabled; event-scoped flow is required. */
export const legacyEvaluationUnavailable = (_req, res) => res.status(410).json({
    message: 'Legacy evaluation verification and submission are no longer available. Use the event-scoped evaluation form.',
});
/**
 * Interim eligibility adapter: the repository has no ZapRoll evaluation eligibility contract.
 * It only verifies legacy AM/PM records locally; session-UUID ZapRoll checks must wait for that contract.
 */
export const verifyEventEvaluationEligibility = async (req, res) => {
    const eventId = String(req.params.eventId || '');
    const templateId = String(req.body?.template_id || '');
    const sessionId = String(req.body?.session_id || '') || undefined;
    const role = String(req.body?.role || 'student').toLowerCase();
    const studentId = String(req.body?.student_id || '').trim();
    if (!UUID.test(eventId) || !UUID.test(templateId))
        return res.status(400).json({ message: 'Valid event and evaluation template IDs are required.' });
    if (role !== 'student')
        return res.status(503).json({ message: 'Evaluation eligibility for this respondent type requires a confirmed ZapRoll identity contract.' });
    if (sessionId)
        return res.status(503).json({ message: 'ZapRoll session attendance lookup is not configured for evaluation eligibility.' });
    if (!studentId)
        return res.status(400).json({ message: 'Student ID is required.' });
    try {
        const template = await resolveEvaluationTemplate(eventId, { legacySession: String(req.body?.session || '') || undefined });
        if (template.id !== templateId)
            return res.status(400).json({ message: 'The evaluation template does not match the active event form.' });
        const sessionType = String(template.session_type || '');
        const attendanceField = sessionType === 'am-eval' ? 'am_scanned_at' : sessionType === 'pm-eval' ? 'pm_scanned_at' : '';
        if (!attendanceField)
            return res.status(503).json({ message: 'The active template has no documented legacy eligibility session mapping.' });
        const { data: registration, error: registrationError } = await supabase
            .from('registrations').select('id, full_name, external_id').eq('external_id', studentId).eq('event_id', eventId).maybeSingle();
        if (registrationError)
            throw registrationError;
        if (!registration)
            return res.status(404).json({ message: 'No registration was found for this Student ID.' });
        const { data: attendance, error: attendanceError } = await supabase
            .from('attendance').select('*').eq('participant_id', registration.id).maybeSingle();
        if (attendanceError)
            throw attendanceError;
        if (!attendance || !attendance[attendanceField])
            return res.status(403).json({ message: 'Attendance could not be verified for this evaluation session.' });
        const submittedField = sessionType === 'am-eval' ? 'am_eval_submitted_at' : 'pm_eval_submitted_at';
        const { data: existing, error: responseError } = await supabase
            .from('evaluation_responses').select(submittedField).eq('registration_id', registration.id).maybeSingle();
        if (responseError)
            throw responseError;
        if (existing && existing[submittedField])
            return res.status(409).json({ message: 'An evaluation response already exists for this session.' });
        const id = randomBytes(32).toString('hex');
        eligibility.set(id, { eventId, templateId, sessionType, registrationId: registration.id, role, name: registration.full_name, expiresAt: Date.now() + SESSION_TTL });
        setCookie(res, id);
        return res.status(200).json({ verified: true, registration_id: registration.id, full_name: registration.full_name, session_type: sessionType });
    }
    catch (error) {
        console.error('Evaluation eligibility adapter failed.', { code: String(error?.code || 'EVALUATION_ERROR') });
        return res.status(503).json({ message: 'Evaluation eligibility could not be verified.' });
    }
};
function validateResponses(template, source) {
    const errors = {};
    const responses = source && typeof source === 'object' && !Array.isArray(source) ? { ...source } : {};
    const allQuestions = questions(template);
    const allowed = new Set();
    for (const question of allQuestions) {
        if (!question.id || normalize(question.type) === 'header')
            continue;
        allowed.add(String(question.id));
        for (let i = 0; i < (question.statements || []).length; i++)
            allowed.add(`${question.id}_s${i}`);
        if (question.hasOther)
            allowed.add(`${question.id}_other`);
    }
    for (const key of Object.keys(responses))
        if (!allowed.has(key))
            delete responses[key];
    for (const question of allQuestions) {
        const id = String(question.id || '');
        if (!id || normalize(question.type) === 'header' || !visible(question, responses))
            continue;
        const type = normalize(question.type);
        if (type === 'likert') {
            const statements = Array.isArray(question.statements) ? question.statements : [];
            for (let i = 0; i < statements.length; i++) {
                const key = `${id}_s${i}`;
                if (question.required && empty(responses[key]))
                    errors[key] = `${question.label || 'This item'} requires an answer.`;
            }
            continue;
        }
        const value = responses[id];
        if (question.required && (empty(value) || (type === 'privacy' && value !== true))) {
            errors[id] = `${question.label || id} is required.`;
            continue;
        }
        if (empty(value))
            continue;
        const allowedOptions = options(question);
        if (['radio', 'choice', 'multiple_choice', 'dropdown', 'select', 'checkbox'].includes(type) && allowedOptions.length) {
            const picked = Array.isArray(value) ? value.map(String) : [String(value)];
            if (picked.some(item => !allowedOptions.some(option => option.value === item || option.label === item)))
                errors[id] = 'Select a valid option.';
            if (question.hasOther && picked.some(item => ['other', 'others'].includes(normalize(item))) && empty(responses[`${id}_other`]))
                errors[`${id}_other`] = 'Please specify the other option.';
        }
        if (type === 'linear_scale') {
            const min = Number(question.config?.scale_start ?? question.min ?? 1);
            const max = Number(question.config?.scale_end ?? question.max ?? 5);
            if (!Number.isFinite(Number(value)) || Number(value) < min || Number(value) > max)
                errors[id] = 'Choose a valid scale value.';
        }
        if (['grid_multiple_choice', 'grid_checkbox'].includes(type)) {
            const rows = question.config?.rows || question.rows || [];
            const columns = question.config?.cols || question.columns || question.options || [];
            const rowIds = rows.map((row) => String(row.id ?? row.label ?? row));
            const colValues = columns.map((col) => String(col.value ?? col.id ?? col.label ?? col));
            if (!value || typeof value !== 'object' || Array.isArray(value)) {
                errors[id] = 'Complete the grid responses.';
                continue;
            }
            for (const rowId of rowIds) {
                const answer = value[rowId];
                if (question.required && empty(answer))
                    errors[`${id}.${rowId}`] = 'Answer this row.';
                const selected = Array.isArray(answer) ? answer.map(String) : empty(answer) ? [] : [String(answer)];
                if (selected.some(item => !colValues.includes(item)))
                    errors[`${id}.${rowId}`] = 'Select a valid grid option.';
            }
        }
    }
    return { responses, errors };
}
export const submitEventEvaluationResponse = async (req, res) => {
    const eventId = String(req.params.eventId || '');
    const templateId = String(req.body?.template_id || '');
    const sessionId = String(req.body?.session_id || '') || undefined;
    const registrationId = String(req.body?.registration_id || '');
    if (!UUID.test(eventId) || !UUID.test(templateId) || !UUID.test(registrationId))
        return res.status(400).json({ message: 'Valid event, template, and verified respondent IDs are required.' });
    const sessionKey = getCookie(req);
    const verified = sessionKey ? eligibility.get(sessionKey) : undefined;
    if (!verified || verified.expiresAt <= Date.now() || verified.eventId !== eventId || verified.templateId !== templateId || verified.registrationId !== registrationId || verified.sessionId !== sessionId) {
        return res.status(401).json({ message: 'Verify evaluation eligibility before submitting.' });
    }
    try {
        const template = await resolveEvaluationTemplate(eventId, { sessionId, legacySession: String(req.body?.session || '') || undefined });
        if (template.id !== templateId || (sessionId && template.sessionId !== sessionId))
            return res.status(400).json({ message: 'The evaluation template does not match this event and session.' });
        const validation = validateResponses(template, req.body?.responses);
        if (Object.keys(validation.errors).length)
            return res.status(400).json({ message: 'Review the highlighted evaluation answers.', fields: validation.errors });
        const requiresPrivacy = questions(template).some((question) => normalize(question.type) === 'privacy' && question.required);
        if (requiresPrivacy && config.zaproll.privacyNoticeVersion.trim())
            validation.responses.privacy_notice_version = config.zaproll.privacyNoticeVersion.trim();
        let result;
        if (verified.sessionType === 'am-eval' || verified.sessionType === 'pm-eval') {
            const isPm = verified.sessionType === 'pm-eval';
            const submittedField = isPm ? 'pm_eval_submitted_at' : 'am_eval_submitted_at';
            const responsesField = isPm ? 'pm_eval_responses' : 'am_eval_responses';
            const { data: existing, error: existingError } = await supabase.from('evaluation_responses').select('*').eq('registration_id', registrationId).maybeSingle();
            if (existingError)
                throw existingError;
            if (existing && existing[submittedField])
                return res.status(409).json({ message: 'An evaluation response already exists for this session.' });
            const { data, error } = await supabase.from('evaluation_responses').upsert({
                id: existing?.id,
                template_id: templateId,
                registration_id: registrationId,
                [submittedField]: new Date().toISOString(),
                [responsesField]: validation.responses,
            }).select();
            if (error)
                throw error;
            result = data?.[0];
        }
        else if (sessionId) {
            // Interim persistence follows the existing survey schema; ZapRoll evaluation submission is undocumented.
            const { data, error } = await supabase.from('evaluation_responses').insert({
                template_id: templateId,
                registration_id: registrationId,
                session_id: sessionId,
                responses: validation.responses,
                submitted_at: new Date().toISOString(),
            }).select();
            if (error?.code === '23505')
                return res.status(409).json({ message: 'An evaluation response already exists for this session.' });
            if (error)
                throw error;
            result = data?.[0];
        }
        else {
            return res.status(503).json({ message: 'Evaluation persistence is not configured for this template session.' });
        }
        if (sessionKey)
            eligibility.delete(sessionKey);
        res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=${process.env.NODE_ENV === 'production' ? 'None' : 'Lax'}; Path=/api/events; Max-Age=0${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`);
        return res.status(201).json({ message: 'Evaluation submitted successfully.', data: result });
    }
    catch (error) {
        console.error('Evaluation submission adapter failed.', { code: String(error?.code || 'EVALUATION_ERROR') });
        return res.status(503).json({ message: 'Evaluation response could not be saved.' });
    }
};
