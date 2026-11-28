import { attendanceSupabase } from '../supabase/attendanceClient.js';

type JsonRecord = Record<string, any>;

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

function record(value: unknown): JsonRecord | null {
  const parsed = parseJson(value);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as JsonRecord : null;
}

function requiredIds(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(item => typeof item === 'string'
    ? item
    : String((item as JsonRecord)?.id || (item as JsonRecord)?.field || (item as JsonRecord)?.key || (item as JsonRecord)?.name || '')).filter(Boolean);
  if (value && typeof value === 'object') return Object.entries(value as JsonRecord).filter(([, required]) => Boolean(required)).map(([id]) => id);
  return [];
}

function normalizeTemplate(rawValue: unknown) {
  let raw = parseJson(rawValue);
  for (let depth = 0; depth < 3; depth++) {
    const wrapper = record(raw);
    if (!wrapper) break;
    const nested = wrapper.attendance_template ?? wrapper.attendanceTemplate ?? wrapper.template ?? wrapper.data;
    if (nested === undefined || nested === raw) break;
    raw = parseJson(nested);
  }

  const root = record(raw);
  const pagesSource = Array.isArray(raw)
    ? raw
    : Array.isArray(root?.pages)
      ? root.pages
      : root && Array.isArray(root.questions)
        ? [root]
        : [];
  const requiredFields = requiredIds(root?.requiredFields ?? root?.required_fields);
  const requiredSet = new Set(requiredFields);
  const pages = pagesSource.filter((page: unknown) => record(page) !== null).map((page: unknown, index: number) => {
    const pageRecord = record(page)!;
    const questionsSource = Array.isArray(pageRecord.questions) ? pageRecord.questions : [];
    const questions = questionsSource.filter((question: unknown) => record(question) !== null).map((question: unknown, questionIndex: number) => {
      const item = record(question)!;
      const id = String(item.id ?? item.key ?? item.name ?? `attendance_${index + 1}_question_${questionIndex + 1}`);
      return { ...item, id, required: Boolean(item.required || requiredSet.has(id)) };
    });
    return {
      ...pageRecord,
      id: pageRecord.id ?? `attendance_page_${index + 1}`,
      title: pageRecord.title ?? '',
      description: pageRecord.description ?? '',
      questions,
    };
  });

  // A saved identity-only form may intentionally have sections with no questions.
  if (!pages.length) throw Object.assign(new Error('The attendance template is empty or has an unsupported structure.'), { status: 404 });

  return {
    title: root?.title,
    description: root?.description,
    identity: root?.identity ?? root?.check_in_identity,
    pages,
    requiredFields,
  };
}

/** Resolves the published session shell from ZapRoll and the editable template from its schedule row. */
export async function resolveAttendanceForm(sessionId: string, upstreamBody: unknown) {
  const upstream = record(upstreamBody);
  const upstreamData = record(upstream?.data) || upstream;
  if (!upstreamData?.eventId || String(upstreamData.sessionId || upstreamData.id || '') !== sessionId) {
    throw Object.assign(new Error('The attendance form does not match this session URL.'), { status: 502 });
  }

  const { data: schedule, error } = await attendanceSupabase
    .from('event_schedule')
    .select('*')
    .eq('id', sessionId)
    .maybeSingle();
  if (error) {
    console.error('Attendance schedule lookup failed:', {
      code: error.code,
      message: error.message,
      details: error.details,
      hint: error.hint,
    });
    throw Object.assign(new Error('Unable to load the attendance template from the schedule database.'), { status: 503 });
  }
  if (!schedule) throw Object.assign(new Error('No schedule record was found for this attendance session.'), { status: 404 });

  const scheduleRecord = schedule as JsonRecord;
  if (scheduleRecord.event_id && String(scheduleRecord.event_id) !== String(upstreamData.eventId)) {
    throw Object.assign(new Error('The schedule record does not belong to this event.'), { status: 502 });
  }
  if (scheduleRecord.attendance_template === null || scheduleRecord.attendance_template === undefined || scheduleRecord.attendance_template === '') {
    throw Object.assign(new Error('No attendance template is configured for this session.'), { status: 404 });
  }

  const template = normalizeTemplate(scheduleRecord.attendance_template);
  const sessionTitle = scheduleRecord.title ?? scheduleRecord.session_title ?? upstreamData.sessionTitle;
  return {
    ...(upstream || {}),
    data: {
      ...upstreamData,
      eventId: String(upstreamData.eventId),
      sessionId,
      eventName: upstreamData.eventName ?? upstreamData.event_name,
      sessionTitle: sessionTitle == null ? undefined : String(sessionTitle),
      title: template.title ?? upstreamData.title,
      description: template.description ?? upstreamData.description,
      identity: template.identity,
      pages: template.pages,
      requiredFields: template.requiredFields,
      walkinsOpenAt: scheduleRecord.walkins_open_at ?? upstreamData.walkinsOpenAt ?? null,
    },
  };
}

