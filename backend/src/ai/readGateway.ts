import { Db, ObjectId } from 'mongodb';
import { aiReadDatabase } from './readConnection';
import { aiError, escapeRegex, PAGE_SIZE, SkillRequest, validateRequest } from './contract';

export const paise = { $toLong: { $round: [{ $multiply: [{ $convert: { input: '$parsedJson.detectedAmount', to: 'decimal', onError: 0, onNull: 0 } }, 100] }, 0] } };
const options = { maxTimeMS: 3000 };
export class ReadGateway {
  constructor(private database: () => Promise<Db> = aiReadDatabase) {}
  async categories() {
    const db = await this.database();
    const rows = await db.collection('categories').find({}, { ...options, projection: { name: 1 } }).sort({ name: 1 }).limit(1001).toArray();
    if (rows.length > 1000) throw aiError('Category catalog exceeds the compact dispatcher limit. Narrow the catalog before using this skill.');
    return rows;
  }
  async execute(input: SkillRequest) {
    const request = validateRequest(input); const db = await this.database();
    const match: Record<string, any> = { receivedAt: { $gte: new Date(request.range.start), $lt: new Date(request.range.end) } };
    if (request.direction !== 'BOTH') match['parsedJson.transactionDirection'] = request.direction === 'DEBIT' ? { $ne: 'CREDIT' } : 'CREDIT';
    if (request.mode) match['parsedJson.paymentMode'] = request.mode === 'UPI' ? { $nin: ['CASH', 'CARD', 'FRIEND_PAID'] } : request.mode === 'ONLINE' ? { $nin: ['CASH', 'FRIEND_PAID'] } : request.mode;
    if (request.category) {
      const category = await db.collection('categories').findOne({ name: new RegExp(`^${escapeRegex(request.category)}$`, 'i') }, { ...options, projection: { _id: 1 } });
      if (!category) throw aiError('Category not found. Use its name from Settings.');
      match.categoryId = category._id;
    }
    if (request.term) {
      const regex = new RegExp(escapeRegex(request.term), 'i');
      match.$or = [{ sender: regex }, { subject: regex }, { 'parsedJson.merchantName': regex }, { 'parsedJson.notes': regex }, { rawTextBody: regex }];
    }
    if (request.skill === 'rules') {
      const query = request.category ? { categoryId: match.categoryId } : {};
      const count = await db.collection('rules').countDocuments(query, options);
      const records = await db.collection('rules').aggregate([
        { $match: query }, { $sort: { priority: -1, _id: 1 } }, { $skip: (request.page - 1) * PAGE_SIZE }, { $limit: PAGE_SIZE },
        { $lookup: { from: 'categories', localField: 'categoryId', foreignField: '_id', as: 'category' } },
        { $project: { _id: 0, category: { $arrayElemAt: ['$category.name', 0] }, conditions: 1, priority: 1 } }
      ], options).toArray();
      return { kind: 'rules', records, count, page: request.page, pageSize: PAGE_SIZE };
    }
    if (request.skill === 'spending' || request.skill === 'compare' || request.skill === 'insights') {
      const [rows, categoryRows, largestRows] = await Promise.all([db.collection('emails').aggregate([
        { $match: match }, { $addFields: { amount: paise, flow: { $cond: [{ $eq: ['$parsedJson.transactionDirection', 'CREDIT'] }, 'CREDIT', 'DEBIT'] },
          payment: { $cond: [{ $in: ['$parsedJson.paymentMode', ['CASH', 'CARD', 'FRIEND_PAID']] }, '$parsedJson.paymentMode', 'UPI'] } } },
        { $group: { _id: { flow: '$flow', mode: '$payment' }, amount: { $sum: '$amount' }, count: { $sum: 1 } } }
      ], options).toArray(), db.collection('emails').aggregate([
        { $match: { ...match, 'parsedJson.transactionDirection': { $ne: 'CREDIT' } } }, { $addFields: { amount: paise } },
        { $group: { _id: '$categoryId', amount: { $sum: '$amount' }, count: { $sum: 1 } } }, { $sort: { amount: -1 } }, { $limit: 5 },
        { $lookup: { from: 'categories', localField: '_id', foreignField: '_id', as: 'category' } },
        { $project: { _id: 0, name: { $ifNull: [{ $arrayElemAt: ['$category.name', 0] }, 'Unassigned'] }, amount: 1, count: 1 } }
      ], options).toArray(),
      request.skill === 'spending' && request.direction !== 'CREDIT' && request.view !== 'modes'
        ? db.collection('emails').find(
            { ...match, 'parsedJson.transactionDirection': { $ne: 'CREDIT' } },
            { ...options, projection: { 'parsedJson.merchantName': 1, subject: 1, 'parsedJson.detectedAmount': 1 } }
          ).sort({ 'parsedJson.detectedAmount': -1 }).limit(1).toArray()
        : Promise.resolve([])]);
      const amount = (flow: string, mode?: string) => rows.filter(row => row._id.flow === flow && (!mode || row._id.mode === mode)).reduce((sum, row) => sum + Number(row.amount), 0);
      const largest = largestRows[0];
      return { kind: 'summary', period: request.range, category: request.category, mode: request.mode,
        debitPaise: amount('DEBIT'), creditPaise: amount('CREDIT'), count: rows.reduce((sum, row) => sum + row.count, 0),
        debitCount: rows.filter(row => row._id.flow === 'DEBIT').reduce((sum, row) => sum + row.count, 0), creditCount: rows.filter(row => row._id.flow === 'CREDIT').reduce((sum, row) => sum + row.count, 0),
        modes: ['CASH', 'UPI', 'CARD', 'FRIEND_PAID'].map(mode => ({ mode, debitPaise: amount('DEBIT', mode), creditPaise: amount('CREDIT', mode) })),
        topCategories: categoryRows.map(row => ({ name: row.name, debitPaise: Number(row.amount), count: row.count })),
        ...(largest ? { largestDebit: { title: String(largest.parsedJson?.merchantName || largest.subject || 'Unknown').slice(0, 60), paise: Math.round(Number(largest.parsedJson?.detectedAmount || 0) * 100) } } : {}) };
    }
    if (request.skill === 'review') match.$and = [{ $or: [{ needsUserReview: true }, { categoryId: null }, { categorySource: 'UNASSIGNED' }] }];
    const count = await db.collection('emails').countDocuments(match, options);
    const records = await db.collection('emails').aggregate([
      { $match: match }, { $sort: { receivedAt: -1, _id: -1 } }, { $skip: (request.page - 1) * PAGE_SIZE }, { $limit: PAGE_SIZE },
      { $lookup: { from: 'categories', localField: 'categoryId', foreignField: '_id', as: 'category' } },
      { $project: { _id: 1, title: { $substrCP: [{ $ifNull: ['$parsedJson.merchantName', '$subject'] }, 0, 100] }, amount: paise,
        direction: { $ifNull: ['$parsedJson.transactionDirection', 'DEBIT'] }, date: '$receivedAt', mode: { $ifNull: ['$parsedJson.paymentMode', 'UPI'] },
        category: { $arrayElemAt: ['$category.name', 0] }, notes: { $substrCP: [{ $ifNull: ['$parsedJson.notes', ''] }, 0, 100] } } }
    ], options).toArray();
    return { kind: request.skill, records, count, page: request.page, pageSize: PAGE_SIZE, period: request.range };
  }
  async watchData(now = new Date(), from = new Date(now.getTime() - 26 * 3600000), excludedIds: string[] = []) {
    const db = await this.database(); const today = new Date(new Date(now.getTime() + 330 * 60000).toISOString().slice(0, 10) + 'T00:00:00+05:30');
    const recent = await db.collection('emails').find({ processedAt: { $gte: from, $lte: now }, _id: { $nin: excludedIds.filter(id => /^[a-f0-9]{24}$/i.test(id)).map(id => new ObjectId(id)) }, 'parsedJson.transactionDirection': { $ne: 'CREDIT' } }, {
      ...options, projection: { processedAt: 1, receivedAt: 1, categoryId: 1, subject: 1, 'parsedJson.detectedAmount': 1, 'parsedJson.merchantName': 1 }
    }).sort({ processedAt: 1, _id: 1 }).limit(201).toArray();
    const baseline = await db.collection('emails').aggregate([
      { $match: { _id: { $nin: recent.map(row => row._id) }, receivedAt: { $gte: new Date(today.getTime() - 90 * 86400000), $lt: today }, 'parsedJson.transactionDirection': { $ne: 'CREDIT' } } },
      { $group: { _id: null, average: { $avg: paise }, count: { $sum: 1 } } }
    ], options).toArray();
    const growth = await db.collection('emails').aggregate([
      { $match: { receivedAt: { $gte: new Date(today.getTime() - 13 * 86400000), $lte: now }, 'parsedJson.transactionDirection': { $ne: 'CREDIT' } } },
      { $group: { _id: { category: '$categoryId', current: { $gte: ['$receivedAt', new Date(today.getTime() - 6 * 86400000)] } }, amount: { $sum: paise }, count: { $sum: 1 } } }
    ], options).toArray();
    return { recent: recent.slice(0, 200), truncated: recent.length > 200, average: Number(baseline[0]?.average || 0), baselineCount: baseline[0]?.count || 0, growth, categories: await this.categories(),
      windowKey: today.toISOString(), coveredThrough: recent.length > 200 ? new Date(recent[199].processedAt) : now };
  }
  async getLedgerContext(now = new Date()): Promise<string> {
    try {
      const db = await this.database();
      const shifted = new Date(now.getTime() + 330 * 60000);
      const start = new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), 1) - 330 * 60000);
      const match = { receivedAt: { $gte: start, $lte: now } };
      const [totals, topCats, maxTx, reviewCount] = await Promise.all([
        db.collection('emails').aggregate([
          { $match: match },
          { $group: { _id: { flow: { $cond: [{ $eq: ['$parsedJson.transactionDirection', 'CREDIT'] }, 'CREDIT', 'DEBIT'] } }, amount: { $sum: paise }, count: { $sum: 1 } } }
        ], options).toArray(),
        db.collection('emails').aggregate([
          { $match: { ...match, 'parsedJson.transactionDirection': { $ne: 'CREDIT' } } },
          { $group: { _id: '$categoryId', amount: { $sum: paise } } },
          { $sort: { amount: -1 } },
          { $limit: 3 },
          { $lookup: { from: 'categories', localField: '_id', foreignField: '_id', as: 'cat' } },
          { $project: { name: { $arrayElemAt: ['$cat.name', 0] }, amount: 1 } }
        ], options).toArray(),
        db.collection('emails').find(
          { ...match, 'parsedJson.transactionDirection': { $ne: 'CREDIT' } },
          { ...options, projection: { 'parsedJson.detectedAmount': 1, 'parsedJson.merchantName': 1, subject: 1 } }
        ).sort({ 'parsedJson.detectedAmount': -1 }).limit(1).toArray(),
        db.collection('emails').countDocuments(
          { $or: [{ needsUserReview: true }, { categoryId: null }, { categorySource: 'UNASSIGNED' }] },
          options
        )
      ]);
      let debitPaise = 0, creditPaise = 0, debitCount = 0, creditCount = 0;
      for (const t of totals) {
        if (t._id?.flow === 'CREDIT') {
          creditPaise += Number(t.amount) || 0;
          creditCount += Number(t.count) || 0;
        } else {
          debitPaise += Number(t.amount) || 0;
          debitCount += Number(t.count) || 0;
        }
      }
      const debitInr = Math.round(debitPaise / 100);
      const creditInr = Math.round(creditPaise / 100);
      const net = creditInr - debitInr;
      let prevStr = '';
      if (debitCount === 0 && creditCount === 0) {
        const prevStart = new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth() - 1, 1) - 330 * 60000);
        const prevTotals = await db.collection('emails').aggregate([
          { $match: { receivedAt: { $gte: prevStart, $lt: start } } },
          { $group: { _id: { flow: { $cond: [{ $eq: ['$parsedJson.transactionDirection', 'CREDIT'] }, 'CREDIT', 'DEBIT'] } }, amount: { $sum: paise }, count: { $sum: 1 } } }
        ], options).toArray();
        const prevDebit = Math.round(prevTotals.filter(t => t._id?.flow !== 'CREDIT').reduce((s, t) => s + (Number(t.amount) || 0), 0) / 100);
        const prevCredit = Math.round(prevTotals.filter(t => t._id?.flow === 'CREDIT').reduce((s, t) => s + (Number(t.amount) || 0), 0) / 100);
        if (prevDebit > 0 || prevCredit > 0) prevStr = ` Last month: Debits INR ${prevDebit}, Credits INR ${prevCredit}.`;
      }
      const topStr = topCats.map((c: any) => `${c.name || 'Unassigned'}: INR ${Math.round((Number(c.amount) || 0) / 100)}`).join(', ');
      const maxStr = maxTx[0] ? `Top debit: ${String(maxTx[0].parsedJson?.merchantName || maxTx[0].subject || '').slice(0, 30)} (INR ${Math.round(maxTx[0].parsedJson?.detectedAmount || 0)})` : '';
      const reviewStr = reviewCount > 0 ? `Unreviewed: ${reviewCount}` : '';
      return `This month: Debits INR ${debitInr} (${debitCount} tx), Credits INR ${creditInr} (${creditCount} tx), Net ${net >= 0 ? '+' : '-'}INR ${Math.abs(net)}.${prevStr}${topStr ? ` Top: ${topStr}.` : ''}${maxStr ? ` ${maxStr}.` : ''}${reviewStr ? ` ${reviewStr}.` : ''}`;
    } catch {
      return '';
    }
  }
}
