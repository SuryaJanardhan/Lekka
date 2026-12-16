import { aiError, escapeRegex, SkillId, skillIds, SkillRequest } from './contract';
import { parsePeriods, stripPeriods } from './periods';

export function chooseSkill(message: string): SkillId | undefined {
  const explicit = /(?:^|\s)@([a-z]+)\b/i.exec(message);
  if (explicit) {
    if (!skillIds.includes(explicit[1].toLowerCase() as SkillId)) throw aiError('Unknown skill. Choose @spending, @compare, @search, @review, @rules, @insights or @watch.');
    return explicit[1].toLowerCase() as SkillId;
  }
  if (/\b(compare|versus|vs\.?|difference|more than|less than|higher than|lower than)\b/i.test(message)) return 'compare';
  if (/\b(watch|unusual|duplicate|anomal|suspicious)/i.test(message)) return 'watch';
  if (/\b(insight|insights|decision|decisions|where did|main debits?|holding amount|financial habits?|improve|recommend|biggest|highest|most spent|where is my money|saving|savings|budget|net flow|net balance|balance|financial overview|financial summary|spending overview|spending summary|spending habits|finances? overview|finances? summary)\b/i.test(message)) return 'insights';
  if (/\b(review|uncategorized|uncategorised|pending|needs attention|attention)\b/i.test(message)) return 'review';
  if (/\b(rule|rules|categorization|categorisation)/i.test(message)) return 'rules';
  if (/\b(find|search|look for|list|any payments?|were there any|show.*(?:transactions?|payments?|receipts?|orders?|expenses?)|payments? (?:to|from|at|for)|transactions? (?:to|from|at|for|with)|history of)\b/i.test(message) || (!/\bhow\s+much\b/i.test(message) && /\b(?:did i pay|have i paid)\b/i.test(message))) return 'search';
  if (/\b(spend|spending|spent|expenses?|paid|pay|total|cash|upi|income|credit|credits|debit|debits|cost)\b/i.test(message)) return 'spending';
  return undefined;
}

export function buildRequest(skill: SkillId, message: string, categories: string[], now = new Date()): SkillRequest {
  const text = message.replace(/(?:^|\s)@[a-z]+\b/gi, ' ').replace(/^(?:and|what about|same|instead)\s+/i, '').trim();
  if (text.length > 240) throw aiError('Keep the skill question under 240 characters so its context stays small.');
  if (['spending', 'compare'].includes(skill) && /\b(balance|bank balance)\b/i.test(text)) throw aiError('Lekka tracks transactions, not your bank balance. Use @insights for recorded net flow and spending decisions.');
  const category = categories.slice().sort((a, b) => b.length - a.length).find(name => new RegExp(`(?:^|\\W)${escapeRegex(name)}(?:$|\\W)`, 'i').test(text));
  const explicitSkill = /(?:^|\s)@[a-z]+\b/i.test(message);
  if (explicitSkill && category && categories.some(name => name !== category && new RegExp(`(?:^|\\W)${escapeRegex(name)}(?:$|\\W)`, 'i').test(text.replace(new RegExp(escapeRegex(category), 'i'), '')))) throw aiError('Choose one category per question so the result is unambiguous.');
  if (/\bcategory\s*[:=]/i.test(text) && !category) throw aiError('Category not found. Use its exact name from Settings.');
  let term: string | undefined;
  const quoted = /["\u201c]([^"\u201d]{1,80})["\u201d]/.exec(text)?.[1];
  if (quoted) {
    term = quoted.trim();
  } else if (['spending', 'compare'].includes(skill) && !category) {
    const isExplicit = /(?:^|\s)@spending\b/i.test(message);
    const nonMerchants = /^(?:me|us|them|this|that|these|those|month|week|year|today|yesterday|quarter|cash|online|upi|card|friend|paid|credit|credits|debit|debits|income|spending|spend|spent|expense|expenses|overview|summary|breakdown|all|everything|details|insights?|stats|statistics|food|travel|shopping|entertainment|bills?|utilities|groceries|health|medical|balance|total|totals|average|general|any|recent|current|money|finances?)$/i;
    const cleanText = stripPeriods(text).replace(/\b(?:last|this|next)\s+(?:month|week|year|quarter|day)\b/gi, '').replace(/[?!.,;:]+$/g, '').trim();
    const targetMatch = /\b(?:on|at|for|to|from)\s+([a-zA-Z0-9&'._-]+(?:\s+[a-zA-Z0-9&'._-]+){0,2})/i.exec(cleanText);
    const prefixMatch = /^([a-zA-Z0-9&'._-]+)\s+(?:spending|spend|spent|expenses?|charges?|purchases?|orders?|rides?|total)\b/i.exec(cleanText);

    if (targetMatch) {
      let candidate = targetMatch[1].trim().replace(/[?!.,;:]+$/, '');
      const parts = candidate.split(/\s+/);
      while (parts.length > 1 && /^(?:and|or|in|with|by|of|this|last|today|yesterday|page|the|a|an|my)$/i.test(parts[parts.length - 1])) {
        parts.pop();
      }
      candidate = parts.join(' ');
      if (!nonMerchants.test(candidate)) {
        term = candidate;
      }
    } else if (prefixMatch && !nonMerchants.test(prefixMatch[1].trim())) {
      term = prefixMatch[1].trim().replace(/[?!.,;:]+$/, '');
    } else if (isExplicit) {
      const stripped = stripPeriods(text).replace(/\b(?:spending|spend|spent|debits?|credits?|income|cash|online|upi|card|friend|paid)\b/gi, '').trim();
      if (stripped && !nonMerchants.test(stripped)) {
        throw aiError('I could not identify that category or filter. Use its exact name from Settings, or @search for a merchant.');
      }
    }
  }
  const scope = (category ? text.replace(new RegExp(escapeRegex(category), 'i'), ' ') : text).replace(/["\u201c][^"\u201d]*["\u201d]/g, '');
  const directionText = scope.replace(/credit\s+card/gi, 'card');
  const credit = /\b(credits?|income|received|refunds?)\b/i.test(directionText), debit = /\b(debits?|spend|spending|spent)\b/i.test(directionText);
  const periods = parsePeriods(scope, skill === 'compare', now);
  const mode = /\bfriend[ -]paid\b/i.test(scope) ? 'FRIEND_PAID' : /\bcash\b/i.test(scope) ? 'CASH' : /\bupi\b/i.test(scope) ? 'UPI' : /\bcard\b/i.test(scope) ? 'CARD' : /\bonline\b/i.test(scope) ? 'ONLINE' : undefined;
  if (skill === 'search') {
    const explicit = /(?:^|\s)@search\b/i.test(message);
    let extracted = quoted || stripPeriods(text.replace(/\bpage\s+\d+\b/gi, ''))
      .replace(/[?!.,;:]+$/g, '')
      .replace(/\b(?:debits?|credits?|income)\b/gi, '')
      .replace(/^(?:did\s+i\s+pay|have\s+i\s+paid|were\s+there\s+any|any|list|get|check|find|search(?:\s+for)?|show(?:\s+me)?|look\s+for)\s+/i, '')
      .replace(/^(?:the|my|all|recent|latest)\s+/i, '')
      .replace(/^(?:transactions?|payments?|receipts?|orders?|expenses?)\s*(?:(?:to|from|at|for|with)\s+)?/i, '')
      .replace(/\s+(?:transactions?|payments?|receipts?|orders?|expenses?)$/i, '')
      .replace(/^(?:to|from|at|for|with)\s+/i, '')
      .trim();
    if (!explicit && /^(?:the|my|all|recent|latest)?\s*$/i.test(extracted)) extracted = '';
    term = extracted || undefined;
    if (term && term.length > 80) throw aiError('Use a shorter merchant or search phrase.');
  }
  const page = Number(/\bpage\s+(\d+)\b/i.exec(text)?.[1] || 1);
  return { skill, range: periods[0], previous: periods[1], category, mode, term, page,
    direction: skill === 'insights' ? 'BOTH' : credit && debit ? 'BOTH' : credit ? 'CREDIT' : debit ? 'DEBIT' : ['search', 'review'].includes(skill) ? 'BOTH' : 'DEBIT',
    ...(skill === 'insights' ? { view: 'overview' as const } : {}) };
}
