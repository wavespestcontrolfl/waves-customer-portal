// admin-ui-standard: v1
import { useRef } from 'react';
import { Button } from '../ui';

// One button that opens the camera or the photo library. They stay two buttons:
// an iPhone hides the library from an input that asks for the camera.
export default function PhotoPickButton({ label, children = label, camera = false, multiple = false, disabled, onPick, className, ...input }) {
  const inputRef = useRef(null);
  return (
    <>
      <Button className={className} aria-label={children === label ? undefined : label} disabled={disabled} onClick={() => inputRef.current?.click()}>{children}</Button>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        hidden
        aria-label={label}
        capture={camera ? 'environment' : undefined}
        multiple={multiple}
        disabled={disabled}
        onChange={(event) => {
          const files = Array.from(event.target.files || []);
          event.target.value = '';
          if (files.length) onPick(files);
        }}
        {...input}
      />
    </>
  );
}
