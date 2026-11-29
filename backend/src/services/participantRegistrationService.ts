import { attendanceSupabase } from '../supabase/attendanceClient.js';

const PRE_REGISTRATION_SOURCE = 'pre-reg';

export interface ParticipantRegistrationInput {
  eventId: string;
  roleId: string;
  email: string;
  fullName: string;
  metadata: Record<string, unknown>;
  source: string;
  capacity?: number | null;
}

export const normalizeParticipantStudentNumber = (value: unknown) => String(value ?? '').trim().toUpperCase().replace(/[\s-]+/g, '');

async function runDatabaseQuery<T extends { error: any }>(operation: string, query: PromiseLike<T>): Promise<T> {
  try {
    const result = await query;
    if (result.error) {
      throw withDatabaseOperation(result.error, operation);
    }
    return result;
  } catch (caught) {
    const error = caught as any;
    if (error?.operation === operation) throw error;
    throw withDatabaseOperation(caught, operation);
  }
}

function withDatabaseOperation(source: unknown, operation: string) {
  const original = source as any;
  const error = new Error(String(original?.message || 'Supabase database request failed.')) as Error & Record<string, any>;
  error.name = String(original?.name || 'SupabaseDatabaseError');
  error.operation = operation;
  for (const key of ['code', 'details', 'hint', 'status', 'statusCode', 'constraint', 'table', 'column']) {
    if (original?.[key] !== undefined) error[key] = original[key];
  }
  error.cause = source;
  return error;
}

export async function findEventParticipantDuplicate(input: { eventId: string; studentNumber?: string; email?: string }) {
  if (input.studentNumber?.trim()) {
    const studentNumber = normalizeParticipantStudentNumber(input.studentNumber);
    for (let offset = 0; ; offset += 1000) {
      const { data, error } = await runDatabaseQuery('duplicate lookup by student number', attendanceSupabase.from('event_participants')
        .select('metadata').eq('event_id', input.eventId).not('metadata->>student_number', 'is', 'null')
        .order('id', { ascending: true }).range(offset, offset + 999));
      if (error) throw error;
      const rows = data || [];
      if (rows.some((participant: any) => normalizeParticipantStudentNumber(participant.metadata?.student_number) === studentNumber)) {
        return { exists: true, matchedBy: 'student_number' as const };
      }
      if (rows.length < 1000) break;
    }
  }
  if (input.email?.trim()) {
    const email = input.email.trim().toLowerCase();
    const { data, error } = await runDatabaseQuery('duplicate lookup by email', attendanceSupabase.from('event_participants')
      .select('id').eq('event_id', input.eventId).ilike('email', email).limit(1).maybeSingle());
    if (error) throw error;
    if (data) return { exists: true, matchedBy: 'email' as const };
  }
  return { exists: false as const };
}

/** Persists a public pre-registration in the ZapRoll event_participants table. */
export async function saveEventParticipant(input: ParticipantRegistrationInput) {
  if (!String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim()) {
    throw Object.assign(new Error('Registration database is not configured. Set SUPABASE_SERVICE_ROLE_KEY.'), { status: 503 });
  }

  const { data: role, error: roleError } = await runDatabaseQuery('participant role lookup', attendanceSupabase.from('event_roles')
    .select('id,name').eq('id', input.roleId).eq('event_id', input.eventId).maybeSingle());
  if (roleError) throw roleError;
  if (!role) throw Object.assign(new Error('The selected participant category is not configured for this event.'), { status: 400, operation: 'participant role lookup' });
  const isStudent = /student/i.test(String(role?.name || ''));
  const studentNumber = String(input.metadata?.student_number ?? '').trim();
  const duplicate = await findEventParticipantDuplicate({
    eventId: input.eventId,
    ...(isStudent && studentNumber ? { studentNumber } : { email: input.email }),
  });
  if (duplicate.exists) {
    throw Object.assign(new Error(duplicate.matchedBy === 'student_number'
      ? 'This student ID is already registered for this event.'
      : 'This email is already registered for this event.'), { status: 409 });
  }

  const { data: existing, error: lookupError } = await runDatabaseQuery('existing participant lookup', attendanceSupabase
    .from('event_participants')
    .select('id, metadata')
    .eq('event_id', input.eventId)
    .eq('role_id', input.roleId)
    .eq('email', input.email)
    .limit(1)
    .maybeSingle());

  if (lookupError) throw lookupError;

  const priorMetadata = existing?.metadata && typeof existing.metadata === 'object' && !Array.isArray(existing.metadata)
    ? existing.metadata as Record<string, unknown>
    : {};
  const configuredSource = String(input.source || '').trim().toLowerCase();
  const row = {
    event_id: input.eventId,
    role_id: input.roleId,
    email: input.email || null,
    full_name: input.fullName || null,
    // This service only creates pre-registrations. Walk-ins are saved through
    // their own atomic flow, so never let a stale deployment env value violate
    // event_participants_source_check here.
    source: configuredSource === PRE_REGISTRATION_SOURCE ? configuredSource : PRE_REGISTRATION_SOURCE,
    metadata: { ...priorMetadata, ...input.metadata },
  };

  if (existing?.id) {
    const { data, error } = await attendanceSupabase
      .from('event_participants')
      .update(row)
      .eq('id', existing.id)
      .select('id')
      .single();
    if (error?.code === '23505') {
      throw Object.assign(new Error(isStudent
        ? 'This student ID is already registered for this event.'
        : 'This email is already registered for this event.'), { status: 409 });
    }
    if (error) throw error;
    return { id: String(data.id), created: false };
  }

  if (typeof input.capacity === 'number' && Number.isFinite(input.capacity) && input.capacity > 0) {
    const { count, error } = await runDatabaseQuery('participant category capacity lookup', attendanceSupabase
      .from('event_participants')
      .select('id', { count: 'exact', head: true })
      .eq('event_id', input.eventId)
      .eq('role_id', input.roleId));
    if (error) throw error;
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
    throw Object.assign(new Error(isStudent
      ? 'This student ID is already registered for this event.'
      : 'This email is already registered for this event.'), { status: 409 });
  }
  if (error) throw error;
  return { id: String(data.id), created: true };
}
