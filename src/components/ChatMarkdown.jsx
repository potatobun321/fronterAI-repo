import React, { useState } from 'react';

function renderInline(text) {
  const parts = [];
  const regex = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let lastIndex = 0;
  let match;
  let key = 0;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      parts.push(<strong key={key++}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('`') && token.endsWith('`')) {
      parts.push(<code key={key++} className="chat-inline-code">{token.slice(1, -1)}</code>);
    }
    lastIndex = regex.lastIndex;
  }

  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts;
}

export function ChatMarkdown({ text, collapsible = true }) {
  const [expanded, setExpanded] = useState(false);
  const clean = (text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```action[\s\S]*?(?:```|$)/g, '')
    .replace(/"{3,}/g, '')
    .trim();
  if (!clean) return null;

  const lines = clean.split('\n');
  const isLong = collapsible && (clean.length > 420 || lines.length > 8);
  const visibleLines = isLong && !expanded ? lines.slice(0, 6) : lines;

  return (
    <div className="chat-md">
      {visibleLines.map((rawLine, idx) => {
        const line = rawLine.trim();
        if (!line) return <div key={idx} style={{ height: '4px' }} />;
        if (line.startsWith('### ') || line.startsWith('## ')) {
          return (
            <div key={idx} className="chat-md-heading">
              {renderInline(line.replace(/^#{2,3}\s+/, ''))}
            </div>
          );
        }
        if (/^[-•*]\s+/.test(line)) {
          return (
            <div key={idx} className="chat-md-bullet">
              <span className="chat-md-dot">•</span>
              <span>{renderInline(line.replace(/^[-•*]\s+/, ''))}</span>
            </div>
          );
        }
        return <div key={idx} className="chat-md-line">{renderInline(line)}</div>;
      })}

      {isLong && (
        <button
          type="button"
          className="chat-md-toggle"
          onClick={() => setExpanded(prev => !prev)}
        >
          {expanded ? 'Show less' : `Show full response (${lines.length} lines)`}
        </button>
      )}
    </div>
  );
}
