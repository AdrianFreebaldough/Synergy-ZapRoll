import React from 'react';
import RegistrationEntryPage from '../../pages/RegistrationEntryPage';

interface RegistrationFormProps {
  category: string;
  title: string;
  isWalkIn?: boolean;
}

/** Backward-compatible wrapper for existing registration page imports. */
const RegistrationForm: React.FC<RegistrationFormProps> = props => <RegistrationEntryPage {...props} />;
export default RegistrationForm;
