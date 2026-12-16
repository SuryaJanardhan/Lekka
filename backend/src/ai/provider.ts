import Groq from 'groq-sdk';
import type { ChatCompletionCreateParamsNonStreaming } from 'groq-sdk/resources/chat/completions';
import mongoose from 'mongoose';
import { createHash } from 'crypto';
import { AiProviderState, AiResponseCache } from './providerState';
import { groqApiKeys } from '../config/groqCredentials';
import { aiError } from './contract';

export type AiPurpose = 'chat' | 'watch' | 'email';
export const AI_LIMITS = { input: 800, output: 200, minuteCalls: 5, minuteTokens: 6000, dailyCalls: 100, dailyTokens: 80000 };
export const EMAIL_AI_LIMITS = { input: 2400, output: 350, minuteCalls: 12, minuteTokens: 15000, dailyCalls: 150, dailyTokens: 150000 };
const fingerprint = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 20);
export function inputUpperBound(messages: unknown): number { return Buffer.byteLength(JSON.stringify(messages), 'utf8') + 96; }

export function parseResetSeconds(raw: unknown): number | undefined {
  if (raw === null || raw === undefined) return undefined;
  const text = String(raw).trim();
  if (!text) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const val = Number(text);
    return Number.isFinite(val) && val >= 0 ? Math.ceil(val) : undefined;
  }
  let totalMs = 0;
  let matched = false;
  const regex = /(\d+(?:\.\d+)?)(ms|s|m|h)/gi;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(text)) !== null) {
    matched = true;
    const num = Number(m[1]);
    const unit = m[2].toLowerCase();
    if (unit === 'ms') totalMs += num;
    else if (unit === 's') totalMs += num * 1000;
    else if (unit === 'm') totalMs += num * 60000;
    else if (unit === 'h') totalMs += num * 3600000;
  }
  return matched && Number.isFinite(totalMs) && totalMs > 0 ? Math.min(86400, Math.ceil(totalMs / 1000)) : undefined;
}

function readHeader(headers: any, name: string): string | undefined {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') return headers.get(name) ?? undefined;
  const lower = name.toLowerCase();
  const value = headers[lower] ?? headers[name];
  return value !== undefined && value !== null ? String(value) : undefined;
}

function headerNumber(headers: any, name: string): number | undefined {
  const raw = readHeader(headers, name);
  if (raw === undefined) return undefined;
  const num = Number(raw);
  return Number.isFinite(num) ? num : undefined;
}

async function releaseReservation(ids: string[], calls: number, tokens: number) {
  if (!ids.length) return;
  try {
    await mongoose.connection.transaction(async session => {
      for (const id of ids) {
        const doc = await AiProviderState.findById(id).session(session).lean();
        if (!doc) continue;
        const nextCalls = Math.max(0, (doc.calls || 0) - calls);
        const nextTokens = Math.max(0, (doc.tokens || 0) - tokens);
        await AiProviderState.updateOne({ _id: id }, { $set: { calls: nextCalls, tokens: nextTokens } }, { session });
      }
    });
  } catch {
    // Non-fatal: TTL expires short-lived buckets automatically.
  }
}

async function reconcileActualTokens(ids: string[], reserved: number, actual: number) {
  if (!ids.length || !Number.isFinite(actual) || actual <= 0 || actual === reserved) return;
  const delta = actual - reserved;
  try {
    await mongoose.connection.transaction(async session => {
      for (const id of ids) {
        const doc = await AiProviderState.findById(id).session(session).lean();
        if (!doc) continue;
        const nextTokens = Math.max(0, (doc.tokens || 0) + delta);
        await AiProviderState.updateOne({ _id: id }, { $set: { tokens: nextTokens } }, { session });
      }
    });
  } catch {
    // Optional token reconciliation; reservation upper bound remains safe.
  }
}

export class AiProvider {
  static async complete(params: ChatCompletionCreateParamsNonStreaming, purpose: AiPurpose = 'chat') {
    const keys = groqApiKeys();
    if (!keys.length) throw aiError('AI is not configured', 503, 'AI_NOT_CONFIGURED');
    const bytes = inputUpperBound(params.messages);
    const limits = purpose === 'email' ? EMAIL_AI_LIMITS : AI_LIMITS;
    if (bytes > limits.input) {
      throw aiError('Request is too large for the small AI budget. Narrow it or send it to manual review.', 413, 'AI_INPUT_TOO_LARGE');
    }
    const output = Math.min(Number(params.max_tokens || 512), limits.output);
    const cacheId = createHash('sha256').update(JSON.stringify({ params, purpose, output })).digest('hex');
    const cached = await AiResponseCache.findOne({ _id: cacheId, expiresAt: { $gt: new Date() } }).lean();
    if (cached?.response) return cached.response as Groq.Chat.Completions.ChatCompletion;

    const reserved = bytes + output;
    if (reserved > limits.minuteTokens) {
      throw aiError('Request exceeds the free-tier AI budget. Manual review is required.', 413, 'AI_INPUT_TOO_LARGE');
    }

    const now = Date.now();
    const minute = Math.floor(now / 60000);
    const day = Math.floor(now / 86400000);
    const cooldown = await AiProviderState.findById('cooldown:model').lean();
    if (cooldown?.until && cooldown.until.getTime() > now) {
      const retryAfter = Math.max(1, Math.ceil((cooldown.until.getTime() - now) / 1000));
      throw aiError('AI is cooling down. Calculated results are still available.', 429, 'AI_COOLDOWN', retryAfter);
    }

    const usageLast = await AiProviderState.findById('usage:last').lean();
    if (usageLast?.updatedAt) {
      const elapsed = now - usageLast.updatedAt.getTime();
      if (usageLast.remainingRequests === 0 && usageLast.resetRequestsSeconds && elapsed < usageLast.resetRequestsSeconds * 1000) {
        const retryAfter = Math.max(1, Math.ceil((usageLast.resetRequestsSeconds * 1000 - elapsed) / 1000));
        throw aiError('AI upstream request limit reached. Calculated results are still available.', 429, 'AI_COOLDOWN', retryAfter);
      }
      if (typeof usageLast.remainingTokens === 'number' && usageLast.remainingTokens < reserved && usageLast.resetTokensSeconds && elapsed < usageLast.resetTokensSeconds * 1000) {
        const retryAfter = Math.max(1, Math.ceil((usageLast.resetTokensSeconds * 1000 - elapsed) / 1000));
        throw aiError('AI upstream token limit reached. Calculated results are still available.', 429, 'AI_COOLDOWN', retryAfter);
      }
    }

    const available = await AiProviderState.find({ _id: { $in: keys.map(key => `key:${fingerprint(key)}`) } }).lean();
    if (keys.every(key => available.some(state => state._id === `key:${fingerprint(key)}` && state.until && state.until.getTime() > now))) {
      throw aiError('AI keys are cooling down or need attention. No request was reserved.', 429, 'AI_KEYS_UNAVAILABLE');
    }

    const prefix = purpose === 'email' ? 'email:' : '';
    const bucketDefs = [
      [`${prefix}day:${day}`, limits.dailyCalls, limits.dailyTokens, 3 * 86400000],
      [`${prefix}minute:${minute}`, limits.minuteCalls, limits.minuteTokens, 120000]
    ] as const;
    const bucketIds = bucketDefs.map(b => b[0]);

    // Database reservations survive serverless restarts; keys do not multiply the shared budget.
    await mongoose.connection.transaction(async session => {
      for (const [id, maxCalls, maxTokens, lifetime] of bucketDefs) {
        await AiProviderState.updateOne(
          { _id: id },
          { $setOnInsert: { calls: 0, tokens: 0, expiresAt: new Date(now + lifetime) } },
          { upsert: true, session }
        );
        const reservation = await AiProviderState.findOneAndUpdate(
          { _id: id, calls: { $lt: maxCalls }, tokens: { $lte: maxTokens - reserved } },
          { $inc: { calls: 1, tokens: reserved } },
          { new: true, session }
        ).lean();
        if (!reservation) {
          const isDaily = id.includes('day:');
          const retryAfter = isDaily
            ? Math.max(1, Math.ceil((86400000 - now % 86400000) / 1000))
            : Math.max(1, Math.ceil((60000 - now % 60000) / 1000));
          throw aiError(
            'Free-tier AI budget is busy. Calculated results are still available.',
            429,
            isDaily ? 'AI_BUDGET_DAILY' : 'AI_BUDGET_MINUTE',
            retryAfter
          );
        }
      }
    });

    const turn = await AiProviderState.findOneAndUpdate({ _id: 'rotation' }, { $inc: { counter: 1 } }, { upsert: true, new: true }).lean();
    const start = ((turn?.counter || 1) - 1) % keys.length;
    let shouldRollback = true;
    try {
      for (let index = 0; index < keys.length; index++) {
        const key = keys[(start + index) % keys.length];
        const id = `key:${fingerprint(key)}`;
        const state = await AiProviderState.findById(id).lean();
        if (state?.until && state.until.getTime() > Date.now()) continue;
        try {
          const client = new Groq({ apiKey: key, timeout: 12000, maxRetries: 0 });
          const { data, response } = await client.chat.completions.create({ ...params, max_tokens: output }).withResponse();
          const content = data.choices[0]?.message?.content;
          if (typeof content !== 'string' || !content.trim() || /<tool_call>|<function[=\s]/i.test(content)) {
            throw aiError('AI did not return a readable answer', 502, 'AI_BAD_RESPONSE');
          }
          shouldRollback = false;
          const actualTokens = (data.usage?.prompt_tokens || 0) + (data.usage?.completion_tokens || 0);
          await reconcileActualTokens(bucketIds, reserved, actualTokens);
          try {
            await AiProviderState.updateOne(
              { _id: 'usage:last' },
              {
                $set: {
                  inputTokens: data.usage?.prompt_tokens,
                  outputTokens: data.usage?.completion_tokens,
                  remainingTokens: headerNumber(response.headers, 'x-ratelimit-remaining-tokens'),
                  remainingRequests: headerNumber(response.headers, 'x-ratelimit-remaining-requests'),
                  limitTokens: headerNumber(response.headers, 'x-ratelimit-limit-tokens'),
                  limitRequests: headerNumber(response.headers, 'x-ratelimit-limit-requests'),
                  resetTokensSeconds: parseResetSeconds(readHeader(response.headers, 'x-ratelimit-reset-tokens')),
                  resetRequestsSeconds: parseResetSeconds(readHeader(response.headers, 'x-ratelimit-reset-requests')),
                  updatedAt: new Date()
                }
              },
              { upsert: true }
            );
            await AiResponseCache.updateOne(
              { _id: cacheId },
              { $set: { response: data, expiresAt: new Date(Date.now() + 300000) } },
              { upsert: true }
            );
          } catch {
            console.error('[AI] Response returned; optional usage/cache persistence deferred');
          }
          return data;
        } catch (error: any) {
          if (error?.code === 'AI_BAD_RESPONSE') throw error;
          if ([401, 403, 429].includes(error?.status)) {
            const retryHeader = parseResetSeconds(readHeader(error.headers, 'retry-after'));
            const resetTokens = parseResetSeconds(readHeader(error.headers, 'x-ratelimit-reset-tokens'));
            const resetReqs = parseResetSeconds(readHeader(error.headers, 'x-ratelimit-reset-requests'));
            const headerSeconds = retryHeader ?? resetTokens ?? resetReqs;
            const seconds = headerSeconds && headerSeconds > 0 ? Math.min(headerSeconds, 86400) : error.status === 429 ? 60 : 3600;
            await AiProviderState.updateOne(
              { _id: id },
              { $set: { until: new Date(Date.now() + seconds * 1000), expiresAt: new Date(Date.now() + 2 * 86400000) } },
              { upsert: true }
            );
            // Do not hammer the same organization's shared limit with other keys.
            if (error.status === 429) {
              shouldRollback = false;
              await AiProviderState.updateOne(
                { _id: 'cooldown:model' },
                { $set: { until: new Date(Date.now() + seconds * 1000), expiresAt: new Date(Date.now() + 2 * 86400000) } },
                { upsert: true }
              );
              throw aiError('AI is cooling down. Calculated results are still available.', 429, 'AI_COOLDOWN', seconds);
            }
            continue;
          }
          console.error('[AI] Upstream completion failed', { purpose, status: error?.status || 502 });
          throw aiError('AI could not complete this request. Calculated results are still available.', 502, 'AI_UPSTREAM_ERROR');
        }
      }
      throw aiError('AI keys are cooling down or need attention. Calculated results are still available.', 429, 'AI_KEYS_UNAVAILABLE');
    } finally {
      if (shouldRollback) {
        await releaseReservation(bucketIds, 1, reserved);
      }
    }
  }

  static async status() {
    const now = Date.now();
    const day = Math.floor(now / 86400000);
    const minute = Math.floor(now / 60000);
    const keys = groqApiKeys();
    const keyIds = keys.map(key => `key:${fingerprint(key)}`);
    const [dayDoc, minDoc, emailDayDoc, cooldownDoc, usageDoc, keyDocs] = await Promise.all([
      AiProviderState.findById(`day:${day}`).lean(),
      AiProviderState.findById(`minute:${minute}`).lean(),
      AiProviderState.findById(`email:day:${day}`).lean(),
      AiProviderState.findById('cooldown:model').lean(),
      AiProviderState.findById('usage:last').lean(),
      keyIds.length ? AiProviderState.find({ _id: { $in: keyIds } }).lean() : Promise.resolve([])
    ]);
    const dailyCalls = dayDoc?.calls || 0;
    const dailyReservedTokens = dayDoc?.tokens || 0;
    const minuteCalls = minDoc?.calls || 0;
    const minuteReservedTokens = minDoc?.tokens || 0;
    const coolingKeys = keys.filter(k => keyDocs.some(d => d._id === `key:${fingerprint(k)}` && d.until && d.until.getTime() > now)).length;
    const cooldownRetryAfter = cooldownDoc?.until && cooldownDoc.until.getTime() > now
      ? Math.max(1, Math.ceil((cooldownDoc.until.getTime() - now) / 1000))
      : 0;
    return {
      limits: AI_LIMITS,
      dailyCalls,
      dailyReservedTokens,
      dailyRemainingCalls: Math.max(0, AI_LIMITS.dailyCalls - dailyCalls),
      dailyRemainingTokens: Math.max(0, AI_LIMITS.dailyTokens - dailyReservedTokens),
      minuteCalls,
      minuteReservedTokens,
      minuteRemainingCalls: Math.max(0, AI_LIMITS.minuteCalls - minuteCalls),
      minuteRemainingTokens: Math.max(0, AI_LIMITS.minuteTokens - minuteReservedTokens),
      emailDailyCalls: emailDayDoc?.calls || 0,
      emailDailyReservedTokens: emailDayDoc?.tokens || 0,
      keyCount: keys.length,
      activeKeyCount: Math.max(0, keys.length - coolingKeys),
      coolingKeyCount: coolingKeys,
      cooldownUntil: cooldownRetryAfter > 0 ? cooldownDoc?.until : null,
      cooldownRetryAfter,
      lastUsage: usageDoc ? {
        inputTokens: usageDoc.inputTokens,
        outputTokens: usageDoc.outputTokens,
        remainingTokens: usageDoc.remainingTokens,
        remainingRequests: usageDoc.remainingRequests,
        limitTokens: usageDoc.limitTokens,
        limitRequests: usageDoc.limitRequests,
        updatedAt: usageDoc.updatedAt
      } : null,
      readOnlyConfigured: Boolean(process.env.MONGODB_READONLY_URI)
    };
  }
}
