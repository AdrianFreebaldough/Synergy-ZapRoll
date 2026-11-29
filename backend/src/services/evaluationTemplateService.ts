import { supabase } from '../supabase/client.js';
import { attendanceSupabase } from '../supabase/attendanceClient.js';

type JsonRecord = Record<string, any>;

const parse = (value: unknown): unknown => {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
};

const asRecord = (value: unknown): JsonRecord | null => {
  const parsed = parse(value);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as JsonRecord : null;
};

function normalizePages(value: unknown, row: JsonRecord) {
  let source: unknown = parse(value);
  for (let depth = 0; depth < 3; depth++) {
    const wrapper = asRecord(source);
    if (!wrapper) break;
    const nested = wrapper.template ?? wrapper.evaluation_template ?? wrapper.data;
    if (nested === undefined || nested === source) break;
    source = parse(nested);
  }
  const root = asRecord(source) || row;
  const candidates = Array.isArray(source)
    ? source
    : Array.isArray(root.pages)
      ? root.pages
      : Array.isArray(root.questions) && root.questions.some((item: unknown) => {
          const candidate = asRecord(item);
          return Array.isArray(candidate?.questions) || Array.isArray(candidate?.Questions);
        })
        ? root.questions
        : Array.isArray(root.questions)
          ? [{ id: 'evaluation_page_1', title: root.title, description: root.description, questions: root.questions }]
          : [];

  const pages = candidates.filter((item: unknown) => asRecord(item)).map((item: unknown, pageIndex: number) => {
    const page = asRecord(item)!;
    const questions = Array.isArray(page.questions) ? page.questions : Array.isArray(page.Questions) ? page.Questions : [];
    return {
      ...page,
      id: String(page.id ?? page.key ?? `evaluation_page_${pageIndex + 1}`),
      title: String(page.title ?? page.section_title ?? ''),
      description: page.description == null ? undefined : String(page.description),
      questions: questions.filter((q: unknown) => asRecord(q)).map((q: unknown, questionIndex: number) => {
        const question = asRecord(q)!;
        return {
          ...question,
          id: String(question.id ?? question.key ?? question.name ?? `evaluation_${pageIndex + 1}_question_${questionIndex + 1}`),
          label: String(question.label ?? question.title ?? question.header ?? ''),
          type: String(question.type ?? question.input_type ?? 'text').toLowerCase(),
          required: Boolean(question.required ?? question.is_required),
          options: question.options ?? question.choices ?? [],
          statements: question.statements ?? question.rows ?? [],
          hasOther: Boolean(question.hasOther ?? question.has_other),
        };
      }),
    };
  });
  return { root, pages };
}

function sessionKey(row: JsonRecord): string {
  const { root } = normalizePages(row.questions, row);
  return String(row.session_id ?? row.sessionId ?? root.session_id ?? root.sessionId ?? '');
}

export async function resolveEvaluationTemplate(eventId: string, options: { sessionId?: string; legacySession?: string } = {}) {
  if (options.sessionId) {
    const { data: session, error } = await attendanceSupabase.from('event_schedule')
      .select('id,event_id,title,feedback_url,feedback_template,event:events(id,name,event_mode,lifecycle)')
      .eq('id', options.sessionId).eq('event_id', eventId).maybeSingle();
    if (error) throw Object.assign(new Error('Evaluation session could not be loaded.'), { status: 503 });
    const event = asRecord(session?.event);
    if (!session || !event) {
      throw Object.assign(new Error('Evaluation session was not found.'), { status: 404 });
    }
    if (event.lifecycle === 'archived') throw Object.assign(new Error('Evaluation is closed for this session.'), { status: 410 });
    if (event.event_mode !== 'scheduled' || event.lifecycle === 'draft') throw Object.assign(new Error('Evaluation session was not found.'), { status: 404 });
    if (session.feedback_template == null) throw Object.assign(new Error('No evaluation template was found for this session.'), { status: 404 });
    const row: JsonRecord = { ...asRecord(session.feedback_template), id: session.id, session_id: session.id };
    const { root, pages } = normalizePages(session.feedback_template, row);
    if (!pages.length) throw Object.assign(new Error('The evaluation template has no supported pages.'), { status: 404 });
    return {
      ...root,
      id: String(session.id), eventId: String(session.event_id), event_id: String(session.event_id),
      eventName: String(event.name || ''), eventMode: String(event.event_mode || ''), lifecycle: String(event.lifecycle || ''),
      sessionId: String(session.id), sessionTitle: String(session.title || ''),
      feedback_url: session.feedback_url, title: String(root.title ?? 'Session feedback'),
      description: root.description, pages, open: true, is_active: true,
    };
  }

  const { data: rows, error } = await supabase
    .from('evaluation_templates')
    .select('*')
    .eq('event_id', eventId)
    .order('created_at', { ascending: false });

  if (error) {
    console.error('Evaluation template lookup failed:', { code: error.code, message: error.message });
    throw Object.assign(new Error('Evaluation templates could not be loaded.'), { status: 503 });
  }
  if (!rows?.length) throw Object.assign(new Error('No evaluation template was found for this event.'), { status: 404 });

  let candidates = rows as JsonRecord[];
  if (options.sessionId) candidates = candidates.filter(row => sessionKey(row) === options.sessionId);
  else if (options.legacySession === 'am' || options.legacySession === 'pm') {
    const expectedType = `${options.legacySession}-eval`;
    candidates = candidates.filter(row => String(row.session_type || '').toLowerCase() === expectedType);
  }
  if (!candidates.length) throw Object.assign(new Error('No evaluation template matches this event and session.'), { status: 404 });

  const active = candidates.find(row => row.is_active === true);
  if (!active) throw Object.assign(new Error('Evaluation is closed for this event or session.'), { status: 410 });

  const { root, pages } = normalizePages(active.questions ?? active.pages ?? active.template, active);
  if (!pages.length) throw Object.assign(new Error('The active evaluation template has no supported pages.'), { status: 404 });
  const resolvedSessionId = options.sessionId || sessionKey(active) || undefined;
  return {
    id: String(active.id),
    eventId,
    event_id: eventId,
    eventName: String(active.event_name ?? active.eventName ?? root.event_name ?? root.eventName ?? ''),
    sessionId: resolvedSessionId,
    sessionTitle: String(active.session_title ?? active.sessionTitle ?? root.session_title ?? root.sessionTitle ?? active.session_type ?? ''),
    title: String(active.title ?? root.title ?? 'Event evaluation'),
    description: active.description ?? root.description,
    pages,
    // Keep the legacy column for the isolated AM/PM persistence adapter.
    session_type: active.session_type,
    is_active: true,
    open: true,
    created_at: active.created_at,
    respondentRoles: active.respondent_roles ?? root.respondent_roles,
  };
}

