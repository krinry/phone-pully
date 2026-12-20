import { z } from 'zod';
import type { Env } from '../env';

const API = 'https://rtc.live.cloudflare.com/v1';
const safeId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const trackName = z.string().regex(/^[A-Za-z0-9_.-]{1,80}$/);
const mid = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const description = (type: 'offer' | 'answer') => z.object({ type: z.literal(type), sdp: z.string().min(1).max(131072) }).passthrough();
const providerTrack = z.object({ trackName: trackName.optional(), mid: mid.optional(), sessionId: safeId.optional(),
  errorCode: z.string().optional() }).passthrough();
const providerResponse = z.object({ errorCode: z.string().optional(), errorDescription: z.string().optional(),
  tracks: z.array(providerTrack).max(1).optional(), requiresImmediateRenegotiation: z.boolean().optional(),
  sessionDescription: z.unknown().optional(), sessionId: safeId.optional() }).passthrough();

export class RealtimeError extends Error {
  readonly code?: string;
  constructor(code?: string) {
    super('Realtime provider request failed');
    this.code = code;
  }
}
function credentials(env: Env, type: 'sfu' | 'turn'): { id: string; token: string } {
  const id = type === 'sfu' ? env.CLOUDFLARE_REALTIME_APP_ID : env.CLOUDFLARE_TURN_KEY_ID;
  const token = type === 'sfu' ? env.CLOUDFLARE_REALTIME_APP_SECRET : env.CLOUDFLARE_TURN_API_TOKEN;
  if (!safeId.safeParse(id).success || typeof token !== 'string' || !token.trim() || token.length > 2048) throw new RealtimeError();
  return { id: id!, token };
}
async function request(path: string, token: string, method: 'POST' | 'PUT', body?: object): Promise<unknown> {
  try {
    const response = await fetch(API + path, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000) });
    if (!response.ok || !response.body) {
      let detail = `http_${response.status}`;
      try {
        const errText = (await response.text()).slice(0, 500);
        const errJson = JSON.parse(errText) as { errorCode?: string; errorDescription?: string };
        if (errJson.errorCode) detail = errJson.errorCode;
        console.error('sfu_http_error', { path: path.replace(/\/sessions\/[A-Za-z0-9_-]+/, '/sessions/:id'), status: response.status, errorCode: errJson.errorCode, errorDescription: errJson.errorDescription?.slice(0, 160) });
      } catch {
        console.error('sfu_http_error', { path: path.replace(/\/sessions\/[A-Za-z0-9_-]+/, '/sessions/:id'), status: response.status });
      }
      throw new RealtimeError(detail);
    }
    // Do not trust Content-Length or buffer an unbounded provider response.
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = '', bytes = 0;
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 262144) { await reader.cancel(); throw new RealtimeError('response_too_large'); }
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
    return JSON.parse(text);
  } catch (err) {
    if (err instanceof RealtimeError) throw err;
    console.error('sfu_fetch_failed', { path: path.replace(/\/sessions\/[A-Za-z0-9_-]+/, '/sessions/:id'), error: err instanceof Error ? err.message : 'unknown' });
    throw new RealtimeError('network_error');
  }
}
function checked(value: unknown, contextPath?: string) {
  const parsed = providerResponse.safeParse(value);
  if (!parsed.success) {
    console.error('sfu_schema_mismatch', { path: contextPath, issues: parsed.error.issues.slice(0, 5).map(i => ({ path: i.path.join('.'), code: i.code })) });
    throw new RealtimeError('schema_mismatch');
  }
  const trackErr = parsed.data.tracks?.find(t => t.errorCode)?.errorCode;
  if (parsed.data.errorCode || trackErr) {
    console.error('sfu_api_error', {
      path: contextPath,
      errorCode: parsed.data.errorCode,
      errorDescription: parsed.data.errorDescription?.slice(0, 160),
      trackErrorCode: trackErr,
    });
    throw new RealtimeError(parsed.data.errorCode || trackErr);
  }
  return parsed.data;
}
export async function createSfuSession(env: Env): Promise<string> {
  const { id, token } = credentials(env, 'sfu');
  const response = checked(await request(`/apps/${id}/sessions/new`, token, 'POST'));
  if (!response.sessionId) throw new RealtimeError();
  return response.sessionId;
}
export async function publishTrack(env: Env, sessionId: string, offer: { type: 'offer'; sdp: string }, name: string, trackMid: string) {
  const { id, token } = credentials(env, 'sfu');
  if (!safeId.safeParse(sessionId).success || !description('offer').safeParse(offer).success ||
      !trackName.safeParse(name).success || !mid.safeParse(trackMid).success) throw new RealtimeError();
  const response = checked(await request(`/apps/${id}/sessions/${sessionId}/tracks/new`, token, 'POST', {
    sessionDescription: offer, tracks: [{ location: 'local', mid: trackMid, trackName: name }],
  }));
  const answer = description('answer').safeParse(response.sessionDescription);
  if (!answer.success || response.requiresImmediateRenegotiation === true || response.tracks?.length !== 1 ||
      response.tracks[0].trackName !== name || response.tracks[0].mid !== trackMid) throw new RealtimeError();
  return { sessionDescription: { type: answer.data.type, sdp: answer.data.sdp }, mid: trackMid, trackName: name };
}
export async function subscribeTrack(env: Env, subscriber: string, publisher: string, name: string) {
  const { id, token } = credentials(env, 'sfu');
  if (!safeId.safeParse(subscriber).success || !safeId.safeParse(publisher).success || !trackName.safeParse(name).success) throw new RealtimeError('invalid_input');
  const response = checked(await request(`/apps/${id}/sessions/${subscriber}/tracks/new`, token, 'POST', {
    tracks: [{ location: 'remote', sessionId: publisher, trackName: name }],
  }), 'subscribeTrack');
  const offer = description('offer').safeParse(response.sessionDescription);
  const track = response.tracks?.[0];
  if (!offer.success || response.requiresImmediateRenegotiation !== true || response.tracks?.length !== 1 ||
      !track?.mid || track.trackName !== name || (track.sessionId !== undefined && track.sessionId !== publisher)) {
    console.error('sfu_subscribe_unexpected', {
      hasOffer: offer.success,
      requiresReneg: response.requiresImmediateRenegotiation,
      trackCount: response.tracks?.length,
      hasMid: Boolean(track?.mid),
      nameMatch: track?.trackName === name,
      sessionMatch: track?.sessionId === publisher,
    });
    throw new RealtimeError('unexpected_subscribe_response');
  }
  return { sessionDescription: { type: offer.data.type, sdp: offer.data.sdp }, mid: track.mid,
    trackName: name, publisherSessionId: publisher, requiresImmediateRenegotiation: true as const };
}
export async function answerOffer(env: Env, sessionId: string, answer: { type: 'answer'; sdp: string }): Promise<void> {
  const { id, token } = credentials(env, 'sfu');
  if (!safeId.safeParse(sessionId).success || !description('answer').safeParse(answer).success) throw new RealtimeError();
  checked(await request(`/apps/${id}/sessions/${sessionId}/renegotiate`, token, 'PUT', { sessionDescription: answer }));
}
export async function closeTrack(env: Env, sessionId: string, trackMid: string): Promise<void> {
  const { id, token } = credentials(env, 'sfu');
  if (!safeId.safeParse(sessionId).success || !mid.safeParse(trackMid).success) throw new RealtimeError();
  const result = checked(await request(`/apps/${id}/sessions/${sessionId}/tracks/close`, token, 'PUT',
    { tracks: [{ mid: trackMid }], force: true }));
  if (result.tracks?.length !== 1 || result.tracks[0].mid !== trackMid) throw new RealtimeError();
}
export async function turnCredentials(env: Env) {
  const { id, token } = credentials(env, 'turn');
  const raw = await request(`/turn/keys/${id}/credentials/generate-ice-servers`, token, 'POST', { ttl: 600 });
  const schema = z.object({ iceServers: z.array(z.object({ urls: z.union([z.string().max(512), z.array(z.string().max(512)).max(12)]),
    username: z.string().max(256).optional(), credential: z.string().max(512).optional() }).strict()).min(1).max(8) }).passthrough();
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new RealtimeError();
  for (const server of parsed.data.iceServers) {
    for (const url of Array.isArray(server.urls) ? server.urls : [server.urls]) {
      if (!/^(stun|stuns|turn|turns):/i.test(url)) throw new RealtimeError();
    }
  }
  return { iceServers: parsed.data.iceServers };
}
