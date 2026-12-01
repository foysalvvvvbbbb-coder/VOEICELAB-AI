import React, { useMemo } from 'react';
import { Code2 } from 'lucide-react';
import { parseMessageContentSegments } from '../../utils/markdownCodeParser';
import { CopyButton } from './CopyButton';

interface MessageContentRendererProps {
  content: string;
  onCopyError?: (errorMessage: string) => void;
}

export const MessageContentRenderer: React.FC<MessageContentRendererProps> = ({
  content,
  onCopyError
}) => {
  const segments = useMemo(() => parseMessageContentSegments(content), [content]);

  if (segments.length === 0) {
    return null;
  }

  return (
    <div className="space-y-2.5">
      {segments.map((segment, index) => {
        if (segment.type === 'text') {
          return (
            <div
              key={`txt_${index}`}
              className="text-[#F4F8F5] whitespace-pre-wrap leading-relaxed break-words select-text"
            >
              {segment.content}
            </div>
          );
        }

        const langLabel = segment.language || 'code';
        return (
          <div
            key={`code_${index}`}
            className="rounded-xl border border-[#19352A] bg-[#07100D] overflow-hidden"
          >
            <div className="px-3 py-1.5 bg-[#12231D] border-b border-[#19352A] flex items-center justify-between gap-2">
              <span className="font-mono text-[11px] text-[#42D9A0] flex items-center gap-1.5 min-w-0 truncate">
                <Code2 className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{langLabel}</span>
              </span>
              <CopyButton
                text={segment.code}
                size="xs"
                ariaLabel={`Copy ${langLabel} code block`}
                onCopyError={onCopyError}
              />
            </div>
            <pre className="p-3 overflow-x-auto text-[11px] leading-relaxed font-mono text-[#F4F8F5] max-h-72 select-text">
              <code>{segment.code}</code>
            </pre>
          </div>
        );
      })}
    </div>
  );
};
