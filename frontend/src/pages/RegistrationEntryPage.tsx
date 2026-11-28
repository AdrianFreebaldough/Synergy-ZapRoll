import React from 'react';
import { useSearchParams } from 'react-router-dom';
import DynamicRegistrationForm from '../components/forms/DynamicRegistrationForm';

interface RegistrationEntryPageProps {
  category: string;
  title: string;
  isWalkIn?: boolean;
}

/** Thin URL/page adapter; all fields and rules come from the fetched registration config. */
const RegistrationEntryPage: React.FC<RegistrationEntryPageProps> = ({ category, title, isWalkIn = false }) => (
  <RegistrationEntryPageBody category={category} title={title} isWalkIn={isWalkIn} />
);

const RegistrationEntryPageBody: React.FC<RegistrationEntryPageProps> = ({ category, title, isWalkIn = false }) => {
  const [params] = useSearchParams();
  const contextKey = [category, params.get('token'), params.get('config_id'), isWalkIn].join(':');
  return <div className="max-w-2xl mx-auto">
    <DynamicRegistrationForm key={contextKey} category={category} title={title} isWalkIn={isWalkIn} />
  </div>;
};

export default RegistrationEntryPage;
