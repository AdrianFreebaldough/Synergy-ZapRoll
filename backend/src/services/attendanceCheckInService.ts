import { attendanceSupabase } from '../supabase/attendanceClient.js';

type ParticipantIdentity =
  | { kind: 'student_number'; value: string; metadataField: string }
  | { kind: 'email'; value: string };

type ParticipantRow = {
  id: string;
  event_id: string;
  role_id: string;
  email: string;
  full_name: string;
  metadata: Record<string, unknown> | null;
};

const checkInLocks = new Map<string, Promise<void>>();

async function withCheckInLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = checkInLocks.get(key) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  checkInLocks.set(key, current);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (checkInLocks.get(key) === current) checkInLocks.delete(key);
  }
}

function normalizeStudentNumber(value: unknown) {
  return String(value ?? '').trim().toUpperCase().replace(/[\s-]+/g, '');
}

async function resolveParticipant(eventId: string, identity: ParticipantIdentity): Promise<ParticipantRow | null> {
  let query = attendanceSupabase
    .from('event_participants')
    .select('id,event_id,role_id,email,full_name,metadata')
    .eq('event_id', eventId);

  if (identity.kind === 'email') {
    query = query.ilike('email', identity.value);
  } else {
    // This JSON key comes from a persisted template. Restrict it to a safe PostgREST
    // identifier before using it in a JSON path filter.
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(identity.metadataField)) return null;
    query = query.not(`metadata->>${identity.metadataField}`, 'is', 'null');
  }

  const { data, error } = await query.limit(5000);
  if (error) throw error;
  const participants = (data || []) as ParticipantRow[];
  if (identity.kind === 'email') {
    const email = identity.value.trim().toLowerCase();
    return participants.find(participant => String(participant.email || '').trim().toLowerCase() === email) || null;
  }

  const studentNumber = normalizeStudentNumber(identity.value);
  return participants.find(participant => normalizeStudentNumber(participant.metadata?.[identity.metadataField]) === studentNumber) || null;
}

/** Writes a validated check-in to the existing event_checkins table. */
export async function saveEventCheckIn(input: {
  eventId: string;
  sessionId: string;
  identity: ParticipantIdentity;
  answers: Record<string, unknown>;
}) {
  if (!process.env.SUPABASE_URL?.trim() || !process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()) {
    throw Object.assign(new Error('Attendance database is not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.'), { status: 503 });
  }
  const participant = await resolveParticipant(input.eventId, input.identity);
  if (!participant) {
    throw Object.assign(new Error('No registered participant matches the submitted identity for this event.'), { status: 404 });
  }

  const { data: role, error: roleError } = await attendanceSupabase
    .from('event_roles')
    .select('name')
    .eq('id', participant.role_id)
    .maybeSingle();
  if (roleError) throw roleError;
  const isStudentRole = /student/i.test(String(role?.name || ''));
  if (input.identity.kind === 'student_number' && !isStudentRole) {
    throw Object.assign(new Error('Student-number check-in is available only to registered students.'), { status: 400 });
  }
  if (input.identity.kind === 'email' && isStudentRole) {
    throw Object.assign(new Error('Students must check in using their student number.'), { status: 400 });
  }

  const lockKey = `${input.eventId}:${input.sessionId}:${participant.id}`;
  return withCheckInLock(lockKey, async () => {
    const { data: existing, error: lookupError } = await attendanceSupabase
      .from('event_checkins')
      .select('id,checked_in_at')
      .eq('event_id', input.eventId)
      .eq('session_id', input.sessionId)
      .eq('participant_id', participant.id)
      .limit(1)
      .maybeSingle();
    if (lookupError) throw lookupError;
    if (existing) return { id: String(existing.id), checkedInAt: String(existing.checked_in_at), existing: true };

    const row = {
      event_id: input.eventId,
      session_id: input.sessionId,
      participant_id: participant.id,
      checked_in_at: new Date().toISOString(),
      answers: input.answers,
    };
    const { data, error } = await attendanceSupabase
      .from('event_checkins')
      .insert(row)
      .select('id,checked_in_at')
      .single();

    if (error) {
      // A database unique constraint, when configured, also protects concurrent
      // submissions arriving at different backend instances.
      if (error.code === '23505') {
        const { data: raced, error: racedLookupError } = await attendanceSupabase
          .from('event_checkins')
          .select('id,checked_in_at')
          .eq('event_id', input.eventId)
          .eq('session_id', input.sessionId)
          .eq('participant_id', participant.id)
          .limit(1)
          .maybeSingle();
        if (racedLookupError) throw racedLookupError;
        if (raced) return { id: String(raced.id), checkedInAt: String(raced.checked_in_at), existing: true };
      }
      throw error;
    }

    return { id: String(data.id), checkedInAt: String(data.checked_in_at), existing: false };
  });
}
