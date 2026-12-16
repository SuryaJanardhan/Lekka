import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatService } from './chatService';
import { AiProvider } from '../ai/provider';
import { ReadGateway } from '../ai/readGateway';

test('chat routes to bounded read-only skills without sending client snapshots to the provider', async t => {
  let calls = 0;
  t.mock.method(AiProvider, 'complete', async () => { calls++; throw Error('No AI call needed'); });
  t.mock.method(ReadGateway.prototype, 'categories', async () => [{ _id: 'food', name: 'Food' }] as any);
  t.mock.method(ReadGateway.prototype, 'execute', async (request: any) => ({ kind: 'summary', period: request.range, debitPaise: 12500, creditPaise: 0, count: 2 }));
  const response = await ChatService.processChatMessage({ sessionId: 'small', userMessage: '@spending Food this month', clientState: { totals: { month: 999999 }, secret: 'must-not-leak' } });
  assert.match(response.reply, /125.00/); assert.doesNotMatch(response.reply, /999999|must-not-leak/); assert.equal(calls, 0);
});

test('model requests are bounded and never contain the old whole-app context', async t => {
  let captured: any;
  t.mock.method(AiProvider, 'complete', async (request: any) => { captured = request; return { choices: [{ message: { content: 'A short answer.' } }] } as any; });
  const result = await ChatService.processChatMessage({ sessionId: 'general', userMessage: 'Explain compound interest generally', clientState: { recentEntries: [{ secret: 'must-not-leak' }] } });
  assert.equal(result.reply, 'A short answer.');
  assert.doesNotMatch(JSON.stringify(captured), /must-not-leak/);
  assert.ok(JSON.stringify(captured.messages).length < 800);
});

test('general chat receives a short recent conversation window within the shared context budget', async t => {
  let captured: any;
  t.mock.method(AiProvider, 'complete', async (request: any) => { captured = request; return { choices: [{ message: { content: 'That follows from what we discussed.' } }] } as any; });
  await ChatService.processChatMessage({ sessionId: 'talk', userMessage: 'Can you explain that more?', history: [
    { role: 'user', content: 'What does pending mean?' },
    { role: 'assistant', content: 'It is saved locally and awaiting server confirmation.' },
    { role: 'user', content: 'Can you explain that more?' }
  ] });
  assert.ok(captured.messages.some((row: any) => row.content.includes('awaiting server confirmation')));
  assert.ok(JSON.stringify(captured.messages).length < 800);
});

test('general provider failures are errors rather than fake successful replies', async t => {
  t.mock.method(AiProvider, 'complete', async () => { throw Object.assign(new Error('AI rate limit reached'), { status: 429 }); });
  await assert.rejects(() => ChatService.processChatMessage({ sessionId: 'limited', userMessage: 'Tell me something useful' }), /rate limit/);
});

test('a missing read-only credential never falls back to the application write connection', async t => {
  t.mock.method(ReadGateway.prototype, 'categories', async () => { throw Object.assign(new Error('Read-only setup required'), { status: 503 }); });
  await assert.rejects(() => ChatService.processChatMessage({ sessionId: 'setup', userMessage: '@spending this month' }), /Read-only setup/);
});

test('long user messages are rejected before making model requests', async t => {
  let called = false;
  t.mock.method(AiProvider, 'complete', async () => { called = true; throw Error('No'); });
  await assert.rejects(() => ChatService.processChatMessage({ sessionId: 'long', userMessage: 'x'.repeat(241) }), /under 240/);
  assert.equal(called, false);
});

test('persisted filters survive repeated page commands and category-only followups', async t => {
  const queries: any[] = [];
  t.mock.method(ReadGateway.prototype, 'categories', async () => [{ name: 'Food' }, { name: 'Travel' }] as any);
  t.mock.method(ReadGateway.prototype, 'execute', async (request: any) => { queries.push(request); return { kind: 'search', records: [], count: 12, period: request.range }; });
  const first = await ChatService.processChatMessage({ sessionId: 'paging', userMessage: '@search "Shop" last month' });
  const second = await ChatService.processChatMessage({ sessionId: 'paging', userMessage: 'next page', context: first.context });
  const third = await ChatService.processChatMessage({ sessionId: 'paging', userMessage: '3', context: second.context });
  assert.equal(third.context?.page, 3); assert.equal(queries[2].term, 'Shop'); assert.equal(queries[2].range.start, queries[0].range.start);
  const food = await ChatService.processChatMessage({ sessionId: 'filters', userMessage: '@spending Food last month' });
  await ChatService.processChatMessage({ sessionId: 'filters', userMessage: 'and Travel', context: food.context });
  assert.equal(queries.at(-1).category, 'Travel'); assert.equal(queries.at(-1).range.start, food.context?.range.start);
});

test('decision-oriented natural questions use the insights skill and one bounded model call', async t => {
  t.mock.method(ReadGateway.prototype, 'categories', async () => [{ name: 'Food' }, { name: 'Travel' }] as any);
  t.mock.method(ReadGateway.prototype, 'execute', async (request: any) => ({ kind: 'summary', period: request.range, debitPaise: 100000, creditPaise: 25000, count: 6, debitCount: 5, creditCount: 1, modes: [], topCategories: [{ name: 'Food', debitPaise: 60000, count: 3 }, { name: 'Travel', debitPaise: 40000, count: 2 }] }));
  let calls = 0;
  t.mock.method(AiProvider, 'complete', async (request: any) => { calls++; assert.ok(JSON.stringify(request.messages).length < 800); return { choices: [{ message: { content: 'Food is the largest area. Review frequent small purchases.' } }] } as any; });
  const result = await ChatService.processChatMessage({ sessionId: 'insights', userMessage: 'According to debit credit what is my holding amount and where did main debits go this month for better decisions?' });
  assert.equal(result.toolUsed, 'insights'); assert.equal(calls, 1);
  assert.match(result.reply, /This is not your current bank account balance/); assert.match(result.reply, /Food: INR 600\.00/); assert.match(result.reply, /AI observations/);
});

test('why follow-ups reuse the prior ledger filters and explain only freshly calculated facts', async t => {
  const queries: any[] = [];
  t.mock.method(ReadGateway.prototype, 'categories', async () => [{ name: 'Food' }] as any);
  t.mock.method(ReadGateway.prototype, 'execute', async (request: any) => {
    queries.push(request);
    return { kind: 'summary', period: request.range, debitPaise: 60000, creditPaise: 0, count: 5, debitCount: 5, creditCount: 0 };
  });
  const first = await ChatService.processChatMessage({ sessionId: 'why-followup', userMessage: '@spending Food last month' });
  let prompt = '';
  t.mock.method(AiProvider, 'complete', async (request: any) => {
    prompt = JSON.stringify(request.messages);
    return { choices: [{ message: { content: 'Food is higher because the five recorded transactions total INR 600.00.' } }] } as any;
  });
  const followup = await ChatService.processChatMessage({
    sessionId: 'why-followup', userMessage: 'Why is that high?', context: first.context,
    history: [{ role: 'user', content: '@spending Food last month' }, { role: 'assistant', content: first.reply }, { role: 'user', content: 'Why is that high?' }]
  });
  assert.equal(queries.length, 2);
  assert.equal(queries[1].category, 'Food');
  assert.equal(queries[1].range.start, queries[0].range.start);
  assert.equal(followup.toolUsed, 'spending');
  assert.match(followup.reply, /Food is higher/);
  assert.match(prompt, /INR 600\.00/);
  assert.match(prompt, /Avg debit: INR 120\.00/);
});

test('insights and explanation deferrals distinguish rate-limit budgets, cooldowns, and upstream errors', async t => {
  t.mock.method(ReadGateway.prototype, 'categories', async () => [{ name: 'Food' }] as any);
  t.mock.method(ReadGateway.prototype, 'execute', async (request: any) => ({
    kind: 'summary', period: request.range, debitPaise: 50000, creditPaise: 0, count: 2, debitCount: 2, creditCount: 0,
    modes: [], topCategories: [{ name: 'Food', debitPaise: 50000, count: 2 }], largestDebit: { title: 'Cafe', paise: 30000 }
  }));

  t.mock.method(AiProvider, 'complete', async () => { throw Object.assign(new Error('Busy'), { status: 429, code: 'AI_BUDGET_MINUTE', retryAfter: 18 }); });
  const minuteLimited = await ChatService.processChatMessage({ sessionId: 'defer-min', userMessage: '@insights this month' });
  assert.match(minuteLimited.reply, /per-minute rate\/token budget \(retry in ~18s\)/);

  t.mock.method(AiProvider, 'complete', async () => { throw Object.assign(new Error('Cooldown'), { status: 429, code: 'AI_COOLDOWN', retryAfter: 45 }); });
  const cooledDown = await ChatService.processChatMessage({ sessionId: 'defer-cool', userMessage: 'Explain @spending Food this month' });
  assert.match(cooledDown.reply, /provider cools down \(retry in ~45s\)/);
  assert.match(cooledDown.reply, /INR 500\.00/);

  t.mock.method(AiProvider, 'complete', async () => { throw Object.assign(new Error('Upstream'), { status: 502, code: 'AI_UPSTREAM_ERROR' }); });
  const upstreamFailed = await ChatService.processChatMessage({ sessionId: 'defer-502', userMessage: '@insights this month' });
  assert.match(upstreamFailed.reply, /upstream provider error/);
});

test('category-only natural questions auto-route to spending and 5-category insights stay within the 800-byte prompt budget', async t => {
  t.mock.method(ReadGateway.prototype, 'categories', async () => [{ name: 'Food' }, { name: 'Travel' }] as any);
  t.mock.method(ReadGateway.prototype, 'execute', async (request: any) => ({
    kind: 'summary', period: request.range, debitPaise: 120000, creditPaise: 10000, count: 8, debitCount: 7, creditCount: 1,
    modes: [], topCategories: [
      { name: 'Food', debitPaise: 40000, count: 3 },
      { name: 'Travel', debitPaise: 30000, count: 2 },
      { name: 'Shopping', debitPaise: 25000, count: 1 },
      { name: 'Bills', debitPaise: 15000, count: 1 },
      { name: 'Other', debitPaise: 10000, count: 1 }
    ]
  }));
  let calls = 0;
  t.mock.method(AiProvider, 'complete', async (request: any) => {
    calls++;
    assert.ok(Buffer.byteLength(JSON.stringify(request.messages), 'utf8') + 96 <= 800);
    return { choices: [{ message: { content: 'Food and Travel lead spending.' } }] } as any;
  });

  const catRes = await ChatService.processChatMessage({ sessionId: 'cat-auto', userMessage: 'How is Food looking this month?' });
  assert.equal(catRes.toolUsed, 'spending');
  assert.match(catRes.reply, /1,200\.00/);

  const insightsRes = await ChatService.processChatMessage({ sessionId: 'insights-5cat', userMessage: '@insights this month and what should I cut back on?' });
  assert.equal(calls, 2);
  assert.match(insightsRes.reply, /AI observations:\nFood and Travel lead spending\./);
});
