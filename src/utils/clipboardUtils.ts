export interface ClipboardCopyResult {
  ok: boolean;
  error?: string;
}

/**
 * Copies text verbatim to the system clipboard without altering formatting,
 * Markdown, Unicode (Bangla/English), or whitespace.
 * Falls back to a readonly off-screen textarea when navigator.clipboard is
 * unavailable or blocked (common on some mobile / Android WebViews).
 */
export async function copyTextToClipboard(text: string): Promise<ClipboardCopyResult> {
  if (typeof text !== 'string') {
    return {
      ok: false,
      error: 'Unable to copy: invalid text content.'
    };
  }

  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === 'function'
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return { ok: true };
    } catch {
      // Fall through to execCommand fallback
    }
  }

  if (typeof document === 'undefined' || !document.body) {
    return {
      ok: false,
      error: 'Clipboard access failed. Browser clipboard API is unavailable.'
    };
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', 'true');
  textarea.setAttribute('aria-hidden', 'true');
  textarea.style.position = 'fixed';
  textarea.style.top = '0';
  textarea.style.left = '-9999px';
  textarea.style.width = '1px';
  textarea.style.height = '1px';
  textarea.style.opacity = '0';
  // 16px prevents iOS/Android Safari & Chrome from auto-zooming on focus
  textarea.style.fontSize = '16px';

  const activeElement = document.activeElement as HTMLElement | null;
  document.body.appendChild(textarea);

  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);

    const copied =
      typeof document.execCommand === 'function' && document.execCommand('copy');
    if (copied) {
      return { ok: true };
    }
    return {
      ok: false,
      error: 'Clipboard permission denied or unavailable. Please copy manually.'
    };
  } catch {
    return {
      ok: false,
      error: 'Clipboard access failed. Please copy the text manually.'
    };
  } finally {
    if (textarea.parentNode) {
      textarea.parentNode.removeChild(textarea);
    }
    if (activeElement && typeof activeElement.focus === 'function') {
      try {
        activeElement.focus({ preventScroll: true });
      } catch {
        // Ignore focus restoration failures
      }
    }
  }
}
