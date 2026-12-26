import React from 'react';
import { PublicStateCard } from './brand';

// The load-error preset over PublicStateCard (glass audit G-02).
export default function PublicLoadError({ onRetry, resource = 'page', contact }) {
  return <PublicStateCard state="error" resource={resource} onRetry={onRetry} contact={contact} />;
}
