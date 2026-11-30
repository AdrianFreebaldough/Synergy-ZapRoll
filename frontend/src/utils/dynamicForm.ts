export const isEmptyFormAnswer = (value: unknown) => value === undefined || value === null
  || (typeof value === 'string' && value.trim() === '')
  || (Array.isArray(value) && value.length === 0);

export const isNotAttendingOption = (value: unknown) => {
  const label = String(value ?? '').normalize('NFKC').trim().toLowerCase().replace(/[\u2010-\u2015\u2212]/g, '-').replace(/\s+/g, ' ');
  return /^(?:none|not attending(?: day [1-3])?|no session|not participating|opt[ -]?out)$/.test(label);
};
