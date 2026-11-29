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
  // Treat presentation punctuation consistently, but keep leading zeroes intact.
  return String(value ?? '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** Finds an existing session check-in by the participant's stored student number. */
export async function findExistingStudentCheckIn(input: { eventId: string; sessionId: string; studentNumber: string }) {
  const target = normalizeStudentNumber(input.studentNumber);
  if (!target) return null;

  const checkins: Array<{ id: string; participant_id: string; checked_in_at: string }> = [];
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await attendanceSupabase.from('event_checkins')
      .select('id,participant_id,checked_in_at')
      .eq('event_id', input.eventId)
      .eq('session_id', input.sessionId)
      .order('checked_in_at', { ascending: true })
      .range(offset, offset + 499);
    if (error) throw error;
    checkins.push(...(data || []) as typeof checkins);
    if ((data || []).length < 500) break;
  }
  const participantIds = [...new Set(checkins.map(row => String(row.participant_id || '')).filter(Boolean))];
  if (!participantIds.length) return null;

  const participants: Array<{ id: string; full_name: string; metadata: Record<string, unknown> | null }> = [];
  for (let offset = 0; offset < participantIds.length; offset += 500) {
    const { data, error } = await attendanceSupabase.from('event_participants')
      .select('id,full_name,metadata')
      .eq('event_id', input.eventId)
      .in('id', participantIds.slice(offset, offset + 500));
    if (error) throw error;
    participants.push(...(data || []) as typeof participants);
  }
  const matchingParticipant = participants.find(participant => {
    const metadata = participant.metadata && typeof participant.metadata === 'object' && !Array.isArray(participant.metadata)
      ? participant.metadata as Record<string, unknown> : {};
    const storedNumber = metadata.student_number ?? metadata.studentNumber ?? metadata.Student_Number;
    return normalizeStudentNumber(storedNumber) === target;
  });
  if (!matchingParticipant) return null;

  const checkin = checkins.find(row => String(row.participant_id) === String(matchingParticipant.id));
  return checkin ? {
    id: String(checkin.id),
    checkedInAt: String(checkin.checked_in_at),
    participant: { id: String(matchingParticipant.id), full_name: String(matchingParticipant.full_name || '') },
  } : null;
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
    if (existing) return {
      id: String(existing.id),
      checkedInAt: String(existing.checked_in_at),
      created: false,
      participant: { id: participant.id, full_name: participant.full_name },
      sessionId: input.sessionId,
    };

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

    if (error?.code === '23505') {
      const { data: raced, error: racedLookupError } = await attendanceSupabase.from('event_checkins')
        .select('id,checked_in_at').eq('event_id', input.eventId).eq('session_id', input.sessionId)
        .eq('participant_id', participant.id).limit(1).maybeSingle();
      if (racedLookupError) throw racedLookupError;
      if (raced) return {
        id: String(raced.id),
        checkedInAt: String(raced.checked_in_at),
        created: false,
        participant: { id: participant.id, full_name: participant.full_name },
        sessionId: input.sessionId,
      };
    }
    if (error) {
      throw error;
    }

    return {
      id: String(data.id),
      checkedInAt: String(data.checked_in_at),
      created: true,
      participant: { id: participant.id, full_name: participant.full_name },
      sessionId: input.sessionId,
    };
  });
}
