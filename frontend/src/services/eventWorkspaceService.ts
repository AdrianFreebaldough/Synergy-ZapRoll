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

export const fetchAttendanceForm = async (sessionId: string) => {
  const response = await axios.get<AttendanceFormResponse>(
    `${API_URL}/event-workspace/forms/${encodeURIComponent(sessionId)}`,
    { params: { type: 'attendance' } },
  );
  return response.data;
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

export const requestAttendanceEmailCode = async (eventId: string, sessionId: string, email: string) => {
  const response = await axios.post(
    `${API_URL}/event-workspace/${encodeURIComponent(eventId)}/email-verification/request`,
    { email, attendance_session_id: sessionId },
    { withCredentials: true },
  );
  return response.data;
};

export const verifyAttendanceEmailCode = async (eventId: string, code: string) => {
  const response = await axios.post<{ verified: boolean; email: string }>(
    `${API_URL}/event-workspace/${encodeURIComponent(eventId)}/email-verification/verify`,
    { code },
    { withCredentials: true },
  );
  return response.data;
};

export const submitAttendanceCheckIn = async (eventId: string, payload: AttendanceSubmissionPayload) => {
  const response = await axios.post(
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
  const normalizedPages = pages.map((page: any, pageIndex: number) => ({
    ...page,
    id: page.id ?? page.key,
    title: page.title ?? page.section_title,
    description: page.description ?? page.subtitle,
    questions: (Array.isArray(page.questions) ? page.questions : []).map((question: any, questionIndex: number) => ({
      ...question,
      id: question?.id ?? question?.key ?? question?.name ?? `question_${pageIndex + 1}_${questionIndex + 1}`,
      label: question?.label ?? question?.title ?? question?.header ?? '',
      type: question?.type ?? question?.input_type ?? 'text',
      required: question?.required ?? question?.is_required ?? false,
      options: question?.options ?? question?.choices,
      hasOther: question?.hasOther ?? question?.has_other,
      statements: question?.statements ?? question?.rows,
    })),
  }));
  const role = asRecord(source.role) || asRecord(source.event_role) || {};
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
      requiredFields: source.requiredFields ?? source.required_fields ?? eventData.requiredFields ?? eventData.required_fields ?? role.required_fields ?? template?.requiredFields ?? template?.required_fields ?? [],
    },
  } as EventWorkspaceRoleFormResponse;
};

export const requestRegistrationEmailCode = async (eventId: string, email: string) => {
  const response = await axios.post(
    `${API_URL}/event-workspace/${encodeURIComponent(eventId)}/email-verification/request`,
    { email },
    { withCredentials: true },
  );
  return response.data;
};

export const verifyRegistrationEmailCode = async (eventId: string, code: string) => {
  const response = await axios.post<{ verified: boolean; email: string }>(
    `${API_URL}/event-workspace/${encodeURIComponent(eventId)}/email-verification/verify`,
    { code },
    { withCredentials: true },
  );
  return response.data;
};

export const submitEventPreRegistration = async (eventId: string, payload: PreRegistrationPayload) => {
  const response = await axios.post(
    `${API_URL}/event-workspace/${encodeURIComponent(eventId)}/submissions/pre-registration`,
    payload,
    { withCredentials: true },
  );
  return { status: response.status, body: response.data };
};
