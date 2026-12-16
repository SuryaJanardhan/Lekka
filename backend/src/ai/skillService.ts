import { ReadGateway } from './readGateway';
import { buildRequest, chooseSkill } from './router';
import { formatSkillReply, inr } from './formatReply';
import { detectWatchFindings } from './watchDetection';
import { AiProvider, inputUpperBound } from './provider';
import { aiError, escapeRegex, SkillRequest, validateRequest } from './contract';
import { hasPeriod } from './periods';

const gateway = new ReadGateway();

function describeAiDeferral(error: any, kind: 'observations' | 'explanation'): string {
  const label = kind === 'observations' ? 'AI observations' : 'AI explanation';
  const suffix = kind === 'observations' ? '' : '; these are calculated ledger results.';
  const code = error?.code as string | undefined;
  const status = error?.status as number | undefined;
  const retry = typeof error?.retryAfter === 'number' && error.retryAfter > 0 ? ` (retry in ~${error.retryAfter}s)` : '';
  if (status === 413 || code === 'AI_INPUT_TOO_LARGE') {
    return `${label} skipped because the prompt exceeded the compact token limit${suffix}`;
  }
  if (code === 'AI_BUDGET_DAILY') {
    return `${label} deferred by the daily free-tier token/request budget${retry}${suffix}`;
  }
  if (code === 'AI_BUDGET_MINUTE') {
    return `${label} deferred by the per-minute rate/token budget${retry}${suffix}`;
  }
  if (code === 'AI_COOLDOWN' || code === 'AI_KEYS_UNAVAILABLE' || status === 429) {
    return `${label} paused while the model provider cools down${retry}${suffix}`;
  }
  if (status === 503 || code === 'AI_NOT_CONFIGURED') {
    return `${label} unavailable until Groq is configured${suffix}`;
  }
  return `${label} temporarily unavailable due to an upstream provider error${suffix}`;
}

function compactEvidence(result: any): string {
  if (!result || result.kind !== 'summary') return '';
  const parts: string[] = [];
  const debitCount = Number(result.debitCount ?? result.count ?? 0);
  const debitPaise = Number(result.debitPaise || 0);
  if (debitCount > 0 && debitPaise > 0) {
    parts.push(`Avg debit: ${inr(Math.round(debitPaise / debitCount))}`);
  }
  if (result.largestDebit?.paise > 0) {
    parts.push(`Largest: ${result.largestDebit.title} (${inr(result.largestDebit.paise)})`);
  }
  return parts.join(', ');
}

function compactFactsForModel(result: any, request: SkillRequest, reply: string): string {
  if (!result || result.kind !== 'summary') return reply.slice(0, 320);
  const parts = [
    `${result.period?.label || request.range.label}${request.category ? `/${request.category}` : ''}${request.term ? `/"${request.term}"` : ''}`,
    `Debits ${inr(Number(result.debitPaise || 0))} (${result.debitCount ?? result.count ?? 0} tx)`,
    `Credits ${inr(Number(result.creditPaise || 0))}`
  ];
  if (request.view === 'overview') {
    const net = Number(result.creditPaise || 0) - Number(result.debitPaise || 0);
    parts.push(`Net ${net >= 0 ? '+' : '-'}${inr(Math.abs(net))}`);
    const top = (result.topCategories || []).slice(0, 4).map((r: any) => `${r.name} ${inr(r.debitPaise)}`).join(', ');
    if (top) parts.push(`Top: ${top}`);
  }
  const ev = compactEvidence(result);
  if (ev) parts.push(ev);
  return parts.join(' | ').slice(0, 360);
}

function conversationalMessages(message: string, history: Array<{ role: string; content: string }>, summaryContext = '') {
  const boundedContext = summaryContext ? summaryContext.slice(0, 280) : '';
  const system = `You are Lekka, a concise personal finance assistant. Answer in 1-3 direct sentences using only these verified ledger facts: ${boundedContext || 'No current ledger facts'}. Quote exact INR figures. Never invent data or tell the user to run commands.`;
  const recent = history.filter(row => ['user', 'assistant'].includes(row.role) && row.content !== message)
    .slice(-2).map(row => ({ role: row.role, content: row.content.slice(0, 120) }));
  const messages: any[] = [{ role: 'system', content: system }, ...recent, { role: 'user', content: message }];
  while (recent.length && (inputUpperBound(messages) > 780 || JSON.stringify(messages).length >= 750)) {
    recent.shift();
    messages.splice(1, 1);
  }
  if (inputUpperBound(messages) > 780 || JSON.stringify(messages).length >= 750) {
    messages[0] = { role: 'system', content: `You are Lekka. Facts: ${boundedContext.slice(0, 140)}. Answer in 1-2 sentences directly.` };
  }
  return messages;
}

function isContextualExplanation(message: string) {
  return /^(?:why\s+(?:is|are|did|does|was|were|that|this|it)\b|how\s+(?:did|does|is|are|much|come)\b|explain\s+(?:that|this|it|the result|why)\b|tell me more\b|more details\b|what does that mean\b)/i.test(message.trim());
}

export class SkillService {
  static async respond(message: string, history: Array<{ role: string; content: string }> = [], context?: SkillRequest) {
    if (message.length > 240) throw aiError('Keep the question under 240 characters for the small AI budget.');
    const selected = chooseSkill(message);
    const explicitSkill = /(?:^|\s)@[a-z]+\b/i.test(message);
    const modeText = message.replace(/["\u201c][^"\u201d]*["\u201d]/g, '');
    const modeComparison = (!selected || ['spending', 'compare'].includes(selected)) && /\bcash\b/i.test(modeText) && /\bonline\b/i.test(modeText);
    let skill = modeComparison ? 'spending' as const : selected;
    const previousRequest = context ? validateRequest(context) : undefined;
    const contextualExplanation = Boolean(!explicitSkill && previousRequest && isContextualExplanation(message));
    if (contextualExplanation && previousRequest) skill = previousRequest.skill;
    const prior = history.filter(row => row.role === 'user' && row.content !== message).at(-1);
    const followup = !explicitSkill && /^(?:(?:and |what about |same |instead )|(?:next )?page\s*\d*\s*$|\d{1,3}$|(?:last|this) (?:month|week|year)\s*[?!.]*$)/i.test(message);
    const priorSkill = prior ? chooseSkill(prior.content) : undefined;
    if (!skill && followup) skill = previousRequest?.skill || priorSkill;
    if (!skill && /^(?:hi|hello|hey|help|what can (?:you|u) do)[!.?\s]*$/i.test(message)) return { reply: 'I can calculate spending and credits, compare periods, search transactions, show reviews and rules, provide AI-based @insights, and run the scheduled @watch agent.', toolUsed: null, aiCalls: 0 };
    let prefetchedCategories: any[] | undefined;
    if (!skill) {
      try {
        prefetchedCategories = await gateway.categories();
        const matchedCat = prefetchedCategories.find(c => new RegExp(`(?:^|\\W)${escapeRegex(String(c.name))}(?:$|\\W)`, 'i').test(message));
        if (matchedCat) skill = 'spending';
      } catch { /* Read-only DB optional for general chat */ }
    }
    if (!skill) {
      const summaryContext = await gateway.getLedgerContext();
      const messages = conversationalMessages(message, history, summaryContext);
      const response = await AiProvider.complete({ model: 'qwen/qwen3.8-27b', messages, temperature: 0.1, ...{ reasoning_effort: 'none' } });
      return { reply: response.choices[0]?.message?.content || 'Please ask about your spending, categories, or search transactions.', aiCalls: 1 };
    }
    if (skill === 'watch') {
      const data = await gateway.watchData(); const findings = detectWatchFindings(data);
      const facts = findings.map(row => row.message).join('\n');
      const coverage = data.truncated ? 'Checked 200 newly processed debit records; additional records were not inspected.' : `Checked ${data.recent.length} newly processed debit records. No records were changed.`;
      if (!findings.length) return { reply: `${coverage}\nNo matching spending-watch flags. This is a limited heuristic check, not a fraud guarantee.`, toolUsed: 'watch', aiCalls: 0 };
      let explanation = '';
      const messages: any[] = [{ role: 'system', content: 'Explain these spending flags briefly. They are possibilities, not proof. Do not invent facts, recalculate totals or recommend automatic changes.' }, { role: 'user', content: facts }];
      if (inputUpperBound(messages) <= 800) {
        try { const response = await AiProvider.complete({ model: 'qwen/qwen3.8-27b', messages, temperature: 0, ...{ reasoning_effort: 'none' } }, 'watch'); explanation = response.choices[0]?.message?.content || ''; }
        catch (error: any) { console.error('[AI] Watch explanation deferred', { status: error?.status, code: error?.code, retryAfter: error?.retryAfter }); }
      }
      return { reply: `${coverage}\n${facts}${explanation ? `\n\n${explanation}` : ''}`, toolUsed: 'watch', aiCalls: explanation ? 1 : 0 };
    }
    const categories = prefetchedCategories ?? await gateway.categories();
    let request = contextualExplanation && previousRequest
      ? previousRequest
      : buildRequest(skill, message, categories.map(row => String(row.name)));
    if (modeComparison) request = { ...request, mode: undefined, view: 'modes' };
    if (followup && (previousRequest?.skill === skill || (prior && priorSkill === skill))) {
      const old = previousRequest?.skill === skill ? previousRequest : buildRequest(skill, prior!.content, categories.map(row => String(row.name)));
      if (/^(?:next )?page/i.test(message) || /^\d+$/.test(message)) request = { ...old, page: /next page/i.test(message) ? old.page + 1 : /^\d+$/.test(message) ? Number(message) : request.page };
      else request = { ...request, range: hasPeriod(message) ? request.range : old.range, previous: hasPeriod(message) ? request.previous : old.previous,
        category: request.category || old.category, mode: request.mode || old.mode, view: request.view || old.view, term: request.term || old.term, direction: /\b(credit|debit|income|spend)/i.test(message) ? request.direction : old.direction };
    }
    let result: any, previous: any;
    if (skill === 'compare') {
      previous = await gateway.execute({ ...request, range: request.range });
      result = await gateway.execute({ ...request, range: request.previous! });
    } else result = await gateway.execute(request);
    const reply = formatSkillReply(result, request, previous);
    if (skill === 'insights') {
      const facts = compactFactsForModel(result, request, reply);
      const messages: any[] = [{ role: 'system', content: 'Concise spending coach. Use only supplied facts. Explain top debit areas in <=3 bullets. Net flow is not bank balance. No invented causes.' }, { role: 'user', content: `${message.slice(0, 120)}\n${facts}` }];
      if (inputUpperBound(messages) <= 800) {
        try {
          const response = await AiProvider.complete({ model: 'qwen/qwen3.8-27b', messages, temperature: 0.1, ...{ reasoning_effort: 'none' } });
          return { reply: `${reply}\n\nAI observations:\n${response.choices[0]?.message?.content || ''}`, toolUsed: skill, aiCalls: 1, context: request };
        } catch (error: any) {
          console.error('[AI] Insights deferred', { toolUsed: skill, status: error?.status, code: error?.code, retryAfter: error?.retryAfter });
          return { reply: `${reply}\n\n${describeAiDeferral(error, 'observations')}`, toolUsed: skill, aiCalls: 0, context: request };
        }
      }
      return { reply: `${reply}\n\n${describeAiDeferral({ status: 413, code: 'AI_INPUT_TOO_LARGE' }, 'observations')}`, toolUsed: skill, aiCalls: 0, context: request };
    }
    if (contextualExplanation || /\b(explain|why|how|insight)\b/i.test(message)) {
      const facts = compactFactsForModel(result, request, reply);
      const messages: any[] = [{ role: 'system', content: 'Explain only these verified ledger facts in 1-3 plain sentences. Quote exact INR amounts. Never invent causes or advice.' }, { role: 'user', content: `${message.slice(0, 120)}\n${facts}` }];
      if (inputUpperBound(messages) <= 800) {
        try {
          const response = await AiProvider.complete({ model: 'qwen/qwen3.8-27b', messages, temperature: 0, ...{ reasoning_effort: 'none' } });
          return { reply: reply + '\n\n' + (response.choices[0]?.message?.content || ''), toolUsed: skill, aiCalls: 1, context: request };
        } catch (error: any) {
          console.error('[AI] Explanation deferred', { toolUsed: skill, status: error?.status, code: error?.code, retryAfter: error?.retryAfter });
          return { reply: `${reply}\n${describeAiDeferral(error, 'explanation')}`, toolUsed: skill, aiCalls: 0, context: request };
        }
      }
      return { reply: `${reply}\n${describeAiDeferral({ status: 413, code: 'AI_INPUT_TOO_LARGE' }, 'explanation')}`, toolUsed: skill, aiCalls: 0, context: request };
    }
    return { reply, toolUsed: skill, aiCalls: 0, context: request };
  }
}
