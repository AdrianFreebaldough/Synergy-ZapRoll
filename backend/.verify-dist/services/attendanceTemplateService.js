import { attendanceSupabase } from '../supabase/attendanceClient.js';
function parseJson(value) {
    if (typeof value !== 'string')
        return value;
    try {
        return JSON.parse(value);
    }
    catch {
        return value;
    }
}
function record(value) {
    const parsed = parseJson(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
}
function requiredIds(value) {
    if (Array.isArray(value))
        return value.map(item => typeof item === 'string'
            ? item
            : String(item?.id || item?.field || item?.key || item?.name || '')).filter(Boolean);
    if (value && typeof value === 'object')
        return Object.entries(value).filter(([, required]) => Boolean(required)).map(([id]) => id);
    return [];
}
function normalizeQuestionType(value) {
    const raw = String(value ?? '').trim().toLowerCase();
    const aliases = {
        short_answer: 'short_text',
        textarea: 'paragraph',
        long_answer: 'paragraph',
        long_text: 'paragraph',
        single_choice: 'choice',
        select_one: 'choice',
        multiple_choice: 'choice',
        select: 'dropdown',
        multi_select: 'checkbox',
        select_multiple: 'checkbox',
        likert_scale: 'likert',
        rating_scale: 'rating',
        section_header: 'header',
        privacy_notice: 'display',
    };
    return aliases[raw] || raw || 'unsupported';
}
function normalizeTemplate(rawValue) {
    let raw = parseJson(rawValue);
    for (let depth = 0; depth < 3; depth++) {
        const wrapper = record(raw);
        if (!wrapper)
            break;
        const nested = wrapper.attendance_template ?? wrapper.attendanceTemplate ?? wrapper.template ?? wrapper.data;
        if (nested === undefined || nested === raw)
            break;
        raw = parseJson(nested);
    }
    const root = record(raw);
    const rootQuestions = Array.isArray(root?.questions) ? root.questions : [];
    const questionGroups = (items) => items.length > 0 && items.every(item => {
        const candidate = record(item);
        return Boolean(candidate && (Array.isArray(candidate.questions) || Array.isArray(candidate.sections))
            && !candidate.type && !candidate.question_type && !candidate.questionType && !candidate.inputType && !candidate.input_type);
    });
    const pagesSource = Array.isArray(raw)
        ? raw
        : Array.isArray(root?.pages)
            ? root.pages
            : Array.isArray(root?.sections)
                ? root.sections
                : root && rootQuestions.length
                    ? questionGroups(rootQuestions) ? rootQuestions : [root]
                    : [];
    const requiredFields = requiredIds(root?.requiredFields ?? root?.required_fields);
    const requiredSet = new Set(requiredFields);
    const pageEntries = pagesSource.flatMap((page) => {
        const pageRecord = record(page);
        if (!pageRecord || !Array.isArray(pageRecord.sections))
            return [page];
        return pageRecord.sections.map((section) => {
            const sectionRecord = record(section) || {};
            return { ...sectionRecord, title: sectionRecord.title ?? pageRecord.title, description: sectionRecord.description ?? pageRecord.description };
        });
    });
    const pages = pageEntries.filter((page) => record(page) !== null).map((page, index) => {
        const pageRecord = record(page);
        const questionsSource = Array.isArray(pageRecord.questions) ? pageRecord.questions : [];
        const questions = questionsSource.filter((question) => record(question) !== null).map((question, questionIndex) => {
            const item = record(question);
            const id = String(item.id ?? item.key ?? item.name ?? `attendance_${index + 1}_question_${questionIndex + 1}`);
            const type = normalizeQuestionType(item.type ?? item.question_type ?? item.questionType ?? item.inputType ?? item.input_type ?? item.field_type);
            return {
                ...item,
                id,
                type,
                label: item.label ?? item.title ?? item.prompt ?? item.text ?? '',
                required: Boolean(item.required ?? item.is_required ?? item.isRequired ?? requiredSet.has(id)),
                options: item.options ?? item.choices ?? [],
                statements: item.statements ?? item.rows ?? [],
                hasOther: item.hasOther ?? item.has_other ?? false,
                showIf: item.showIf ?? item.show_if,
            };
        });
        return {
            ...pageRecord,
            id: pageRecord.id ?? `attendance_page_${index + 1}`,
            title: pageRecord.title ?? pageRecord.section_title ?? pageRecord.label ?? '',
            description: pageRecord.description ?? pageRecord.subtitle ?? '',
            questions,
        };
    });
    // A saved identity-only form may intentionally have sections with no questions.
    if (!pages.length)
        throw Object.assign(new Error('The attendance template is empty or has an unsupported structure.'), { status: 404 });
    return {
        title: root?.title,
        description: root?.description,
        identity: root?.identity ?? root?.check_in_identity,
        registrationRequired: root?.registrationRequired ?? root?.registration_required,
        pages,
        requiredFields,
    };
}
function attendanceUrlReferencesSession(value, sessionId) {
    if (typeof value !== 'string' || !value.trim())
        return false;
    try {
        const url = new URL(value, 'https://attendance.invalid');
        const segments = url.pathname.split('/').filter(Boolean).map(segment => decodeURIComponent(segment));
        const referencesSession = segments.includes(sessionId) || url.searchParams.get('sessionId') === sessionId;
        const formType = url.searchParams.get('type');
        return referencesSession && (!formType || formType === 'attendance');
    }
    catch {
        return false;
    }
}
/** Resolve attendance only from an event_schedule row with a matching saved attendance_url. */
export async function resolveAttendanceForm(sessionId, expectedEventId) {
    const { data: schedule, error: scheduleError } = await attendanceSupabase
        .from('event_schedule')
        .select('*')
        .eq('id', sessionId)
        .maybeSingle();
    if (scheduleError) {
        console.error('Attendance schedule lookup failed.', { code: String(scheduleError.code || 'DB_ERROR') });
        throw Object.assign(new Error('Unable to load this session from the schedule database.'), { status: 503 });
    }
    if (!schedule || String(schedule.id) !== sessionId || !attendanceUrlReferencesSession(schedule.attendance_url, sessionId)) {
        throw Object.assign(new Error('This attendance link is invalid or the session has no saved attendance URL.'), { status: 404 });
    }
    const eventId = String(schedule.event_id || '');
    if (!eventId || (expectedEventId && eventId !== expectedEventId)) {
        throw Object.assign(new Error('This session does not belong to the event in this link.'), { status: 404 });
    }
    const { data: currentEvent, error: currentEventError } = await attendanceSupabase.from('events').select('*').eq('id', eventId).maybeSingle();
    if (currentEventError)
        throw Object.assign(new Error('Unable to load this event from the schedule database.'), { status: 503 });
    if (!currentEvent || currentEvent.event_mode !== 'scheduled' || currentEvent.lifecycle === 'draft') {
        throw Object.assign(new Error('This attendance form is unavailable.'), { status: 404 });
    }
    if (currentEvent.lifecycle === 'archived')
        throw Object.assign(new Error('This event is closed.'), { status: 410 });
    if (schedule.attendance_template === null || schedule.attendance_template === undefined || schedule.attendance_template === ''
        || !attendanceUrlReferencesSession(schedule.attendance_url, sessionId)) {
        throw Object.assign(new Error('This attendance form is unavailable.'), { status: 404 });
    }
    if (schedule.attendance_open_override === false) {
        throw Object.assign(new Error('Check-in is closed for this session.'), { status: 410 });
    }
    if (schedule.attendance_open_override !== true) {
        const opensAt = Date.parse(String(schedule.checkin_opens_at || ''));
        const endsAt = Date.parse(String(schedule.ends_at || ''));
        const now = Date.now();
        if (!Number.isFinite(opensAt) || !Number.isFinite(endsAt) || now < opensAt || now >= endsAt) {
            throw Object.assign(new Error('Check-in is closed for this session.'), { status: 410 });
        }
    }
    if (schedule.attendance_template === null || schedule.attendance_template === undefined || schedule.attendance_template === '') {
        throw Object.assign(new Error('No attendance template is saved for this session.'), { status: 404 });
    }
    const template = normalizeTemplate(schedule.attendance_template);
    const [{ data: event, error: eventError }, { data: venue, error: venueError }] = await Promise.all([
        attendanceSupabase.from('events').select('*').eq('id', eventId).maybeSingle(),
        schedule.venue_id
            ? attendanceSupabase.from('event_venues').select('*').eq('id', schedule.venue_id).maybeSingle()
            : Promise.resolve({ data: null, error: null }),
    ]);
    if (eventError)
        console.warn('Attendance event details lookup failed.', { code: String(eventError.code || 'DB_ERROR') });
    if (venueError)
        console.warn('Attendance venue lookup failed.', { code: String(venueError.code || 'DB_ERROR') });
    return {
        data: {
            id: sessionId,
            type: 'attendance',
            eventId,
            sessionId,
            eventName: event?.name,
            eventTimezone: event?.timezone,
            sessionTitle: String(schedule.title ?? schedule.session_title ?? ''),
            title: template.title,
            description: template.description,
            attendance_template: schedule.attendance_template,
            startsAt: schedule.starts_at ?? null,
            endsAt: schedule.ends_at ?? null,
            venueName: venue?.name,
            identity: template.identity,
            pages: template.pages,
            requiredFields: template.requiredFields,
            walkinsOpenAt: schedule.walkins_open_at ?? null,
            registrationRequired: template.registrationRequired ?? schedule.registration_required ?? false,
        },
    };
}
