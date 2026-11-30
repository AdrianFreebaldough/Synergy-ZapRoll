export const normalizeParticipantName = (value: unknown) => String(value ?? '').trim().replace(/\s+/g, ' ').toUpperCase();

export const isParticipantNameField = (field: unknown) => {
  const normalized = String(field ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const compact = normalized.replace(/_/g, '');
  return /^(?:(?:full|first|middle|last|given|family|participant|student)?name)$/.test(compact)
    || /(?:^|_)(?:name|surname|suffix)(?:_|$)/.test(normalized);
};

export const isParticipantNameQuestion = (question: any) => isParticipantNameField([
  question?.id, question?.field, question?.name, question?.label,
].filter(Boolean).join(' '));

export function normalizeParticipantNameAnswers(answers: Record<string, unknown>, questions: any[] = []) {
  const normalized = { ...answers };
  for (const [key, value] of Object.entries(normalized)) {
    if (isParticipantNameField(key) && typeof value === 'string') normalized[key] = normalizeParticipantName(value);
  }
  for (const question of questions) {
    const id = String(question?.id ?? question?.field ?? question?.name ?? '');
    if (id && isParticipantNameQuestion(question) && typeof normalized[id] === 'string') {
      normalized[id] = normalizeParticipantName(normalized[id]);
    }
  }
  return normalized;
}
