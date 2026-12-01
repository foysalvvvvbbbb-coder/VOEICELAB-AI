export type MessageContentSegment =
  | {
      type: 'text';
      content: string;
    }
  | {
      type: 'code';
      language: string;
      code: string;
    };

/**
 * Splits a message into plain-text/markdown prose segments and fenced code-block
 * segments (` ```lang ... ``` ` or ` ~~~lang ... ~~~ `) for UI rendering ONLY.
 * The original message content remains untouched for full-message copy.
 */
export function parseMessageContentSegments(rawContent: string): MessageContentSegment[] {
  if (!rawContent) {
    return [];
  }

  const normalized = rawContent.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const segments: MessageContentSegment[] = [];

  let textLines: string[] = [];
  let inCode = false;
  let fenceChar: '`' | '~' = '`';
  let fenceLen = 3;
  let codeLang = '';
  let codeLines: string[] = [];

  const flushText = () => {
    if (textLines.length > 0) {
      const text = textLines.join('\n');
      if (text.length > 0) {
        segments.push({ type: 'text', content: text });
      }
      textLines = [];
    }
  };

  const flushCode = () => {
    segments.push({
      type: 'code',
      language: codeLang || 'code',
      code: codeLines.join('\n')
    });
    codeLines = [];
    codeLang = '';
  };

  for (const line of lines) {
    if (!inCode) {
      const openMatch = line.match(/^\s*(`{3,}|~{3,})\s*([^\s`~]*)\s*$/);
      if (openMatch) {
        flushText();
        inCode = true;
        fenceChar = openMatch[1][0] as '`' | '~';
        fenceLen = openMatch[1].length;
        codeLang = (openMatch[2] || '').trim().toLowerCase();
        codeLines = [];
        continue;
      }
      textLines.push(line);
    } else {
      const closeMatch = line.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (
        closeMatch &&
        closeMatch[1][0] === fenceChar &&
        closeMatch[1].length >= fenceLen
      ) {
        flushCode();
        inCode = false;
        continue;
      }
      codeLines.push(line);
    }
  }

  if (inCode) {
    // Handle unclosed fence gracefully (e.g., truncated response)
    flushCode();
  } else {
    flushText();
  }

  return segments;
}
