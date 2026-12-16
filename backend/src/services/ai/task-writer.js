/**
 * Draft "what to do" for a task with the company's AI provider (free Groq by default; see assistant.js). The
 * draft is only returned, never saved: a manager reads it, edits it and saves it. Only the project name and
 * description, the task's title and current details, the assignee's job title and the titles of the other tasks
 * in the project are sent; no personal data.
 */
import { aiConfig } from './assistant.js';
import { logger } from '../../utils/logger.js';
import { AppError } from '../../utils/errors.js';

const SYSTEM = `You write clear task instructions for software developers in a small Nepali company.
Return JSON only: {"details": string, "steps": string[]}.
"details": plain text, no markdown headings or bold. Start with one or two short sentences saying what to build and why.
Then a blank line, then the steps as lines starting with "- " (3 to 7 steps, each a concrete action).
Then a blank line, then one line starting with "Done when: " describing how to check it is finished.
If the work depends on another task in the list (for example a frontend screen needing an API), add a line starting with "Needs: " naming it.
"steps": the same steps as an array of short strings (no leading dash).
Use simple English. Do not invent features that the title and project do not suggest. Keep it under 160 words.`;

export async function draftTaskDetails({ project, task, assigneeRole, otherTitles = [], fetchImpl = fetch }) {
  const cfg = aiConfig();
  if (!cfg.apiKey) throw new AppError(503, 'AI_NOT_CONFIGURED', 'The AI assistant is not set up yet. Add an AI key on the server first.');
  const user = [
    `Project: ${project?.name ?? 'none'}${project?.description ? ` - ${project.description.slice(0, 600)}` : ''}`,
    `Task: ${task.key} ${task.title}`,
    task.description ? `Current details: ${task.description.slice(0, 1500)}` : 'Current details: none',
    assigneeRole ? `Assigned to a: ${assigneeRole}` : null,
    otherTitles.length ? `Other tasks in the project:\n${otherTitles.slice(0, 60).map((x) => `- ${x}`).join('\n')}` : null,
  ].filter(Boolean).join('\n');
  const res = await fetchImpl(`${cfg.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify({ model: cfg.model, temperature: 0.3, max_tokens: 700, response_format: { type: 'json_object' }, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: user }] }),
    signal: AbortSignal.timeout(45_000),
  });
  if (!res.ok) {
    logger.warn({ status: res.status }, 'AI task writer error');
    throw new AppError(res.status === 429 ? 429 : 502, 'AI_UNAVAILABLE', res.status === 429 ? 'The AI service is busy (free limit reached). Try again in a minute.' : 'The AI service did not answer. Try again.');
  }
  const content = (await res.json()).choices?.[0]?.message?.content ?? '';
  let out;
  try { out = JSON.parse(content.replace(/^```(?:json)?|```$/g, '').trim()); } catch { out = { details: content, steps: [] }; }
  const details = String(out.details ?? '').replace(/\*\*/g, '').replace(/^#+\s*/gm, '').trim().slice(0, 4000);
  const steps = (Array.isArray(out.steps) ? out.steps : []).map((x) => String(x).replace(/^[-*•\d.)\s]+/, '').trim()).filter(Boolean).slice(0, 12).map((x) => x.slice(0, 300));
  if (!details) throw new AppError(502, 'AI_UNAVAILABLE', 'The AI service gave an empty answer. Try again.');
  return { details, steps };
}
