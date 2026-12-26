import React from 'react';
import { X } from 'lucide-react';
import { Button } from './Button';
import { cn } from './cn';

// The X that closes a pop-up or an open box, on every staff screen (owner 2026-12-26). Never the word "Close".
export function CloseButton({ label = 'Close', className, ...rest }) {
  return (
    <Button variant="ghost" aria-label={label} className={cn('ui-icon-action', className)} {...rest}>
      <X size={20} aria-hidden="true" />
    </Button>
  );
}
