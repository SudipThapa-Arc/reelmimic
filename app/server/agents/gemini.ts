// Gemini agent adapter for ReelMimic: runs autonomous turns powered by Google Gemini API.
import { exec } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import type { AgentEvent, AgentRun, AgentResult } from '../../shared/types.ts';

const DEFAULT_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash';

interface GeminiPart {
  text?: string;
  functionCall?: { name: string; args: Record<string, any>; id?: string };
  functionResponse?: { name: string; response: Record<string, any> };
  inlineData?: { mimeType: string; data: string };
  thoughtSignature?: string;
}

interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

const TOOLS = [{
  functionDeclarations: [
    {
      name: 'bash',
      description: 'Run a shell command in the workspace directory (python, node, ffmpeg, git, etc.)',
      parameters: {
        type: 'OBJECT',
        properties: {
          command: { type: 'STRING', description: 'The exact command line to execute' }
        },
        required: ['command']
      }
    },
    {
      name: 'read_file',
      description: 'Read the contents of a text file or inspect an image file (e.g. sheet_1fps.jpg, sheet_scenes.jpg)',
      parameters: {
        type: 'OBJECT',
        properties: {
          path: { type: 'STRING', description: 'File path relative to the workspace root' }
        },
        required: ['path']
      }
    },
    {
      name: 'write_file',
      description: 'Create or overwrite a file with the given content',
      parameters: {
        type: 'OBJECT',
        properties: {
          path: { type: 'STRING', description: 'File path relative to the workspace root' },
          content: { type: 'STRING', description: 'Full text content to write' }
        },
        required: ['path', 'content']
      }
    },
    {
      name: 'edit_file',
      description: 'Replace an exact target string in an existing file with replacement text',
      parameters: {
        type: 'OBJECT',
        properties: {
          path: { type: 'STRING', description: 'File path relative to the workspace root' },
          target: { type: 'STRING', description: 'Exact string to be replaced' },
          replacement: { type: 'STRING', description: 'Drop-in replacement string' }
        },
        required: ['path', 'target', 'replacement']
      }
    }
  ]
}];

function execCmd(cmd: string, cwd: string): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    exec(cmd, { cwd, maxBuffer: 10 * 1024 * 1024, timeout: 600000 }, (error, stdout, stderr) => {
      resolve({ stdout: stdout || '', stderr: stderr || '', code: error ? (error.code ?? 1) : 0 });
    });
  });
}

function getMime(p: string): string | null {
  const ext = extname(p).toLowerCase();
  if (['.jpg', '.jpeg'].includes(ext)) return 'image/jpeg';
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return null;
}

function cleanHistory(raw: GeminiContent[]): GeminiContent[] {
  const clean: GeminiContent[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const callPart = item.parts?.find((p) => p.functionCall);
    if (callPart) {
      const next = raw[i + 1];
      const respPart = next?.parts?.find((p) => p.functionResponse);
      if (next && next.role === 'user' && respPart && respPart.functionResponse?.name === callPart.functionCall?.name) {
        clean.push(item);
        clean.push(next);
        i++;
      }
    } else if (item.parts?.some((p) => p.text)) {
      const textParts = item.parts.filter((p) => p.text);
      if (textParts.length) {
        clean.push({ role: item.role, parts: textParts });
      }
    }
  }
  while (clean.length > 0 && clean[clean.length - 1].role === 'user') clean.pop();
  while (clean.length > 0 && clean[0].role !== 'user') clean.shift();
  return clean;
}

export async function runGemini({
  cwd,
  prompt,
  sessionId,
  onEvent = () => {},
  signal,
  env
}: AgentRun): Promise<AgentResult> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    const msg = 'GEMINI_API_KEY is not set in ~/.reelmimic/secrets.json or environment';
    onEvent({ type: 'error', text: msg });
    return { text: '', ok: false, code: 1, stderr: msg, lastError: msg };
  }

  const jobDir = env?.REELMIMIC_JOB_DIR;
  const resolvePath = (p: string): string => {
    if (isAbsolute(p)) return p;
    if (p.startsWith('projects/') || p.startsWith('projects\\')) return resolve(cwd, p);
    if (jobDir) {
      if (existsSync(join(jobDir, p))) return join(jobDir, p);
      if (/^(plan\.json|STORYBOARD\.md|analysis|build|out|assets|inputs)/i.test(p)) {
        return join(jobDir, p);
      }
    }
    return resolve(cwd, p);
  };

  const sid = sessionId || 'gemini-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
  onEvent({ type: 'session', id: sid });

  const sessionFile = join(cwd, '.gemini-session-' + sid + '.json');
  let history: GeminiContent[] = [];
  try {
    if (existsSync(sessionFile)) history = cleanHistory(JSON.parse(readFileSync(sessionFile, 'utf8')));
  } catch {}

  const fullPrompt = `${prompt}

CRITICAL EXECUTION GUIDELINES:
1. File Destinations & Paths:
- When writing "plan.json" and "STORYBOARD.md", write them directly to the project directory root.
- "plan.json" must follow CONTRACT.md with: title, version: 1, logline, shots (array of shot objects with id, duration_s, action), characters (array), assets (array), required_inputs (array), music (object with file).
- "STORYBOARD.md" must contain the scene-by-scene script and storyboard matching the shots.
2. Prioritize Output Files:
- Do not spend all turns browsing skills or running shell commands. Read the analysis data, then promptly generate and write all required files using write_file.
3. Conclude:
- Once all required files are written, provide a concise 3-4 sentence summary of your decisions.`;

  history.push({
    role: 'user',
    parts: [{ text: fullPrompt }]
  });

  const models = [DEFAULT_MODEL, 'gemini-3.5-flash-lite', 'gemini-flash-latest'];
  let lastText = '';
  let maxTurns = 60;

  async function postWithRetry(bodyObj: any): Promise<{ ok: boolean; status: number; data?: any; error?: string }> {
    for (const m of models) {
      const u = `https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${apiKey}`;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (signal?.aborted) return { ok: false, status: 0, error: 'Aborted' };
        try {
          const r = await fetch(u, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(bodyObj)
          });
          if (r.ok) {
            const j = await r.json();
            return { ok: true, status: 200, data: j };
          }
          if (r.status === 503 || r.status === 429) {
            // Transient rate or high demand spike: wait 2s and retry
            await new Promise((resolve) => setTimeout(resolve, 2000 * (attempt + 1)));
            continue;
          }
          const txt = await r.text();
          let err = `Gemini API Error: ${r.status}`;
          try { err = JSON.parse(txt).error?.message || err; } catch {}
          return { ok: false, status: r.status, error: err };
        } catch (e: any) {
          if (attempt === 2) return { ok: false, status: 0, error: e.message };
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
      }
    }
    return { ok: false, status: 503, error: 'All Gemini models busy. Please try again.' };
  }

  while (maxTurns-- > 0) {
    if (signal?.aborted) {
      onEvent({ type: 'error', text: 'Aborted by user' });
      return { sessionId: sid, text: lastText, ok: false, code: null, stderr: 'Aborted', lastError: 'Aborted' };
    }

    const res = await postWithRetry({ contents: history, tools: TOOLS });
    if (!res.ok) {
      onEvent({ type: 'error', text: res.error || 'Gemini error' });
      return { sessionId: sid, text: lastText, ok: false, code: res.status, stderr: res.error || '', lastError: res.error || '' };
    }

    const data = res.data;
    const candidate = data.candidates?.[0];
    if (!candidate || !candidate.content) {
      onEvent({ type: 'error', text: 'Gemini returned no content' });
      break;
    }

    const modelContent: GeminiContent = candidate.content;
    history.push(modelContent);

    const parts = modelContent.parts || [];
    const textPart = parts.find((p) => p.text)?.text;
    if (textPart) {
      lastText = textPart;
      onEvent({ type: 'text', text: textPart });
    }

    const callPart = parts.find((p) => p.functionCall);
    if (!callPart || !callPart.functionCall) {
      // Completed turn with no further tool calls
      break;
    }

    const { name, args } = callPart.functionCall;
    onEvent({ type: 'tool', name, detail: JSON.stringify(args).slice(0, 200) });

    let toolRes: Record<string, any> = {};
    let extraParts: GeminiPart[] = [];

    try {
      if (name === 'bash') {
        const r = await execCmd(args.command, cwd);
        toolRes = { stdout: r.stdout.slice(0, 10000), stderr: r.stderr.slice(0, 5000), exitCode: r.code };
      } else if (name === 'read_file') {
        const target = resolvePath(args.path);
        if (!existsSync(target)) {
          toolRes = { error: `File not found: ${args.path}` };
        } else {
          const mime = getMime(target);
          if (mime) {
            const buf = readFileSync(target);
            toolRes = { status: 'image loaded into vision context', sizeBytes: buf.length };
            extraParts.push({ inlineData: { mimeType: mime, data: buf.toString('base64') } });
          } else {
            const text = readFileSync(target, 'utf8');
            toolRes = { content: text.length > 50000 ? text.slice(0, 50000) + '... (truncated)' : text };
          }
        }
      } else if (name === 'write_file') {
        const target = resolvePath(args.path);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, args.content, 'utf8');
        toolRes = { success: true, written: target };
      } else if (name === 'edit_file') {
        const target = resolvePath(args.path);
        if (!existsSync(target)) {
          toolRes = { error: `File not found: ${args.path}` };
        } else {
          const src = readFileSync(target, 'utf8');
          if (!src.includes(args.target)) {
            toolRes = { error: 'Target string not found in file' };
          } else {
            writeFileSync(target, src.replace(args.target, args.replacement), 'utf8');
            toolRes = { success: true };
          }
        }
      } else {
        toolRes = { error: `Unknown tool: ${name}` };
      }
    } catch (e: any) {
      toolRes = { error: e.message };
    }

    const responseParts: GeminiPart[] = [
      {
        functionResponse: {
          name,
          response: toolRes
        }
      },
      ...extraParts
    ];

    history.push({
      role: 'user',
      parts: responseParts
    });
  }

  try {
    writeFileSync(sessionFile, JSON.stringify(cleanHistory(history), null, 2), 'utf8');
  } catch {}

  onEvent({ type: 'done', ok: true, text: lastText });
  return { sessionId: sid, text: lastText, ok: true, code: 0, stderr: '', lastError: '' };
}
