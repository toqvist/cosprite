// Request and job-state helpers for the in-app 3D generation dialog. Kept pure so form
// validation, the double-submit guard and socket progress handling can be tested in Node.
import { uid } from '../../shared/spritefmt.js';
import type { ModelGenResult, ModelProviderInfo, ModelProviderRow, TreeNode } from '../lib/api';

export const MAX_MODEL_PROMPT = 1024;
const REF_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp'];

export interface ModelGenForm {
  prompt?: string;
  ref?: string;
  provider?: string;
  model?: string;
  texture?: boolean;
  pbr?: boolean;
  faceLimit?: number | string | null;
}

export interface ModelGenRequest {
  prompt?: string;
  ref?: string;
  provider: string;
  model?: string;
  texture: boolean;
  pbr: boolean;
  faceLimit?: number;
}

export interface BuildModelRequestResult {
  ok: boolean;
  body?: ModelGenRequest;
  errors: string[];
}

export function isModelRefImage(path: string): boolean {
  const p = String(path || '').trim().toLowerCase();
  return REF_EXTENSIONS.some((ext) => p.endsWith(ext));
}

export function normalizeFaceLimit(value: ModelGenForm['faceLimit']): { ok: true; value?: number } | { ok: false; error: string } {
  if (value == null || (typeof value === 'string' && value.trim() === '')) return { ok: true };
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) return { ok: false, error: 'Face limit must be a positive whole number' };
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n < 1) return { ok: false, error: 'Face limit must be a positive whole number' };
  return { ok: true, value: n };
}

/** Build the `/api/gen/model` request body, matching the server's limits and option rules. */
export function buildModelRequest(input: ModelGenForm): BuildModelRequestResult {
  const errors: string[] = [];
  const prompt = String(input.prompt ?? '').trim();
  const ref = String(input.ref ?? '').trim();
  const provider = String(input.provider ?? '').trim();
  const model = String(input.model ?? '').trim();

  if (!prompt && !ref) errors.push('Give a prompt or pick a reference image');
  if (prompt.length > MAX_MODEL_PROMPT) errors.push(`Prompt is ${prompt.length} characters; the limit is ${MAX_MODEL_PROMPT}`);
  if (ref) {
    if (!isModelRefImage(ref)) errors.push('Reference image must be PNG, JPEG or WebP');
    else if (ref.startsWith('/') || ref.split(/[\\/]/).includes('..')) errors.push('Reference image must be inside the project');
  }
  if (!provider) errors.push('Choose a provider');
  const face = normalizeFaceLimit(input.faceLimit);
  if (!face.ok) errors.push(face.error);
  if (errors.length || !face.ok) return { ok: false, errors };

  const texture = input.texture !== false;
  // PBR describes textured materials, so it is off whenever texture is off.
  const pbr = texture && input.pbr !== false;
  const body: ModelGenRequest = {
    ...(prompt ? { prompt } : {}),
    ...(ref ? { ref } : {}),
    provider,
    ...(model ? { model } : {}),
    texture,
    pbr,
    ...(face.value != null ? { faceLimit: face.value } : {}),
  };
  return { ok: true, body, errors: [] };
}

export function modelReferenceAssets(tree: TreeNode[] | null | undefined): { path: string; name: string }[] {
  const out: { path: string; name: string }[] = [];
  const walk = (nodes: TreeNode[]) => {
    for (const n of nodes) {
      if (n.type === 'file' && isModelRefImage(n.path)) out.push({ path: n.path, name: n.name });
      if (n.children?.length) walk(n.children);
    }
  };
  walk(tree || []);
  return out;
}

export function modelProviderById(info: ModelProviderInfo | null | undefined, id: string | null | undefined): ModelProviderRow | null {
  if (!info || !id) return null;
  return info.providers.find((p) => p.id === id) || null;
}

export function modelProviderReady(info: ModelProviderInfo | null | undefined, id: string | null | undefined): boolean {
  return !!modelProviderById(info, id)?.configured;
}

export function defaultModelProviderId(info: ModelProviderInfo | null | undefined): string {
  if (!info) return '';
  return info.defaults?.model || info.providers.find((p) => p.configured)?.id || info.providers[0]?.id || '';
}

export function defaultModelForProvider(info: ModelProviderInfo | null | undefined, id: string | null | undefined): string {
  return modelProviderById(info, id)?.model || '';
}

/**
 * Cost warning for a paid 3D run. Each connected provider sets its own prices and cosprite has
 * no rate table or estimate for them, so the copy must name the provider and model and say the
 * cost is unknown here instead of implying a built-in estimate.
 */
export function modelCostWarning(provider: ModelProviderRow | null | undefined, model?: string | null): string {
  const name = provider?.name?.trim() || '';
  const modelId = String(model ?? '').trim() || provider?.model?.trim() || '';
  const target = name ? `${name}${modelId ? ` (${modelId})` : ''}` : 'your connected provider';
  const prices = name ? `${name}’s own prices` : 'that provider’s own prices';
  const pricing = name ? `${name}’s pricing` : 'the provider’s pricing';
  return `Each run with ${target} is billed to your provider account at ${prices}; cosprite does not know or estimate the cost. Check ${pricing} before running. A submitted run cannot be undone.`;
}

export type ModelGenPhase = 'idle' | 'submitting' | 'running' | 'done' | 'error';

export interface ModelGenJobState {
  phase: ModelGenPhase;
  text: string;
  error: string | null;
  result: ModelGenResult | null;
}

export function initialModelGenJob(): ModelGenJobState {
  return { phase: 'idle', text: '', error: null, result: null };
}

export function canSubmitModelGen(state: ModelGenJobState): boolean {
  return state.phase !== 'submitting' && state.phase !== 'running';
}

export type ModelGenJobAction =
  | { type: 'submit' }
  | { type: 'progress'; text: string }
  | { type: 'success'; result: ModelGenResult }
  | { type: 'failure'; error: string }
  | { type: 'reset' };

export function reduceModelGenJob(state: ModelGenJobState, action: ModelGenJobAction): ModelGenJobState {
  switch (action.type) {
    case 'submit':
      if (!canSubmitModelGen(state)) return state;
      return { phase: 'submitting', text: 'starting…', error: null, result: null };
    case 'progress':
      if (state.phase !== 'submitting' && state.phase !== 'running') return state;
      if (state.phase === 'running' && state.text === action.text) return state;
      return { ...state, phase: 'running', text: action.text };
    case 'success': {
      const text = action.result?.path ? `saved ${action.result.path}` : 'done';
      if (state.phase === 'done' && state.result?.path === action.result?.path && state.text === text) return state;
      return { phase: 'done', text, error: null, result: action.result };
    }
    case 'failure': {
      const message = action.error || 'Generation failed';
      if (state.phase === 'error' && state.error === message) return state;
      return { phase: 'error', text: '', error: message, result: null };
    }
    case 'reset':
      return initialModelGenJob();
  }
}

/** Apply a `gen` websocket event for this job; unrelated messages leave the state untouched. */
export function applyModelGenEvent(state: ModelGenJobState, jobId: string, msg: any): ModelGenJobState {
  if (!msg || msg.type !== 'gen' || msg.id !== jobId) return state;
  if (msg.done) {
    if (msg.error) return reduceModelGenJob(state, { type: 'failure', error: String(msg.error) });
    if (msg.result) return reduceModelGenJob(state, { type: 'success', result: msg.result as ModelGenResult });
    return state;
  }
  if (typeof msg.text === 'string' && msg.text) return reduceModelGenJob(state, { type: 'progress', text: msg.text });
  return state;
}

type ModelIssue = string | { code?: string; message?: string; path?: string; count?: number };

export function formatModelIssue(issue: ModelIssue): string {
  if (typeof issue === 'string') return issue;
  if (!issue) return '';
  return issue.message || issue.code || '';
}

function issueLines(issues: ModelIssue[] | undefined): string[] {
  return (issues || []).map(formatModelIssue).filter(Boolean);
}

export function modelGenWarnings(result: ModelGenResult | null | undefined): string[] {
  return issueLines(result?.checks?.warnings as ModelIssue[] | undefined);
}

export function modelGenErrors(result: ModelGenResult | null | undefined): string[] {
  return issueLines(result?.checks?.errors as ModelIssue[] | undefined);
}

export interface ModelGenerationDeps {
  jobId?: string;
  generate: (payload: ModelGenRequest & { jobId: string }) => Promise<ModelGenResult>;
  subscribe?: (handler: (msg: any) => void) => () => void;
  onState?: (state: ModelGenJobState) => void;
  initialState?: ModelGenJobState;
}

function errorText(e: unknown): string {
  if (e instanceof Error) return e.message || 'Generation failed';
  const text = String(e ?? '');
  return text || 'Generation failed';
}

/**
 * Run one paid generation. The submit transition happens synchronously before the request, so
 * a second call with the state collected from `onState` is a no-op and never posts twice.
 */
export async function runModelGeneration(body: ModelGenRequest, deps: ModelGenerationDeps): Promise<ModelGenJobState> {
  const initial = deps.initialState ?? initialModelGenJob();
  let state = reduceModelGenJob(initial, { type: 'submit' });
  if (state === initial) return initial;
  deps.onState?.(state);

  const jobId = deps.jobId || uid('gen');
  const off = deps.subscribe?.((msg) => {
    const next = applyModelGenEvent(state, jobId, msg);
    if (next !== state) { state = next; deps.onState?.(state); }
  });
  try {
    const result = await deps.generate({ ...body, jobId });
    const next = applyModelGenEvent(state, jobId, { type: 'gen', id: jobId, done: true, result });
    if (next !== state) { state = next; deps.onState?.(state); }
  } catch (e) {
    const next = reduceModelGenJob(state, { type: 'failure', error: errorText(e) });
    if (next !== state) { state = next; deps.onState?.(state); }
  } finally {
    off?.();
  }
  return state;
}
