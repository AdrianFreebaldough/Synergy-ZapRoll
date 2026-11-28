/** Shared mobile-to-web registration contract. Storage names are deliberately unmapped. */
export type RegistrationFieldType = 'text' | 'email' | 'tel' | 'number' | 'textarea' | 'select' | 'radio' | 'checkbox' | 'date';

export interface RegistrationField {
  id: string;
  label: string;
  type: RegistrationFieldType;
  required?: boolean;
  options?: Array<string | { value: string; label: string }>;
  placeholder?: string;
  helpText?: string;
  validation?: { minLength?: number; maxLength?: number; min?: number; max?: number; pattern?: string; message?: string };
  /** Optional stable key understood by existing registration compatibility logic (name, email, studentId, etc.). */
  mapsTo?: string;
  visibility?: { fieldId: string; operator: 'equals' | 'notEquals' | 'contains'; value: string }[];
}

export interface RegistrationConfig {
  schemaVersion: 1;
  id: string;
  title: string;
  status: 'draft' | 'active' | 'closed';
  context: { eventRef?: string; category?: string; tokenRef?: string; quotaOrSessionRef?: string; sessionRef?: string };
  modes: Array<'pre-registration' | 'walk-in'>;
  availability?: { opensAt?: string; closesAt?: string; timezone?: string };
  capacity?: { limit?: number; countsTowardQuota?: boolean; quotaOrSessionRef?: string };
  behavior?: { walkInCheckIn?: boolean; roleMerging?: boolean };
  fields: RegistrationField[];
  confirmation?: { title?: string; message?: string };
}
