/**
 * Extract an ```action ... ``` JSON block from an Oracle AI message.
 */
export function parseActionFromContent(text) {
  if (!text) return null;
  const match = text.match(/```action\s*\n([\s\S]*?)\n```/);
  if (!match) return null;
  try {
    return JSON.parse(match[1].trim());
  } catch {
    return null;
  }
}
