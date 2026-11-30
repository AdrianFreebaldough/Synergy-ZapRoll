import { attendanceSupabase } from '../supabase/attendanceClient.js';
const PRE_REGISTRATION_SOURCE = 'pre-reg';
export const normalizeParticipantStudentNumber = (value) => String(value ?? '').trim().normalize('NFKC').toUpperCase().replace(/[^A-Z0-9]/g, '');
export const normalizeParticipantName = (value) => String(value ?? '').trim().replace(/\s+/g, ' ').toUpperCase();
export const isParticipantNameField = (field) => {
    const normalized = String(field ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    const compact = normalized.replace(/_/g, '');
    return /^(?:(?:full|first|middle|last|given|family|participant|student)?name)$/.test(compact)
        || /(?:^|_)(?:name|surname|suffix)(?:_|$)/.test(normalized);
};
export function normalizeParticipantNameFields(value) {
    if (Array.isArray(value))
        return value.map(normalizeParticipantNameFields);
    if (!value || typeof value !== 'object')
        return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
        key,
        isParticipantNameField(key) && typeof item === 'string' ? normalizeParticipantName(item) : normalizeParticipantNameFields(item),
    ]));
}
async function runDatabaseQuery(operation, query) {
    try {
        const result = await query;
        if (result.error) {
            throw withDatabaseOperation(result.error, operation);
        }
        return result;
    }
    catch (caught) {
        const error = caught;
        if (error?.operation === operation)
            throw error;
        throw withDatabaseOperation(caught, operation);
    }
}
function withDatabaseOperation(source, operation) {
    const original = source;
    const error = new Error(String(original?.message || 'Supabase database request failed.'));
    error.name = String(original?.name || 'SupabaseDatabaseError');
    error.operation = operation;
    for (const key of ['code', 'details', 'hint', 'status', 'statusCode', 'constraint', 'table', 'column']) {
        if (original?.[key] !== undefined)
            error[key] = original[key];
    }
    error.cause = source;
    return error;
}
export async function findEventParticipantDuplicate(input) {
    if (input.studentNumber?.trim()) {
        const studentNumber = normalizeParticipantStudentNumber(input.studentNumber);
        for (let offset = 0;; offset += 1000) {
            const { data, error } = await runDatabaseQuery('duplicate lookup by student number', attendanceSupabase.from('event_participants')
                .select('metadata').eq('event_id', input.eventId).not('metadata->>student_number', 'is', 'null')
                .order('id', { ascending: true }).range(offset, offset + 999));
            if (error)
                throw error;
            const rows = data || [];
            if (rows.some((participant) => normalizeParticipantStudentNumber(participant.metadata?.student_number) === studentNumber)) {
                return { exists: true, matchedBy: 'student_number' };
            }
            if (rows.length < 1000)
                break;
        }
    }
    if (input.email?.trim()) {
        const email = input.email.trim().toLowerCase();
        const { data, error } = await runDatabaseQuery('duplicate lookup by email', attendanceSupabase.from('event_participants')
            .select('id').eq('event_id', input.eventId).ilike('email', email).limit(1).maybeSingle());
        if (error)
            throw error;
        if (data)
            return { exists: true, matchedBy: 'email' };
    }
    return { exists: false };
}
/** Persists a public pre-registration in the ZapRoll event_participants table. */
export async function saveEventParticipant(input) {
    if (!String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim()) {
        throw Object.assign(new Error('Registration database is not configured. Set SUPABASE_SERVICE_ROLE_KEY.'), { status: 503 });
    }
    const fullName = normalizeParticipantName(input.fullName);
    const email = String(input.email || '').trim().toLowerCase();
    const metadata = normalizeParticipantNameFields(input.metadata);
    const { data: role, error: roleError } = await runDatabaseQuery('participant role lookup', attendanceSupabase.from('event_roles')
        .select('id,name').eq('id', input.roleId).eq('event_id', input.eventId).maybeSingle());
    if (roleError)
        throw roleError;
    if (!role)
        throw Object.assign(new Error('The selected participant category is not configured for this event.'), { status: 400, operation: 'participant role lookup' });
    const isStudent = /student/i.test(String(role?.name || ''));
    const studentNumber = String(metadata.student_number ?? '').trim();
    const studentDuplicate = isStudent && studentNumber
        ? await findEventParticipantDuplicate({ eventId: input.eventId, studentNumber })
        : { exists: false };
    const emailDuplicate = await findEventParticipantDuplicate({ eventId: input.eventId, email });
    const duplicate = studentDuplicate.exists ? studentDuplicate : emailDuplicate;
    if (duplicate.exists) {
        throw Object.assign(new Error(duplicate.matchedBy === 'student_number'
            ? 'This student ID is already registered for this event.'
            : 'This email address is already registered. Please use a different email address or contact the organizers for assistance.'), { status: 409 });
    }
    const { data: existing, error: lookupError } = await runDatabaseQuery('existing participant lookup', attendanceSupabase
        .from('event_participants')
        .select('id, metadata')
        .eq('event_id', input.eventId)
        .eq('role_id', input.roleId)
        .ilike('email', email)
        .limit(1)
        .maybeSingle());
    if (lookupError)
        throw lookupError;
    const priorMetadata = existing?.metadata && typeof existing.metadata === 'object' && !Array.isArray(existing.metadata)
        ? existing.metadata
        : {};
    const nextMetadataBase = { ...priorMetadata };
    for (const key of Object.keys(nextMetadataBase)) {
        if (/^day_[123]_session_(?:id|preference)$/i.test(key) || ['day_1_opening_sessions', 'session_ids', 'session_selections'].includes(key)) {
            delete nextMetadataBase[key];
        }
    }
    const participantMetadata = normalizeParticipantNameFields({ ...nextMetadataBase, ...metadata, full_name: fullName });
    const configuredSource = String(input.source || '').trim().toLowerCase();
    const row = {
        event_id: input.eventId,
        role_id: input.roleId,
        email: email || null,
        full_name: fullName || null,
        // This service only creates pre-registrations. Walk-ins are saved through
        // their own atomic flow, so never let a stale deployment env value violate
        // event_participants_source_check here.
        source: configuredSource === PRE_REGISTRATION_SOURCE ? configuredSource : PRE_REGISTRATION_SOURCE,
        metadata: participantMetadata,
    };
    if (existing?.id) {
        const { data, error } = await attendanceSupabase
            .from('event_participants')
            .update(row)
            .eq('id', existing.id)
            .select('id')
            .single();
        if (error?.code === '23505') {
            const emailConflict = /email/i.test(String(error.constraint || error.message || ''));
            throw Object.assign(new Error(emailConflict
                ? 'This email address is already registered. Please use a different email address or contact the organizers for assistance.'
                : 'This student ID is already registered for this event.'), { status: 409 });
        }
        if (error)
            throw error;
        return { id: String(data.id), created: false };
    }
    if (typeof input.capacity === 'number' && Number.isFinite(input.capacity) && input.capacity > 0) {
        const { count, error } = await runDatabaseQuery('participant category capacity lookup', attendanceSupabase
            .from('event_participants')
            .select('id', { count: 'exact', head: true })
            .eq('event_id', input.eventId)
            .eq('role_id', input.roleId));
        if (error)
            throw error;
        if ((count || 0) >= input.capacity) {
            throw Object.assign(new Error('This participant category is full.'), { status: 409 });
        }
    }
    const { data, error } = await runDatabaseQuery('event participant insert', attendanceSupabase
        .from('event_participants')
        .insert(row)
        .select('id')
        .single());
    if (error?.code === '23505') {
        const emailConflict = /email/i.test(String(error.constraint || error.message || ''));
        throw Object.assign(new Error(emailConflict
            ? 'This email address is already registered. Please use a different email address or contact the organizers for assistance.'
            : isStudent ? 'This student ID is already registered for this event.' : 'This email address is already registered for this event.'), { status: 409 });
    }
    if (error)
        throw error;
    return { id: String(data.id), created: true };
}
