import { saveBlobNative } from '../native/nativeFile';

/** Saves a PDF: the phone's own sheet in the app, a download in a browser. */
export async function savePdfBlob(blob, filename) {
  if (await saveBlobNative(blob, filename)) return;
  const url = URL.createObjectURL(blob);
  const link = globalThis.document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
