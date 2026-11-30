// Read a Claude Code transcript (JSONL) and condense it into a short standalone note.
// Only user and assistant TEXT is used: no tool calls, tool results or system messages.
import fs from 'node:fs';
import readline from 'node:readline';
import { scrub } from './scrub.js';

export const NOTE_MAX = 1500;
const MIN_USEFUL_CHARS = 200;

const TRIVIAL = /^(ok(ay)?|k|thanks?|thank you|thx|ty|continue|go on|go ahead|keep going|yes|yep|yeah|no|nope|y|n|sure|great|nice|cool|good|perfect|done|next|proceed|do it|lgtm|hi|hello|hey)[\s.!?]*$/i;

/** True for prompts not worth a search or a summary line: empty, very short or filler. */
export function isTrivialPrompt(text) {
  const t = String(text || '').trim();
  if (t.length < 15) return true;
  if (t.startsWith('/')) return true; // slash commands
  if (t.split(/\s+/).length < 3) return true;
  return TRIVIAL.test(t);
}

function cleanText(text) {
  return String(text)
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ')
    .replace(/<(command-[a-z-]+|local-command-[a-z-]+)>[\s\S]*?<\/\1>/g, ' ')
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/\s+/g, ' ')
    .trim();
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
}

/** Read the user and assistant text messages from a transcript file. */
export async function readTranscript(file) {
  const out = [];
  const stream = fs.createReadStream(file, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || (entry.type !== 'user' && entry.type !== 'assistant')) continue;
    if (entry.isSidechain || entry.isMeta || entry.isCompactSummary) continue;
    const raw = textOf(entry.message?.content);
    if (!raw || /^Caveat: The messages below were generated/.test(raw)) continue;
    const text = cleanText(raw);
    if (text) out.push({ role: entry.type, text });
  }
  return out;
}

export function clip(text, max) {
  const t = String(text).replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return (space > max * 0.6 ? cut.slice(0, space) : cut) + '…';
}

/**
 * Condense messages into a note of at most NOTE_MAX characters, or null when the session
 * has nothing worth saving. Secrets are scrubbed before and after condensing.
 */
export function summarize(messages, { project, date, reason, secrets = [] }) {
  const msgs = messages.map((m) => ({ ...m, text: scrub(m.text, secrets) }));
  const asks = msgs.filter((m) => m.role === 'user' && !isTrivialPrompt(m.text));
  const answers = msgs.filter((m) => m.role === 'assistant' && m.text.length > 40);
  const useful = [...asks, ...answers].reduce((n, m) => n + m.text.length, 0);
  if (asks.length === 0 || answers.length === 0 || useful < MIN_USEFUL_CHARS) return null;

  const picked = asks.length > 5 ? [...asks.slice(0, 4), asks[asks.length - 1]] : asks;
  const lines = [
    `Claude Code session in project "${project}" on ${date}${reason ? ` (ended: ${reason})` : ''}.`,
    'What the user asked:',
    ...picked.map((m) => `- ${clip(m.text, 180)}`),
  ];
  if (asks.length > picked.length) lines.push(`(${asks.length - picked.length} more requests)`);
  const last = answers[answers.length - 1].text;
  lines.push(`Where it ended: ${clip(last, 500)}`);

  let note = lines.join('\n');
  if (note.length > NOTE_MAX) note = note.slice(0, NOTE_MAX - 1).trimEnd() + '…';
  return scrub(note, secrets);
}
