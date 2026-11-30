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
    const nested = wrapper.template ?? wrapper.feedback_template ?? wrapper.evaluation_template ?? wrapper.data;
    if (nested === undefined || nested === source) break;
    source = parse(nested);
  }
  const root = asRecord(source) || row;
  const candidates = Array.isArray(source)
    ? source
    : Array.isArray(root.pages)
      ? root.pages
      : Array.isArray(root.sections)
        ? root.sections
        : Array.isArray(root.questions) && root.questions.some((item: unknown) => {
            const candidate = asRecord(item);
            return Array.isArray(candidate?.questions) || Array.isArray(candidate?.Questions) || Array.isArray(candidate?.sections);
          })
          ? root.questions
          : Array.isArray(root.questions)
            ? [{ ...root, questions: root.questions }]
            : [];

  const flattenQuestions = (items: unknown[], pageIndex: number, path = 'question', inheritedShowIf?: unknown, inheritedRequired = false): any[] =>
    (items || []).flatMap((value, questionIndex) => {
      const question = asRecord(value);
      if (!question) return [];
      const currentPath = `${path}_${questionIndex + 1}`;
      const showIf = question.showIf ?? question.show_if ?? inheritedShowIf;
      const required = question.required ?? question.is_required ?? question.isRequired ?? inheritedRequired;
      const children = Array.isArray(question.questions) ? question.questions
        : Array.isArray(question.Questions) ? question.Questions
          : Array.isArray(question.sections) ? question.sections : null;
      if (children) {
        const header = question.title || question.description ? [{
          id: String(question.id ?? `evaluation_group_${pageIndex + 1}_${currentPath}`),
          type: 'header', label: question.title ?? '', description: question.description ?? question.subtitle,
          required: false, ...(showIf ? { showIf } : {}),
        }] : [];
        return [...header, ...flattenQuestions(children, pageIndex, currentPath, showIf, required)];
      }
      return [{
        ...question,
        id: String(question.id ?? question.key ?? question.name ?? `evaluation_${pageIndex + 1}_${currentPath}`),
        label: String(question.label ?? question.title ?? question.header ?? question.prompt ?? ''),
        type: String(question.type ?? question.question_type ?? question.questionType ?? question.input_type ?? question.field_type ?? 'text').toLowerCase(),
        required: Boolean(required),
        options: question.options ?? question.choices ?? [],
        statements: question.statements ?? question.rows ?? [],
        hasOther: Boolean(question.hasOther ?? question.has_other),
        ...(showIf ? { showIf } : {}),
      }];
    });

  const pages = candidates.filter((item: unknown) => asRecord(item)).map((item: unknown, pageIndex: number) => {
    const page = asRecord(item)!;
    const questions = Array.isArray(page.questions) ? page.questions
      : Array.isArray(page.Questions) ? page.Questions : [];
    return {
      ...page,
      id: String(page.id ?? page.key ?? `evaluation_page_${pageIndex + 1}`),
      title: String(page.title ?? page.section_title ?? ''),
      description: page.description == null ? undefined : String(page.description),
      questions: flattenQuestions(questions, pageIndex),
    };
  });
  return { root, pages };
}

function feedbackUrlPathId(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const url = new URL(value, 'https://feedback.invalid');
    return decodeURIComponent(url.pathname.split('/').filter(Boolean).at(-1) || '');
  } catch {
    return '';
  }
}

function evaluationAvailability(session: JsonRecord, template: JsonRecord, now = Date.now()) {
  const sources = [session, template, asRecord(template.availability), asRecord(template.config)].filter(Boolean) as JsonRecord[];
  const first = (keys: string[]) => {
    for (const source of sources) for (const key of keys) if (source[key] !== undefined && source[key] !== null && source[key] !== '') return source[key];
    return undefined;
  };
  const enabled = first(['evaluation_enabled', 'feedback_enabled', 'evaluationEnabled', 'feedbackEnabled']);
  const openFlag = first(['evaluation_open', 'feedback_open', 'evaluationOpen', 'feedbackOpen', 'evaluation_open_override', 'feedback_open_override']);
  const status = String(first(['evaluation_status', 'feedback_status', 'evaluationStatus', 'feedbackStatus']) ?? '').trim().toLowerCase().replace(/[ -]/g, '_');
  const opensAt = first(['evaluation_opens_at', 'feedback_opens_at', 'evaluation_starts_at', 'feedback_starts_at', 'evaluationOpensAt', 'feedbackOpensAt']);
  const closesAt = first(['evaluation_closes_at', 'feedback_closes_at', 'evaluation_ends_at', 'feedback_ends_at', 'evaluationClosesAt', 'feedbackClosesAt']);
  if (enabled === false || enabled === 'false' || openFlag === false || openFlag === 'false' || ['closed', 'disabled', 'archived'].includes(status)) return { state: 'closed' as const, opensAt: opensAt ?? null, closesAt: closesAt ?? null };
  if (['not_yet_open', 'scheduled', 'upcoming'].includes(status)) return { state: 'not_yet_open' as const, opensAt: opensAt ?? null, closesAt: closesAt ?? null };
  const start = opensAt == null ? NaN : Date.parse(String(opensAt));
  const end = closesAt == null ? NaN : Date.parse(String(closesAt));
  if (Number.isFinite(start) && now < start) return { state: 'not_yet_open' as const, opensAt, closesAt: closesAt ?? null };
  if (Number.isFinite(end) && now >= end) return { state: 'closed' as const, opensAt: opensAt ?? null, closesAt };
  return { state: 'open' as const, opensAt: opensAt ?? null, closesAt: closesAt ?? null };
}

export async function resolveEvaluationTemplate(eventId: string, options: { sessionId?: string; legacySession?: string } = {}): Promise<JsonRecord> {
  if (options.sessionId) {
    const select = '*,venue:event_venues(id,name),event:events(id,name,event_mode,lifecycle)';
    const identifier = options.sessionId.trim();
    const looksLikeUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(identifier);
    let session: any = null;
    if (looksLikeUuid) {
      const result = await attendanceSupabase.from('event_schedule').select(select).eq('id', identifier).maybeSingle();
      if (result.error) throw Object.assign(new Error('Evaluation session could not be loaded.'), { status: 503 });
      session = result.data;
    }
    if (!session) {
      const exact = await attendanceSupabase.from('event_schedule').select(select).eq('feedback_url', identifier).maybeSingle();
      if (exact.error) throw Object.assign(new Error('Evaluation session could not be loaded.'), { status: 503 });
      session = exact.data;
    }
    if (!session && !looksLikeUuid) {
      const linked = await attendanceSupabase.from('event_schedule').select(select).not('feedback_url', 'is', 'null').limit(1000);
      if (linked.error) throw Object.assign(new Error('Evaluation session could not be loaded.'), { status: 503 });
      session = (linked.data || []).find((row: any) => feedbackUrlPathId(row.feedback_url) === identifier) || null;
    }
    const event = asRecord(session?.event);
    if (!session || !event || (eventId && String(session.event_id) !== eventId)) {
      throw Object.assign(new Error('Evaluation session was not found.'), { status: 404 });
    }
    if (event.lifecycle === 'archived') throw Object.assign(new Error('Evaluation is closed for this session.'), { status: 410 });
    if (event.event_mode !== 'scheduled' || event.lifecycle === 'draft') throw Object.assign(new Error('Evaluation session was not found.'), { status: 404 });
    if (session.feedback_template == null || session.feedback_template === '') throw Object.assign(new Error('No evaluation template was found for this session.'), { status: 404 });
    const row: JsonRecord = { ...asRecord(session.feedback_template), id: session.id, session_id: session.id };
    const { root, pages } = normalizePages(session.feedback_template, row);
    if (!pages.length) throw Object.assign(new Error('The evaluation template has no supported pages.'), { status: 404 });
    const availability = evaluationAvailability(session, root);
    if (availability.state === 'not_yet_open') throw Object.assign(new Error('Evaluation has not opened for this session yet.'), { status: 425, availability });
    if (availability.state === 'closed') throw Object.assign(new Error('Evaluation is closed for this session.'), { status: 410, availability });
    const venue = asRecord(session.venue);
    return {
      ...root,
      id: String(session.id), eventId: String(session.event_id), event_id: String(session.event_id),
      eventName: event.name == null ? undefined : String(event.name), eventMode: event.event_mode == null ? undefined : String(event.event_mode), lifecycle: event.lifecycle == null ? undefined : String(event.lifecycle),
      sessionId: String(session.id), sessionTitle: session.title == null ? undefined : String(session.title),
      feedback_url: session.feedback_url, venueName: venue?.name == null ? undefined : String(venue.name),
      availability,
      title: root.title == null ? undefined : String(root.title),
      description: root.description, pages,
    };
  }

  throw Object.assign(new Error('An evaluation session ID or feedback URL is required.'), { status: 404 });
}

