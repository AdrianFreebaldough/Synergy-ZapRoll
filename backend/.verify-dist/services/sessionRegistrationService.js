import { attendanceSupabase } from '../supabase/attendanceClient.js';
const normalizeStudentNumber = (value) => String(value ?? '').trim().normalize('NFKC').toUpperCase().replace(/[^A-Z0-9]/g, '');
/** Return the exact persisted spelling for an identity accepted by our local normalization. */
export async function findRegisteredStudentNumber(eventId, submitted) {
    const target = normalizeStudentNumber(submitted);
    if (!target)
        return null;
    for (let offset = 0;; offset += 1000) {
        const { data, error } = await attendanceSupabase.from('event_participants')
            .select('metadata').eq('event_id', eventId)
            .not('metadata->>student_number', 'is', 'null').range(offset, offset + 999);
        if (error)
            throw Object.assign(new Error(error.message), { ...error, operation: 'find registered student number' });
        const rows = data || [];
        const matching = rows.map((row) => String(row.metadata?.student_number ?? '').trim())
            .filter(value => normalizeStudentNumber(value) === target);
        if (matching.length > 1)
            return null;
        if (matching.length === 1)
            return matching[0];
        if (rows.length < 1000)
            return null;
    }
}
function selectedSessionIds(metadataValue) {
    const metadata = metadataValue && typeof metadataValue === 'object' && !Array.isArray(metadataValue)
        ? metadataValue
        : {};
    const selections = metadata.session_selections && typeof metadata.session_selections === 'object'
        ? Object.values(metadata.session_selections).flatMap(value => Array.isArray(value) ? value : [value])
        : [];
    const values = [
        ...selections,
        metadata.day_1_session_id,
        metadata.day_2_session_id,
        metadata.day_3_session_id,
    ];
    return new Set(values.map(value => String(value ?? '').trim().toLowerCase()).filter(Boolean));
}
/**
 * Repairs a missing session-roster link from an existing registration. This is
 * used before the atomic Summit attendance RPC because older registrations may
 * have saved selected session UUIDs in participant metadata without creating
 * the corresponding event_session_registrations row.
 */
export async function ensureSelectedSessionRegistration(input) {
    let query = attendanceSupabase.from('event_participants')
        .select('id,email,metadata')
        .eq('event_id', input.eventId);
    if (input.identity.kind === 'email') {
        query = query.ilike('email', input.identity.value.trim());
    }
    else {
        query = query.not('metadata->>student_number', 'is', 'null');
    }
    const { data, error } = await query.limit(input.identity.kind === 'email' ? 2 : 5000);
    if (error)
        throw Object.assign(new Error(error.message), { ...error, operation: 'find registered participant for session roster' });
    const matches = (data || []).filter((participant) => {
        if (input.identity.kind === 'email') {
            return String(participant.email || '').trim().toLowerCase() === input.identity.value.trim().toLowerCase();
        }
        return normalizeStudentNumber(participant.metadata?.student_number) === normalizeStudentNumber(input.identity.value);
    });
    // Ambiguous legacy identities must be handled by the authoritative RPC, not
    // attached to an arbitrary participant row.
    if (matches.length !== 1)
        return false;
    const participant = matches[0];
    if (!selectedSessionIds(participant.metadata).has(input.sessionId.toLowerCase()))
        return false;
    const { data: session, error: sessionError } = await attendanceSupabase.from('event_schedule')
        .select('id')
        .eq('id', input.sessionId)
        .eq('event_id', input.eventId)
        .maybeSingle();
    if (sessionError)
        throw Object.assign(new Error(sessionError.message), { ...sessionError, operation: 'validate selected event session' });
    if (!session)
        return false;
    const { data: existing, error: existingError } = await attendanceSupabase.from('event_session_registrations')
        .select('participant_id')
        .eq('event_id', input.eventId)
        .eq('session_id', input.sessionId)
        .eq('participant_id', participant.id)
        .limit(1)
        .maybeSingle();
    if (existingError)
        throw Object.assign(new Error(existingError.message), { ...existingError, operation: 'check session roster registration' });
    if (existing)
        return true;
    const { error: insertError } = await attendanceSupabase.from('event_session_registrations').insert({
        event_id: input.eventId,
        session_id: input.sessionId,
        participant_id: participant.id,
    });
    if (insertError?.code === '23505')
        return true;
    if (insertError)
        throw Object.assign(new Error(insertError.message), { ...insertError, operation: 'repair session roster registration' });
    return true;
}
