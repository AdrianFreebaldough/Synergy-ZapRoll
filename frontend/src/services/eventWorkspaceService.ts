import axios from 'axios';
import {
  EventWorkspaceConfigResponse,
  EventWorkspaceRoleFormResponse,
  AttendanceFormResponse,
  AttendanceSubmissionPayload,
  PreRegistrationPayload,
} from '../types/eventWorkspace';

const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:5002/api';

const parseJsonValue = (value: unknown): any => {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
};

const asRecord = (value: unknown): Record<string, any> | null => {
  const parsed = parseJsonValue(value);
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, any> : null;
};

function normalizeRegistrationPages(pages: any[]): any[] {
  const flatten = (items: any[], pageIndex: number, path: string, inheritedShowIf?: unknown, inheritedRequired = false): any[] => items.flatMap((item, index) => {
    if (!item || typeof item !== 'object') return [];
    const currentPath = `${path}_${index + 1}`;
    const showIf = item.showIf ?? item.show_if ?? inheritedShowIf;
    const required = item.required ?? item.is_required ?? item.isRequired ?? inheritedRequired;
    const children = Array.isArray(item.questions) ? item.questions : Array.isArray(item.sections) ? item.sections : null;
    if (children) {
      const header = item.title || item.description ? [{
        id: String(item.id ?? `registration_group_${currentPath}`), type: 'header', label: item.title ?? '',
        description: item.description ?? item.subtitle, required: false, ...(showIf ? { showIf } : {}),
      }] : [];
      return [...header, ...flatten(children, pageIndex, currentPath, showIf, required)];
    }
    return [{
      ...item,
      id: String(item.id ?? item.key ?? item.name ?? `question_${pageIndex + 1}_${currentPath}`),
      label: item.label ?? item.title ?? item.header ?? item.prompt ?? '',
      type: item.type ?? item.question_type ?? item.questionType ?? item.input_type ?? item.field_type ?? 'text',
      required,
      options: item.options ?? item.choices ?? [],
      hasOther: item.hasOther ?? item.has_other ?? false,
      statements: item.statements ?? item.rows ?? [],
      ...(showIf ? { showIf } : {}),
    }];
  });
  return pages.map((page: any, pageIndex: number) => ({
    ...page,
    id: page.id ?? page.key ?? `registration_page_${pageIndex + 1}`,
    title: page.title ?? page.section_title ?? '',
    description: page.description ?? page.subtitle ?? '',
    questions: flatten(Array.isArray(page.questions) ? page.questions : [], pageIndex, `p${pageIndex + 1}`),
  }));
}

export const checkEventParticipantDuplicate = async (eventId: string, identity: { studentNumber?: string; email?: string }) => {
  const response = await axios.post<{ exists: boolean; matchedBy?: 'student_number' | 'email'; message?: string }>(
    `${API_URL}/event-workspace/${encodeURIComponent(eventId)}/participants/check-duplicate`,
    identity,
  );
  return response.data;
};

export interface AttendanceCheckInResponse {
  data: {
    checkin_id: string;
    checked_in_at: string;
    created: boolean;
    participant?: { id?: string; full_name?: string };
    session?: { id: string; title?: string };
  };
  message?: string;
}

export interface WalkInEventFormResponse {
  data: {
    event: { id: string; name?: string; event_mode?: string; lifecycle?: string; timezone?: string; walkin_open?: boolean };
    walkin_template: unknown;
    roles: Array<{ id: string; name: string; registration_capacity?: number; student_priority?: number }>;
    currentDay: { number: number; date: string; label: string } | null;
    requireSessionSelection: boolean;
    openSessions: Array<{ id: string; title?: string; venue?: string | null; startsAt?: string; endsAt?: string; date?: string; dayNumber?: number | null; dayLabel?: string | null; capacity?: number; checkedIn?: number; remainingSeats?: number; full?: boolean; role_caps?: unknown }>;
  };
}

export const fetchAttendanceForm = async (sessionId: string) => {
  const response = await axios.get<AttendanceFormResponse>(
    `${API_URL}/event-workspace/forms/${encodeURIComponent(sessionId)}`,
    { params: { type: 'attendance' }, headers: { 'Cache-Control': 'no-cache' } },
  );
  return response.data;
};

export const fetchWalkInEventForm = async (eventId: string) => {
  const response = await axios.get<WalkInEventFormResponse>(
    `${API_URL}/event-workspace/forms/${encodeURIComponent(eventId)}`,
    { params: { type: 'walk-in' }, headers: { 'Cache-Control': 'no-cache' } },
  );
  return response.data;
};

export const fetchEvaluationWorkspaceForm = async (sessionId: string) => {
  const response = await axios.get(`${API_URL}/event-workspace/forms/${encodeURIComponent(sessionId)}`, { params: { type: 'evaluation' }, headers: { 'Cache-Control': 'no-cache' } });
  const envelope: any = asRecord(response.data) || {};
  const wrapper = asRecord(envelope.data) || envelope;
  const nested = asRecord(wrapper.data);
  const source = nested ? { ...wrapper, ...nested } : wrapper;
  const template = asRecord(source.template) || asRecord(source.evaluation_template) || source;
  const rootQuestions = Array.isArray(template.questions) ? template.questions : [];
  const hasQuestionGroups = rootQuestions.some((question: any) => question && (Array.isArray(question.questions) || Array.isArray(question.sections)));
  const pagesSource = Array.isArray(source.pages) ? source.pages
    : Array.isArray(template.pages) ? template.pages
      : Array.isArray(template.sections) ? template.sections
        : rootQuestions.length ? hasQuestionGroups ? rootQuestions : [{ ...template, questions: rootQuestions }]
          : null;
  if (!pagesSource || pagesSource.some((page: any) => !page || typeof page !== 'object')) throw new Error('The evaluation form has an unsupported template structure.');
  const flattenQuestions = (items: any[], pageIndex: number, path = 'question', inheritedShowIf?: unknown, inheritedRequired = false): any[] =>
    (items || []).flatMap((item: any, questionIndex: number) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
      const currentPath = `${path}_${questionIndex + 1}`;
      const showIf = item.showIf ?? item.show_if ?? inheritedShowIf;
      const required = item.required ?? item.is_required ?? item.isRequired ?? inheritedRequired;
      const children = Array.isArray(item.questions) ? item.questions : Array.isArray(item.sections) ? item.sections : null;
      if (children) {
        const header = item.title || item.description ? [{ id: item.id ?? `evaluation_group_${pageIndex + 1}_${currentPath}`, type: 'header', label: item.title ?? '', description: item.description ?? item.subtitle, required: false, ...(showIf ? { showIf } : {}) }] : [];
        return [...header, ...flattenQuestions(children, pageIndex, currentPath, showIf, required)];
      }
      return [{
        ...item,
        id: item.id ?? item.key ?? item.name ?? `evaluation_${pageIndex + 1}_${currentPath}`,
        label: item.label ?? item.title ?? item.header ?? item.prompt ?? '',
        type: item.type ?? item.question_type ?? item.questionType ?? item.input_type ?? item.field_type ?? 'text',
        required,
        options: item.options ?? item.choices ?? [],
        statements: item.statements ?? item.rows ?? [],
        hasOther: item.hasOther ?? item.has_other ?? false,
        ...(showIf ? { showIf } : {}),
      }];
    });
  const pages = pagesSource.map((page: any, pageIndex: number) => ({
    ...page,
    id: page.id ?? page.key ?? `evaluation_page_${pageIndex + 1}`,
    title: page.title ?? page.section_title ?? '',
    description: page.description ?? page.subtitle ?? '',
    questions: flattenQuestions(Array.isArray(page.questions) ? page.questions : Array.isArray(page.Questions) ? page.Questions : [], pageIndex),
  }));
  const data = {
    ...source,
    ...template,
    id: String(source.id ?? template.id ?? sessionId),
    type: 'evaluation',
    eventId: String(source.eventId ?? source.event_id ?? template.eventId ?? template.event_id ?? ''),
    sessionId: String(source.sessionId ?? source.session_id ?? template.sessionId ?? template.session_id ?? source.id ?? sessionId),
    title: source.title ?? template.title,
    description: source.description ?? template.description,
    venueName: source.venueName ?? source.venue_name ?? template.venueName ?? template.venue_name,
    pages,
  };
  return { ...envelope, data };
};

export const submitEvaluationFeedback = async (eventId: string, payload: { session_id: string; checkin_id?: string; email?: string; student_number?: string; answers: Record<string, unknown> }) => {
  const response = await axios.post(`${API_URL}/event-workspace/${encodeURIComponent(eventId)}/submissions/feedback`, payload, { withCredentials: true });
  return { status: response.status, body: response.data };
};

export const fetchAttendanceEventConfig = async (eventId: string) => {
  const response = await axios.get<EventWorkspaceConfigResponse>(
    `${API_URL}/event-workspace/${encodeURIComponent(eventId)}/config`,
  );
  const envelope: any = asRecord(response.data) || {};
  const wrapper = asRecord(envelope.data) || envelope;
  const nested = asRecord(wrapper.data);
  const data = nested ? { ...wrapper, ...nested } : wrapper;
  const event = asRecord(data.event) || asRecord(data.data?.event) || null;
  const roles = Array.isArray(data.roles) ? data.roles : Array.isArray(data.data?.roles) ? data.data.roles : [];
  const sessions = Array.isArray(data.sessions) ? data.sessions : Array.isArray(data.data?.sessions) ? data.data.sessions : [];
  return { ...envelope, data: { ...data, ...(event ? { event } : {}), roles, sessions } } as EventWorkspaceConfigResponse;
};

export const submitAttendanceCheckIn = async (eventId: string, payload: AttendanceSubmissionPayload) => {
  const response = await axios.post<AttendanceCheckInResponse>(
    `${API_URL}/event-workspace/${encodeURIComponent(eventId)}/submissions/attendance`,
    payload,
    { withCredentials: true },
  );
  return { status: response.status, body: response.data };
};

export const fetchEventPreRegistrationConfig = async (eventId: string) => {
  const response = await axios.get<EventWorkspaceConfigResponse>(
    `${API_URL}/event-workspace/${encodeURIComponent(eventId)}/config`,
    { params: { form: 'pre-registration' } },
  );
  const envelope = asRecord(response.data) || {};
  const wrapper = asRecord(envelope.data) || envelope;
  const nested = asRecord(wrapper.data);
  const data = nested ? { ...wrapper, ...nested } : wrapper;
  const event = asRecord(data.event) || asRecord(data.data?.event) || null;
  const roles = Array.isArray(data.roles) ? data.roles : Array.isArray(data.data?.roles) ? data.data.roles : [];
  const rawForm = asRecord(data.form);
  if (rawForm) {
    const template = asRecord(rawForm.registration_template) || asRecord(rawForm.template) || rawForm;
    const pagesSource = Array.isArray(rawForm.pages) ? rawForm.pages : Array.isArray(template.pages) ? template.pages
      : Array.isArray(template.questions) ? [{ id: 'registration_page_1', title: template.title, description: template.description, questions: template.questions }] : null;
    if (pagesSource) data.form = {
      ...rawForm,
      eventId: rawForm.eventId ?? rawForm.event_id ?? event?.id,
      roleId: rawForm.roleId ?? rawForm.role_id ?? template.roleId ?? template.role_id,
      title: rawForm.title ?? template.title,
      description: rawForm.description ?? template.description,
      requiredFields: rawForm.requiredFields ?? rawForm.required_fields ?? template.requiredFields ?? template.required_fields ?? [],
      pages: normalizeRegistrationPages(pagesSource),
    };
  }
  return { ...envelope, data: { ...data, ...(event ? { event } : {}), roles } } as EventWorkspaceConfigResponse;
};

export const fetchRolePreRegistrationForm = async (roleId: string) => {
  const response = await axios.get<EventWorkspaceRoleFormResponse>(
    `${API_URL}/event-workspace/forms/${encodeURIComponent(roleId)}`,
    { params: { type: 'pre-registration' } },
  );
  const envelope: any = asRecord(response.data) || {};
  const wrapper = asRecord(envelope.data) || envelope;
  const nested = asRecord(wrapper.data);
  const source = nested ? { ...wrapper, ...nested } : wrapper;
  const template = asRecord(source.registration_template)
    || asRecord(source.registrationTemplate)
    || asRecord(source.template)
    || source;
  const pages = Array.isArray(source?.pages)
    ? source.pages
    : Array.isArray(template?.pages)
      ? template.pages
      : Array.isArray(parseJsonValue(source?.registration_template)) || Array.isArray(parseJsonValue(source?.template))
        ? parseJsonValue(source.registration_template) || parseJsonValue(source.template)
        : Array.isArray(template?.questions)
          ? [template]
          : null;
  if (!pages || pages.some((page: any) => !page || typeof page !== 'object')) {
    throw new Error('The registration template has an unsupported structure.');
  }
  const normalizedPages = normalizeRegistrationPages(pages);
  const eventData = asRecord(source.data) || {};
  return {
    ...envelope,
    data: {
      ...source,
      eventId: source.eventId ?? source.event_id ?? eventData.eventId ?? eventData.event_id ?? template?.eventId ?? template?.event_id,
      roleId: source.roleId ?? source.role_id ?? eventData.roleId ?? eventData.role_id ?? template?.roleId ?? template?.role_id ?? roleId,
      title: source?.title ?? template?.title,
      description: source?.description ?? template?.description,
      pages: normalizedPages,
      requiredFields: source.requiredFields ?? source.required_fields ?? eventData.requiredFields ?? eventData.required_fields ?? template?.requiredFields ?? template?.required_fields ?? [],
    },
  } as EventWorkspaceRoleFormResponse;
};

export const submitEventPreRegistration = async (eventId: string, payload: PreRegistrationPayload) => {
  const response = await axios.post(
    `${API_URL}/event-workspace/${encodeURIComponent(eventId)}/submissions/pre-registration`,
    payload,
    { withCredentials: true },
  );
  return { status: response.status, body: response.data };
};
