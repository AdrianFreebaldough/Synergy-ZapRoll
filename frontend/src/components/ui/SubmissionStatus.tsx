import React from 'react';
import PublicStatusCard from './PublicStatusCard';

interface SubmissionStatusProps {
  type: 'success' | 'already-submitted' | 'capacity-full';
  title: string;
  message: React.ReactNode;
  category?: string;
  onAction?: () => void;
  actionText?: string;
}

const SubmissionStatus: React.FC<SubmissionStatusProps> = ({ type, title, message, onAction, actionText }) => {
  const tone = type === 'success' ? 'success' : type === 'capacity-full' ? 'warning' : 'info';
  const statusLabel = type === 'success' ? 'Complete' : type === 'capacity-full' ? 'Capacity' : 'Already Received';
  return <PublicStatusCard title={title} description={message} tone={tone} statusLabel={statusLabel} onAction={onAction} actionLabel={onAction ? actionText || 'Return to Home' : undefined} />;
};

export default SubmissionStatus;
