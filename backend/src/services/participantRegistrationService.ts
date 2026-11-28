import { attendanceSupabase } from '../supabase/attendanceClient.js';

export interface ParticipantRegistrationInput {
  eventId: string;
  roleId: string;
  email: string;
  fullName: string;
  metadata: Record<string, unknown>;
  source: string;
  capacity?: number | null;
}

/** Persists a public pre-registration in the ZapRoll event_participants table. */
export async function saveEventParticipant(input: ParticipantRegistrationInput) {
  if (!String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim()) {
    throw Object.assign(new Error('Registration database is not configured. Set SUPABASE_SERVICE_ROLE_KEY.'), { status: 503 });
  }

  const { data: existing, error: lookupError } = await attendanceSupabase
    .from('event_participants')
    .select('id, metadata')
    .eq('event_id', input.eventId)
    .eq('role_id', input.roleId)
    .eq('email', input.email)
    .limit(1)
    .maybeSingle();

  if (lookupError) throw lookupError;

  const priorMetadata = existing?.metadata && typeof existing.metadata === 'object' && !Array.isArray(existing.metadata)
    ? existing.metadata as Record<string, unknown>
    : {};
  const row = {
    event_id: input.eventId,
    role_id: input.roleId,
    email: input.email || null,
    full_name: input.fullName || null,
    source: input.source,
    metadata: { ...priorMetadata, ...input.metadata },
  };

  if (existing?.id) {
    const { data, error } = await attendanceSupabase
      .from('event_participants')
      .update(row)
      .eq('id', existing.id)
      .select('id')
      .single();
    if (error) throw error;
    return { id: String(data.id), created: false };
  }

  if (typeof input.capacity === 'number' && Number.isFinite(input.capacity) && input.capacity > 0) {
    const { count, error } = await attendanceSupabase
      .from('event_participants')
      .select('id', { count: 'exact', head: true })
      .eq('event_id', input.eventId)
      .eq('role_id', input.roleId);
    if (error) throw error;
    if ((count || 0) >= input.capacity) {
      throw Object.assign(new Error('This participant category is full.'), { status: 409 });
    }
  }

  const { data, error } = await attendanceSupabase
    .from('event_participants')
    .insert(row)
    .select('id')
    .single();
  if (error) throw error;
  return { id: String(data.id), created: true };
}
