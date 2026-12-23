import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import {
  BarChart3,
  History,
  Bell,
  Bot,
  ChevronRight,
  Check,
  ListFilter,
  Plus,
  RefreshCw,
  Search,
  Settings,
  SlidersHorizontal,
  Tag,
  Trash2,
  Wallet,
  X
} from 'lucide-react';
import {
  AndroidBiometryStrength,
  BiometricAuth,
  BiometryError,
  BiometryErrorType
} from '@aparajita/capacitor-biometric-auth';
import { LocalNotifications } from '@capacitor/local-notifications';
import { ApiClient } from './api';
import { Category, DashboardStats, EmailRecord, NotificationItem, Rule, DataSnapshot } from './types';
import { amountOf, money, moneyExact, shortDate, shortDateTime, timeAgo, directionOf, modeOf, newestFirst } from './format';
import { LockScreen } from './LockScreen';
import { ChatMessage, Conversation, loadConversations, saveConversations, newConversationId } from './chatHistory';
import { startRemotePush, stopRemotePush } from './remotePush';
import { CategorySettings } from './CategorySettings';
import { CategoryPicker } from './CategoryPicker';
import { SnapshotCache, SyncMetadata } from './cacheStore';
import { DataSync } from './dataSync';
import { categorySpendForIstDay, categorySpendForIstRange, currentWeekDaysForIst, istMonth, ledgerBreakdownForIstMonth, ledgerMonthOptions } from './spendMap';
import { RulesPanel } from './RulesPanel';
import { Dropdown } from './Dropdown';
import { CategorySelect } from './CategorySelect';
import { SpendingSummary } from './SpendingSummary';
import { receiptPreview } from './receiptPreview';
import { ChatComposer } from './ChatComposer';
import { AiReference } from './AiReference';
import { ReportsPanel } from './ReportsPanel';
import { Outbox } from './outbox';
import { OutboxStore } from './outboxStore';
import { projectOutbox } from './outboxProjection';
import { entityId, LocalOperation, OperationKind } from './outboxTypes';
import { OutboxPanel } from './OutboxPanel';
import { initializePinCredential, replacePin, verifyPin } from './pinSecurity';

type Tab = 'today' | 'ledger' | 'add' | 'review' | 'insights' | 'rules' | 'settings' | 'ai';
type PaymentMode = 'CASH' | 'FRIEND_PAID' | 'UPI' | 'CARD';

const apiSecret = import.meta.env.VITE_LEKKA_API_SECRET || '';
const backendUrl = (import.meta.env.VITE_BACKEND_URL || import.meta.env.VITE_API_URL || '').trim().replace(/\/+$/, '');
const notificationChannelId = 'lekka_alerts';
let notificationChannelReady = false;
const defaultCategory: Category = {
  _id: 'all',
  name: 'All',
  slug: 'all',
  colorCode: '#0f766e',
  createdSource: 'SYSTEM'
};

function requiresReview(entry: EmailRecord) {
  return entry.needsUserReview || !entry.categoryId || entry.categorySource === 'UNASSIGNED';
}

export function App() {
  const [isUnlocked, setIsUnlocked] = useState(false);
  const [pin, setPin] = useState('');
  const [pinMood, setPinMood] = useState<'idle' | 'success' | 'error'>('idle');
  const [pinReady, setPinReady] = useState(false);
  const pinFailures = useRef(0);
  const pinBlockedUntil = useRef(0);
  const [biometricEnabled, setBiometricEnabled] = useState(() => localStorage.getItem('lekka_biometric_enabled') === 'true');
  const autoBiometricAttempted = useRef(false);
  const biometricBusy = useRef(false);
  const [remotePushEnabled, setRemotePushEnabled] = useState(() => localStorage.getItem('lekka_remote_push_enabled') !== 'false');
  const [remotePushStatus, setRemotePushStatus] = useState('Not connected');
  const [tab, setTab] = useState<Tab>('today');
  const [connection, setConnection] = useState<'checking' | 'online' | 'offline' | 'cached'>('checking');
  const [lastSyncedAt, setLastSyncedAt] = useState('');
  const dataSyncRef = useRef<DataSync | null>(null);
  const pushRefreshTimer = useRef<ReturnType<typeof setTimeout>>();
  const [toast, setToastValue] = useState('');
  const toastTimer = useRef<ReturnType<typeof setTimeout>>();
  const setToast = useCallback((message: string) => {
    clearTimeout(toastTimer.current);
    setToastValue(message);
    if (message) toastTimer.current = setTimeout(() => setToastValue(''), 3000);
  }, []);
  useEffect(() => () => clearTimeout(toastTimer.current), []);
  useEffect(() => {
    void initializePinCredential().then(() => setPinReady(true)).catch(() => setToast('Secure PIN storage is unavailable'));
  }, [setToast]);
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [securityOpen, setSecurityOpen] = useState(false);
  const [savingManual, setSavingManual] = useState(false);
  const manualWriteBusy = useRef(false);
  const [statsDirection, setStatsDirection] = useState<'DEBIT' | 'CREDIT'>('DEBIT');
  const [statsView, setStatsView] = useState<'live' | 'reports'>('live');
  const [statsMonth, setStatsMonth] = useState(() => istMonth(new Date()));

  const [entries, setEntries] = useState<EmailRecord[]>([]);
  const [confirmedEntries, setConfirmedEntries] = useState<EmailRecord[]>([]);
  const [pendingOperations, setPendingOperations] = useState<LocalOperation[]>([]);
  const operationsRef = useRef<LocalOperation[]>([]);
  const confirmedSnapshot = useRef<DataSnapshot | null>(null);
  const [categories, setCategories] = useState<Category[]>([defaultCategory]);
  const [analytics, setAnalytics] = useState<DashboardStats | null>(null);
  const [rules, setRules] = useState<Rule[]>([]);
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [clearingNotifications, setClearingNotifications] = useState(false);
  const [notificationExit, setNotificationExit] = useState(false);
  const [selectedEntry, setSelectedEntry] = useState<EmailRecord | null>(null);
  const [search, setSearch] = useState('');
  const searchInput = useRef<HTMLInputElement>(null);
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [chatInput, setChatInput] = useState('');
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [conversationId, setConversationId] = useState<string>(() => newConversationId());
  const [chatHistoryReady, setChatHistoryReady] = useState(false);
  const [chatHistoryOpen, setChatHistoryOpen] = useState(false);
  const chatMessages = conversations.find((item) => item.id === conversationId)?.messages || [];
  const chatLog = useRef<HTMLDivElement>(null);
  const chatComposer = useRef<HTMLTextAreaElement>(null);
  const [viewportHeight, setViewportHeight] = useState(() => window.visualViewport?.height || window.innerHeight);
  const [chatLoading, setChatLoading] = useState(false);
  useEffect(() => {
    const viewport = window.visualViewport;
    const resize = () => setViewportHeight(viewport?.height || window.innerHeight);
    viewport?.addEventListener('resize', resize);
    window.addEventListener('resize', resize);
    return () => {
      viewport?.removeEventListener('resize', resize);
      window.removeEventListener('resize', resize);
    };
  }, []);
  useEffect(() => {
    if (!isUnlocked || chatHistoryReady) return;
    void loadConversations().then(rows => {
      setConversations(rows);
      if (rows[0]) setConversationId(rows[0].id);
      setChatHistoryReady(true);
    }).catch(() => { setChatHistoryReady(true); setToast('Encrypted chat history could not be opened'); });
  }, [isUnlocked, chatHistoryReady, setToast]);
  useEffect(() => {
    if (!chatHistoryReady) return;
    void saveConversations(conversations).catch(() => setToast('Chat history could not be saved. Device storage may be full.'));
  }, [conversations, chatHistoryReady, setToast]);
  useEffect(() => {
    if (chatLog.current) chatLog.current.scrollTop = chatLog.current.scrollHeight;
  }, [conversations, chatLoading, viewportHeight, tab]);
  useEffect(() => {
    if (!chatComposer.current) return;
    chatComposer.current.style.height = 'auto';
    chatComposer.current.style.height = `${Math.min(chatComposer.current.scrollHeight, 120)}px`;
  }, [chatInput, tab]);
  const [debugLogs, setDebugLogs] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem('lekka_debug_logs') || '[]');
    } catch {
      return [];
    }
  });

  const [manual, setManual] = useState({
    title: '',
    amount: '',
    paymentMode: 'UPI' as PaymentMode,
    transactionDirection: 'DEBIT' as 'DEBIT' | 'CREDIT',
    friendName: '',
    categoryId: '',
    date: new Date().toISOString().slice(0, 10),
    notes: ''
  });


  const [pinForm, setPinForm] = useState({ current: '', next: '', confirm: '' });

  const api = useMemo(() => new ApiClient({ baseUrl: backendUrl, apiSecret, onDataWrite: () => dataSyncRef.current?.invalidate() }), []);
  const dataSync = useMemo(() => new DataSync(api, new SnapshotCache(`${backendUrl}:flows-v2`), new SyncMetadata(`lekka-sync-v2:${backendUrl}`)), [api]);
  dataSyncRef.current = dataSync;

  const logEvent = (label: string, detail = '') => {
    const line = `${new Date().toISOString()} ${label}${detail ? `: ${detail}` : ''}`;
    setDebugLogs((prev) => {
      const next = [line, ...prev].slice(0, 80);
      localStorage.setItem('lekka_debug_logs', JSON.stringify(next));
      return next;
    });
  };

  const ensureLocalNotifications = async () => {
    if (!Capacitor.isNativePlatform()) return false;

    if (!notificationChannelReady) {
      await LocalNotifications.createChannel({
        id: notificationChannelId,
        name: 'Lekka alerts',
        description: 'Sync, review, and expense confirmations',
        importance: 4,
        visibility: 1,
        vibration: true,
        lights: true,
        lightColor: '#14B8A6'
      });
      notificationChannelReady = true;
    }

    let permissions = await LocalNotifications.checkPermissions();
    if (permissions.display !== 'granted') {
      permissions = await LocalNotifications.requestPermissions();
    }

    if (permissions.display !== 'granted') {
      throw new Error('Android notification permission is not granted');
    }

    return true;
  };

  const sendDeviceNotification = async (title: string, message: string) => {
    try {
      if (await ensureLocalNotifications()) {
        await LocalNotifications.schedule({
          notifications: [{
            title,
            body: message,
            id: Date.now() % 2147483647,
            channelId: notificationChannelId,
            smallIcon: 'ic_stat_lekka',
            iconColor: '#14B8A6',
            autoCancel: true
          }]
        });
        return;
      }

      if ('Notification' in window) {
        if (Notification.permission === 'default') await Notification.requestPermission();
        if (Notification.permission === 'granted') new Notification(title, { body: message });
      }
    } catch (error: any) {
      setToast(error.message || 'Notification failed');
    }
  };

  const showToast = async (message: string, title = 'Lekka', notify = false) => {
    setToast(message);
    if (notify) await sendDeviceNotification(title, message);
  };

  const applySnapshot = (snapshot: DataSnapshot) => {
    confirmedSnapshot.current = snapshot;
    setConfirmedEntries(snapshot.entries);
    snapshot = projectOutbox(snapshot, operationsRef.current);
    setCategories([defaultCategory, ...snapshot.categories]);
    setEntries(snapshot.entries);
    setAnalytics(snapshot.analytics);
    setRules(snapshot.rules);
    setNotifications(snapshot.notifications);
    setSelectedEntry(previous => previous ? snapshot.entries.find(entry => entry._id === previous._id) || null : null);
    setLastSyncedAt(snapshot.generatedAt);
    setManual((prev) => ({ ...prev, categoryId: snapshot.categories.some(c => c._id === prev.categoryId) ? prev.categoryId : snapshot.categories[0]?._id || '' }));
  };

  const outbox: Outbox = useMemo(() => new Outbox(new OutboxStore(backendUrl), api, operations => {
    operationsRef.current = operations;
    setPendingOperations(operations);
    if (confirmedSnapshot.current) applySnapshot(confirmedSnapshot.current);
  }, async () => {
    dataSync.invalidate();
    const result = await dataSync.synchronize(true);
    applySnapshot(result.snapshot);
    if (result.persisted) await outbox.reconcile(result.snapshot.revision);
  }, message => logEvent('pending sync', message)), [api, dataSync]);

  const queueChange = async (kind: OperationKind, targetId: string, payload: Record<string, any>, base?: any) => {
    await outbox.enqueue(kind, targetId, payload, base);
    setToast('Saved on device. Pending sync.');
  };

  const refresh = async (force = true, quiet = false): Promise<boolean> => {
    setLoading(true);
    try {
      if (force) dataSync.invalidate();
      const result = await dataSync.synchronize(force);
      applySnapshot(result.snapshot);
      if (result.persisted) await outbox.reconcile(result.snapshot.revision);
      setConnection(result.network ? 'online' : 'cached');
      if (!result.persisted) showToast('Server data loaded; local cache could not be saved');
      logEvent(result.network ? 'server sync ok' : 'saved data loaded', `${result.snapshot.entries.length} entries`);
      return result.persisted;
    } catch (error: any) {
      logEvent('refresh failed', error.message || 'unknown');
      setConnection('offline');
      if (!quiet) showToast(error.message || 'Refresh failed; saved data kept');
      return false;
    } finally {
      setLoading(false);
    }
  };

  const afterWrite = async (message: string, title = 'Lekka', notify = false) => {
    const refreshed = await refresh(true, true);
    showToast(refreshed ? message : `${message} on server; refresh pending`, title, notify);
  };

  useEffect(() => {
    logEvent('app backend url', api.getBaseUrl() || '<empty>');
  }, []);

  useEffect(() => {
    if (!isUnlocked) return;
    let active = true;
    void dataSync.hydrate().then(async snapshot => {
      if (!active) return;
      if (snapshot) {
        applySnapshot(snapshot);
        if (dataSync.isPersisted(snapshot.revision)) await outbox.reconcile(snapshot.revision);
        setConnection('cached');
      }
      void refresh(false);
    });
    const resume = () => { if (document.visibilityState === 'visible') void refresh(false, true); };
    document.addEventListener('visibilitychange', resume);
    return () => { active = false; document.removeEventListener('visibilitychange', resume); };
  }, [isUnlocked, dataSync]);

  useEffect(() => () => clearTimeout(pushRefreshTimer.current), []);

  useEffect(() => {
    if (!isUnlocked) return;
    void outbox.start().catch(error => showToast(error.message || 'Could not read pending changes'));
    const resume = () => { if (document.visibilityState === 'visible') void outbox.retryNow(); };
    window.addEventListener('online', resume);
    document.addEventListener('visibilitychange', resume);
    return () => { outbox.stop(); window.removeEventListener('online', resume); document.removeEventListener('visibilitychange', resume); };
  }, [isUnlocked, outbox]);

  useEffect(() => {
    if (!isUnlocked || !remotePushEnabled) return;
    return startRemotePush(api, {
      status: setRemotePushStatus,
      received: (title, key) => {
        logEvent('remote notification received', title);
        if (!dataSync.invalidate(key)) return;
        clearTimeout(pushRefreshTimer.current);
        pushRefreshTimer.current = setTimeout(() => { void refresh(false, true); }, 3000);
      },
      opened: (screen, key) => {
        setTab(screen === 'insights' ? 'insights' : screen === 'ledger' ? 'ledger' : screen === 'settings' ? 'settings' : 'review');
        clearTimeout(pushRefreshTimer.current);
        dataSync.invalidate(key);
        void refresh(false);
      },
      error: (detail) => logEvent('remote push', detail)
    });
  }, [isUnlocked, remotePushEnabled]);

  const setRemotePushPreference = async (enabled: boolean) => {
    try {
      if (!enabled) await stopRemotePush(api);
      localStorage.setItem('lekka_remote_push_enabled', String(enabled));
      setRemotePushEnabled(enabled);
      setRemotePushStatus(enabled ? 'Connecting' : 'Disabled');
    } catch (error: any) { setToast(error.message || 'Could not update notifications'); }
  };

  const totals = useMemo(() => {
    const monthTotal = analytics?.summary.totalFinancialAmount || 0;
    const cash = analytics?.paymentModeBreakdown?.find((item) => item.mode === 'CASH')?.totalAmount || 0;
    const friend = analytics?.paymentModeBreakdown?.find((item) => item.mode === 'FRIEND_PAID')?.totalAmount || 0;
    const pending = entries.filter(requiresReview).length;
    return { monthTotal, cash, friend, online: monthTotal - cash - friend, pending };
  }, [analytics, entries]);

  const periodTotals = useMemo(() => {
    const now = new Date();
    const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const startWeek = new Date(now);
    startWeek.setDate(now.getDate() - 6);
    startWeek.setHours(0, 0, 0, 0);
    const startMonth = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    const startQuarter = new Date(now.getFullYear(), Math.floor(now.getMonth() / 3) * 3, 1).getTime();
    const startYear = new Date(now.getFullYear(), 0, 1).getTime();
    const sumFrom = (start: number) => confirmedEntries.reduce((sum, entry) => {
      if (directionOf(entry) === 'CREDIT') return sum;
      const date = new Date(entry.receivedAt).getTime();
      return date >= start ? sum + amountOf(entry) : sum;
    }, 0);
    return {
      today: sumFrom(startToday),
      week: sumFrom(startWeek.getTime()),
      month: sumFrom(startMonth),
      quarter: sumFrom(startQuarter),
      year: sumFrom(startYear)
    };
  }, [confirmedEntries]);

  const weekInfo = useMemo(() => currentWeekDaysForIst(confirmedEntries), [confirmedEntries]);
  const [selectedDayKey, setSelectedDayKey] = useState<string>('auto');

  const activeDayKey = useMemo(() => {
    if (selectedDayKey !== 'auto') return selectedDayKey;
    const today = weekInfo.days.find(d => d.isToday);
    if (today && today.totalSpend > 0) return today.key;
    return 'week';
  }, [selectedDayKey, weekInfo]);

  const activeSpend = useMemo(() => {
    if (activeDayKey === 'week') {
      const categories = categorySpendForIstRange(confirmedEntries, weekInfo.startDay, weekInfo.endDay);
      return {
        total: weekInfo.weekTotal,
        categories,
        title: "This week's spend map",
        periodLabel: 'this week'
      };
    }
    const dayItem = weekInfo.days.find(d => d.key === activeDayKey);
    const categories = categorySpendForIstDay(confirmedEntries, activeDayKey);
    const total = categories.reduce((sum, row) => sum + row.value, 0);
    const dayLabel = dayItem?.isToday ? 'Today' : (dayItem?.formattedDate || activeDayKey);
    return {
      total,
      categories,
      title: `${dayLabel}'s spend map`,
      periodLabel: dayItem?.isToday ? 'today' : dayLabel
    };
  }, [activeDayKey, weekInfo, confirmedEntries]);

  const statsMonths = useMemo(() => ledgerMonthOptions(confirmedEntries), [confirmedEntries]);
  const statsMonthOptions = useMemo(() => statsMonths.map(month => ({
    value: month,
    label: new Date(`${month}-01T12:00:00+05:30`).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })
  })), [statsMonths]);
  const selectedStatsMonthLabel = statsMonthOptions.find(option => option.value === statsMonth)?.label || statsMonth;
  const selectedMonthBreakdown = useMemo(() => ledgerBreakdownForIstMonth(
    confirmedEntries,
    statsMonth,
    statsDirection,
    categories.filter(category => category._id !== 'all')
  ), [confirmedEntries, statsMonth, statsDirection, categories]);

  const orderedEntries = newestFirst(entries);
  const filteredEntries = orderedEntries.filter((entry) => {
    const matchesSearch = search.trim()
      ? `${entry.sender} ${entry.subject} ${entry.rawTextBody}`.toLowerCase().includes(search.toLowerCase())
      : true;
    const matchesCategory = categoryFilter === 'all' || entry.categoryId?._id === categoryFilter;
    return matchesSearch && matchesCategory;
  });

  const reviewEntries = orderedEntries.filter(requiresReview);

  const unlockWithPin = async (value: string) => {
    if (!pinReady) return showToast('Secure PIN is still loading');
    const remaining = pinBlockedUntil.current - Date.now();
    if (remaining > 0) { setPin(''); return showToast(`Try again in ${Math.ceil(remaining / 1000)} seconds`); }
    if (await verifyPin(value)) {
      pinFailures.current = 0;
      setPinMood('success');
      setTimeout(() => {
        setIsUnlocked(true);
        setPin('');
        setPinMood('idle');
      }, 320);
      showToast('Unlocked');
      return;
    }
    pinFailures.current += 1;
    if (pinFailures.current >= 3) pinBlockedUntil.current = Date.now() + Math.min(30_000, 1000 * 2 ** (pinFailures.current - 3));
    setPinMood('error');
    setToast('Wrong PIN');
    setTimeout(() => {
      setPin('');
      setPinMood('idle');
    }, 520);
  };

  const enterPin = (key: string) => {
    if (pinMood !== 'idle') return;
    const next = `${pin}${key}`;
    setPin(next);
    if (next.length === 4) void unlockWithPin(next);
  };

  const biometricUnlock = async () => {
    if (!biometricEnabled) {
      showToast('Enable biometrics in Settings after unlocking once');
      return;
    }
    if (biometricBusy.current) return;
    biometricBusy.current = true;
    try {
      const check = await BiometricAuth.checkBiometry();
      if (!check.isAvailable) {
        showToast(check.reason || 'No enrolled biometric is available for this app');
        return;
      }

      await BiometricAuth.authenticate({
        reason: 'Use your fingerprint or face to unlock Lekka',
        cancelTitle: 'Cancel',
        allowDeviceCredential: false,
        androidTitle: 'Unlock Lekka',
        androidSubtitle: 'Authenticate with biometrics',
        androidConfirmationRequired: false,
        androidBiometryStrength: AndroidBiometryStrength.weak
      });
      setPinMood('success');
      setTimeout(() => {
        setIsUnlocked(true);
        setPin('');
        setPinMood('idle');
      }, 320);
      showToast('Biometric unlock successful');
    } catch (error) {
      if (error instanceof BiometryError && error.code === BiometryErrorType.userCancel) return;
      showToast(error instanceof Error ? error.message : 'Biometric unlock failed');
    } finally { biometricBusy.current = false; }
  };

  useEffect(() => {
    if (isUnlocked || !biometricEnabled || autoBiometricAttempted.current || !Capacitor.isNativePlatform()) return;
    autoBiometricAttempted.current = true;
    void biometricUnlock();
  }, [isUnlocked, biometricEnabled]);

  const verifyBiometricForSettings = async () => {
    if (!Capacitor.isNativePlatform()) {
      showToast('Biometric tests only run inside the Android app');
      return false;
    }

    try {
      const check = await BiometricAuth.checkBiometry();
      if (!check.isAvailable) {
        showToast(check.reason || 'No enrolled biometric is available');
        return false;
      }

      await BiometricAuth.authenticate({
        reason: 'Confirm biometrics for Lekka',
        cancelTitle: 'Cancel',
        allowDeviceCredential: false,
        androidTitle: 'Confirm Lekka biometrics',
        androidSubtitle: 'Use enrolled biometric only',
        androidConfirmationRequired: false,
        androidBiometryStrength: AndroidBiometryStrength.weak
      });

      showToast('Biometric verification worked');
      return true;
    } catch (error) {
      if (error instanceof BiometryError && error.code === BiometryErrorType.userCancel) return false;
      showToast(error instanceof Error ? error.message : 'Biometric verification failed');
      return false;
    }
  };

  const setBiometricPreference = async (enabled: boolean) => {
    if (enabled) {
      const verified = await verifyBiometricForSettings();
      if (!verified) return;
    }

    setBiometricEnabled(enabled);
    localStorage.setItem('lekka_biometric_enabled', String(enabled));
    showToast(enabled ? 'Biometric unlock enabled' : 'Biometric unlock disabled');
  };

  const sync = async () => {
    setSyncing(true);
    try {
      const result = await api.syncGmail();
      logEvent('gmail ingestion scheduled', result.runId);
      showToast(result.resumed ? 'Existing Gmail recovery resumed safely' : 'Gmail recovery queued; updates will arrive in the background');
    } catch (error: any) {
      logEvent('gmail ingestion failed', error.message || 'unknown');
      showToast(error.message || 'Gmail sync failed');
    } finally {
      setSyncing(false);
    }
  };

  const saveManual = async (event: React.FormEvent) => {
    event.preventDefault();
    if (manualWriteBusy.current) return;
    manualWriteBusy.current = true;
    setSavingManual(true);
    try {
      await queueChange('entry.create', entityId(), {
        title: manual.title,
        amount: Number(manual.amount),
        paymentMode: manual.paymentMode,
        transactionDirection: manual.transactionDirection,
        friendName: manual.paymentMode === 'FRIEND_PAID' ? manual.friendName : '',
        categoryId: manual.categoryId,
        date: manual.date,
        notes: manual.notes
      });
      setManual((prev) => ({ ...prev, title: '', amount: '', friendName: '', notes: '' }));
      setTab('today');
    } catch (error: any) {
      showToast(error.message || 'Could not save expense');
    } finally { manualWriteBusy.current = false; setSavingManual(false); }
  };

  const reassign = async (entry: EmailRecord, categoryId: string) => {
    try {
      await queueChange('entry.category', entry._id, { categoryId, createAutoRule: true }, entry);
      setSelectedEntry(null);
    } catch (error: any) {
      showToast(error.message || 'Category update failed');
    }
  };

  const createCategory = async (name: string) => {
    const category: Category = { _id: entityId(), name: name.trim(), slug: name.trim().toLowerCase(), colorCode: '#0f766e', createdSource: 'USER' };
    await queueChange('category.create', category._id, { name: category.name, colorCode: category.colorCode });
    return category;
  };

  const updateEntry = async (entry: EmailRecord, payload: Record<string, any>) => {
    try {
      await queueChange('entry.update', entry._id, payload, entry);
      setSelectedEntry(null);
    } catch (error: any) {
      showToast(error.message || 'Transaction update failed');
    }
  };

  const deleteEntry = async (entry: EmailRecord) => {
    try {
      await queueChange('entry.delete', entry._id, {}, entry);
      setSelectedEntry(null);
    } catch (error: any) {
      showToast(error.message || 'Transaction delete failed');
    }
  };


  const saveRule = async (payload: Record<string, unknown>, id?: string) => {
    if (typeof payload.customCategoryName === 'string' && payload.customCategoryName.trim()) {
      const category = await createCategory(payload.customCategoryName);
      payload = { ...payload, categoryId: category._id }; delete payload.customCategoryName;
    }
    await queueChange(id ? 'rule.update' : 'rule.create', id || entityId(), payload, id ? rules.find(row => row._id === id) : undefined);
  };

  const deleteRule = async (id: string) => {
    try {
      await queueChange('rule.delete', id, {}, rules.find(row => row._id === id));
    } catch (error: any) {
      showToast(error.message || 'Rule delete failed');
    }
  };

  const markNotificationReviewed = async (id: string) => {
    try {
      await queueChange('notification.read', id, {});
    } catch (error: any) {
      showToast(error.message || 'Could not mark reviewed');
    }
  };

  const clearNotifications = async () => {
    if (clearingNotifications) return;
    setClearingNotifications(true);
    try {
      await queueChange('notification.clear', entityId(), { before: confirmedSnapshot.current?.generatedAt || new Date().toISOString() });
      setNotificationExit(true);
      await new Promise((resolve) => setTimeout(resolve, 220));
    } catch (error: any) {
      showToast(error.message || 'Could not clear notifications');
    } finally {
      setNotificationExit(false);
      setClearingNotifications(false);
    }
  };

  const exportContext = async () => {
    try {
      const bundle = await api.exportContext();
      const payload = {
        exportedAt: new Date().toISOString(),
        backendUrl,
        bundle
      };
      const json = JSON.stringify(payload, null, 2);
      localStorage.setItem('lekka_llm_context_export', json);
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `lekka_export_${Date.now()}.json`;
      link.click();
      URL.revokeObjectURL(url);
      logEvent('llm export saved', `${json.length} chars`);
      showToast('Export saved locally and downloaded');
    } catch (error: any) {
      logEvent('llm export failed', error.message || 'unknown');
      showToast(error.message || 'Export failed');
    }
  };

  const askAssistant = async () => {
    const message = chatInput.trim();
    if (!message || chatLoading) return;
    if (message.length > 240) { setToast('Keep the question under 240 characters for the small AI budget'); return; }

    const nextHistory: ChatMessage[] = [...chatMessages, { role: 'user', content: message }];
    const requestConversationId = conversationId;
    setConversations((previous) => {
      const existing = previous.find((item) => item.id === requestConversationId);
      return [{ id: requestConversationId, title: existing?.title || message.slice(0, 60), messages: nextHistory, updatedAt: new Date().toISOString(), context: existing?.context }, ...previous.filter((item) => item.id !== requestConversationId)];
    });
    setChatInput('');
    setChatLoading(true);
    const appendReply = (content: string, context?: Record<string, unknown>) => setConversations((previous) => previous.map((item) =>
      item.id === requestConversationId ? { ...item, messages: [...item.messages, { role: 'assistant', content }], updatedAt: new Date().toISOString(), context: context || item.context } : item
    ));

    try {
      const response = await api.sendChatMessage({
        sessionId: requestConversationId,
        message,
        context: conversations.find(item => item.id === requestConversationId)?.context,
        history: nextHistory.slice(-4).map(item => ({ role: item.role, content: item.content.slice(0, 240) }))
      });
      appendReply(response.reply, response.context);
      logEvent('ai ok', response.toolUsed ? `tool ${response.toolUsed}` : 'direct');
    } catch (error: any) {
      logEvent('ai failed', error.message || 'unknown');
      appendReply(error.message || 'AI request failed. Please try again.');
    } finally {
      setChatLoading(false);
    }
  };

  const updatePin = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!/^\d{4}$/.test(pinForm.next)) return showToast('New PIN must be 4 digits');
    if (pinForm.next !== pinForm.confirm) return showToast('PIN confirmation does not match');
    if (!await replacePin(pinForm.current, pinForm.next)) return showToast('Current PIN is wrong');
    setPinForm({ current: '', next: '', confirm: '' });
    showToast('PIN updated');
  };

  if (!isUnlocked) {
    return (
      <LockScreen
        pin={pin}
        mood={pinMood}
        toast={toast}
        onDigit={enterPin}
        onDelete={() => setPin((prev) => prev.slice(0, -1))}
        onBiometric={biometricUnlock}
      />
    );
  }

  return (
    <div
      className={`phone-shell ${isEditing ? 'keyboard-editing' : ''} ${tab === 'ai' ? 'chat-screen-shell' : ''}`}
      style={{ height: `${Math.min(viewportHeight, 920)}px` }}
      onFocusCapture={(event) => {
        if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement) {
          setIsEditing(true);
        }
      }}
      onBlurCapture={() => setTimeout(() => {
        const active = document.activeElement;
        setIsEditing(active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement || active instanceof HTMLSelectElement);
      }, 80)}
    >
      <header className="topbar">
        <div>
          <strong>Lekka</strong>
          <span className={`status-dot ${connection}`}>{connection === 'cached' ? 'Saved data' : connection}</span>
        </div>
        <div className="top-actions">
          <button className="icon-button" disabled={loading} onClick={() => refresh()} title="Refresh"><RefreshCw size={18} className={loading ? 'spin' : ''} /></button>
          <button className="icon-button accent" onClick={() => setTab('ai')} title="Ask AI"><Bot size={19} /></button>
        </div>
      </header>

      {toast && <div className="toast"><span>{toast}</span><button onClick={() => setToast('')}>×</button></div>}
      {pendingOperations.length > 0 && <button className={`sync-banner ${pendingOperations.some(op => op.state === 'BLOCKED') ? 'needs-attention' : ''}`} type="button" onClick={() => setTab('settings')}>
        {pendingOperations.some(op => op.state === 'BLOCKED') ? 'Sync needs attention' : `${pendingOperations.length} pending ${pendingOperations.length === 1 ? 'change' : 'changes'}`}<ChevronRight size={16} />
      </button>}

      <main className={`content ${tab === 'ai' ? 'chat-content' : ''}`}>
        {tab === 'today' && (
          <section className="stack">
            <div className="hero-panel">
              <span>Today</span>
              <strong>{money(periodTotals.today)}</strong>
              <div className="hero-grid">
                <Metric label="Week" value={money(periodTotals.week)} />
                <Metric label="Month" value={money(periodTotals.month)} />
                <Metric label="Pending" value={String(totals.pending)} />
              </div>
            </div>

            <div className="week-strip" role="tablist" aria-label="Select day for spend map">
              <button
                type="button"
                role="tab"
                aria-selected={activeDayKey === 'week'}
                className={`week-strip-chip ${activeDayKey === 'week' ? 'active' : ''}`}
                onClick={() => setSelectedDayKey('week')}
              >
                <span className="strip-label">Week</span>
                <span className="strip-amt">{money(weekInfo.weekTotal)}</span>
              </button>
              <div className="week-strip-divider" />
              <div className="week-days-scroll">
                {weekInfo.days.map(day => (
                  <button
                    key={day.key}
                    type="button"
                    role="tab"
                    aria-selected={activeDayKey === day.key}
                    className={`week-day-chip ${activeDayKey === day.key ? 'active' : ''} ${day.isToday ? 'today' : ''}`}
                    onClick={() => setSelectedDayKey(day.key)}
                  >
                    <span className="day-name">{day.isToday ? 'Today' : day.weekday}</span>
                    <span className="day-num">{day.dayNum}</span>
                    {day.totalSpend > 0 ? (
                      <i className="spend-dot" title={money(day.totalSpend)} />
                    ) : (
                      <i className="spend-dot empty" />
                    )}
                  </button>
                ))}
              </div>
            </div>

            <SpendingSummary compact title={activeSpend.title} periodLabel={activeSpend.periodLabel} total={activeSpend.total} categories={activeSpend.categories} modes={[]} />

            <SectionTitle title="Recent ledger" action="View all" onAction={() => setTab('ledger')} />
            <EntryList entries={orderedEntries.slice(0, 6)} onSelect={setSelectedEntry} empty="No expenses yet" />
          </section>
        )}

        {tab === 'ai' && (
          <section className="ai-conversation">
            <div className="section-title conversation-header">
              <h2>Ask AI</h2>
              <div className="top-actions">
                <button className="icon-button" title="Chat history" aria-label="Chat history" aria-expanded={chatHistoryOpen} onClick={() => setChatHistoryOpen((open) => !open)}><History size={18} /></button>
                <button className="new-chat-button" disabled={chatLoading} onClick={() => { setConversationId(newConversationId()); setChatInput(''); setChatHistoryOpen(false); }}><Plus size={17} />New chat</button>
              </div>
            </div>
            {chatHistoryOpen && <div className="conversation-history">
              {conversations.length === 0 && <p>No saved chats yet</p>}
              {conversations.map((item) => <div key={item.id}>
                <button disabled={chatLoading} className={item.id === conversationId ? 'selected' : ''} onClick={() => { setConversationId(item.id); setChatInput(''); setChatHistoryOpen(false); }}><strong>{item.title}</strong><small>{new Date(item.updatedAt).toLocaleDateString()}</small></button>
                <button disabled={chatLoading} className="icon-button danger" title="Delete conversation" aria-label={`Delete ${item.title}`} onClick={() => { if (!window.confirm('Delete this conversation?')) return; setConversations((previous) => previous.filter((chat) => chat.id !== item.id)); if (item.id === conversationId) setConversationId(newConversationId()); }}><Trash2 size={16} /></button>
              </div>)}
            </div>}
            <div className="chat-log conversation-messages" ref={chatLog} role="log" aria-label="Chat messages">
              {chatMessages.length === 0 ? <div className="conversation-start">
                <h3>Ask about your ledger</h3>
                <div className="conversation-prompts">
                  {['How much did I spend this month?', 'How does this month compare to last month?', 'What needs review?'].map(prompt => (
                    <button key={prompt} disabled={Boolean(chatInput.trim()) || chatLoading} onClick={() => {
                      setChatInput(prompt);
                      chatComposer.current?.focus();
                    }}>{prompt}<ChevronRight size={16} aria-hidden="true" /></button>
                  ))}
                </div>
              </div> : chatMessages.map((message, index) => (
                <AssistantMessage key={`${message.role}-${index}`} message={message} />
              ))}
              {chatLoading && <TypingDots />}
            </div>
            <ChatComposer value={chatInput} onChange={setChatInput} onSend={() => { void askAssistant(); }} busy={chatLoading} inputRef={chatComposer} />
          </section>
        )}

        {tab === 'ledger' && (
          <section className="stack">
            <div className="search-panel">
              <Search size={18} />
              <input ref={searchInput} aria-label="Search ledger" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search merchant, sender, notes" />
              {search && <button className="icon-button search-clear" type="button" title="Clear search" aria-label="Clear search" onClick={() => { setSearch(''); searchInput.current?.focus(); }}><X size={17} /></button>}
            </div>
            <div className="chip-row">
              {categories.map((category) => (
                <button
                  key={category._id}
                  className={categoryFilter === category._id ? 'chip active' : 'chip'}
                  onClick={() => setCategoryFilter(category._id)}
                >
                  {category.name}
                </button>
              ))}
            </div>
            <EntryList entries={filteredEntries} onSelect={setSelectedEntry} empty="No matching expenses" />
          </section>
        )}

        {tab === 'add' && (
          <section className="stack">
            <h2>Add transaction</h2>
            <form className="form-card" onSubmit={saveManual}>
              <div className="mode-grid flow-toggle">{(['DEBIT', 'CREDIT'] as const).map(direction => <button key={direction} type="button" className={manual.transactionDirection === direction ? 'selected' : ''} onClick={() => setManual({ ...manual, transactionDirection: direction })}>{direction === 'DEBIT' ? 'Debit' : 'Credit'}</button>)}</div>
              <label>Amount<input inputMode="decimal" value={manual.amount} onChange={(event) => setManual({ ...manual, amount: event.target.value })} placeholder="0" required /></label>
              <label>Merchant or title<input value={manual.title} onChange={(event) => setManual({ ...manual, title: event.target.value })} placeholder="Tea, grocery, cab" required /></label>
              <div className="mode-grid">
                {(['CASH', 'UPI', 'CARD', 'FRIEND_PAID'] as PaymentMode[]).map((mode) => (
                  <button type="button" key={mode} className={manual.paymentMode === mode ? 'selected' : ''} onClick={() => setManual({ ...manual, paymentMode: mode })}>{mode.replace('_', ' ')}</button>
                ))}
              </div>
              {manual.paymentMode === 'FRIEND_PAID' && (
                <label>Friend name<input value={manual.friendName} onChange={(event) => setManual({ ...manual, friendName: event.target.value })} placeholder="Who paid?" /></label>
              )}
              <label>Category<CategorySelect categories={categories.filter((c) => c._id !== 'all')} label="Category" placeholder="Choose category" value={manual.categoryId} onChange={(value) => setManual({ ...manual, categoryId: value })} /></label>
              <label>Date<input type="date" value={manual.date} onChange={(event) => setManual({ ...manual, date: event.target.value })} /></label>
              <label>Notes<textarea value={manual.notes} onChange={(event) => setManual({ ...manual, notes: event.target.value })} placeholder="Optional" /></label>
              <button className="primary-button" type="submit" disabled={savingManual}>{savingManual ? 'Saving...' : `Save ${manual.transactionDirection === 'CREDIT' ? 'credit' : 'debit'}`}</button>
            </form>
          </section>
        )}

        {tab === 'review' && (
          <section className="stack">
            <SectionTitle title="Review queue" action={`${reviewEntries.length} pending`} />
            <EntryList entries={reviewEntries} onSelect={setSelectedEntry} empty="No pending reviews" />
            <div className="section-title">
              <h2>Notifications</h2>
              <button className="icon-button" type="button" title="Clear all notifications" aria-label="Clear all notifications" disabled={clearingNotifications || notifications.length === 0} onClick={clearNotifications}><X size={18} /></button>
            </div>
            <div className={`notification-list${notificationExit ? ' notification-list-exit' : ''}`}>
              <NotificationList notifications={notifications} onRead={markNotificationReviewed} />
            </div>
          </section>
        )}

        {tab === 'insights' && (
          <section className="stack">
            <div className="mode-grid flow-toggle stats-view-toggle">
              <button type="button" className={statsView === 'live' ? 'selected' : ''} onClick={() => setStatsView('live')}>Live stats</button>
              <button type="button" className={statsView === 'reports' ? 'selected' : ''} onClick={() => setStatsView('reports')}>Reports</button>
            </div>
            {statsView === 'reports' ? <ReportsPanel api={api} /> : <>
              <div className="stat-grid">
                <Metric label="Debits this month" value={money(analytics?.summary.totalFinancialAmount)} />
                <Metric label="Credits this month" value={money(analytics?.summary.totalCredits)} />
                <Metric label="Net flow" value={money(analytics?.summary.netAmount ?? -(analytics?.summary.totalFinancialAmount || 0))} />
                <Metric label="Today" value={money(periodTotals.today)} />
                <Metric label="Week" value={money(periodTotals.week)} />
                <Metric label="Debit entries" value={String(analytics?.summary.debitCount ?? analytics?.summary.totalEmails ?? 0)} />
                <Metric label="Credit entries" value={String(analytics?.summary.creditCount || 0)} />
                <Metric label="Quarter" value={money(periodTotals.quarter)} />
                <Metric label={`Year ${new Date().getFullYear()}`} value={money(periodTotals.year)} />
                <Metric label="Avg debit" value={money(analytics?.summary.averageAmount || 0)} />
                <Metric label="Auto sorted" value={`${analytics?.summary.aiAccuracyPercentage || 100}%`} />
                <Metric label="Entries" value={String(analytics?.summary.totalTransactions ?? analytics?.summary.totalEmails ?? 0)} />
              </div>
              <div className="stats-map-controls">
                <div className="stats-month-picker"><span>Map month</span><Dropdown label="Stats month" value={statsMonth} onValueChange={setStatsMonth} options={statsMonthOptions} /></div>
                <div className="mode-grid flow-toggle">{(['DEBIT', 'CREDIT'] as const).map(direction => <button key={direction} type="button" className={statsDirection === direction ? 'selected' : ''} onClick={() => setStatsDirection(direction)}>{direction === 'DEBIT' ? 'Debits' : 'Credits'}</button>)}</div>
              </div>
              <SpendingSummary
                title={statsDirection === 'CREDIT' ? 'Credit map' : 'Spend map'}
                periodLabel={`in ${selectedStatsMonthLabel}`}
                total={selectedMonthBreakdown.total}
                categories={selectedMonthBreakdown.categories}
                modes={selectedMonthBreakdown.modes}
              />
              <ReportBars title="Daily trend" rows={(analytics?.dailyTrend || []).map((item, index) => ({ label: item.date.slice(8), value: statsDirection === 'CREDIT' ? item.creditAmount || 0 : item.totalAmount, color: ['#14b8a6', '#2563eb', '#f59e0b', '#ef4444'][index % 4] }))} />
              <ReportBars title="Monthly trend" rows={(analytics?.monthlyTrend || []).map((item, index) => ({ label: new Date(Number(item.month.slice(0, 4)), Number(item.month.slice(5, 7)) - 1, 1).toLocaleDateString('en-IN', { month: 'short', year: 'numeric' }), value: statsDirection === 'CREDIT' ? item.creditAmount || 0 : item.totalAmount, color: ['#0f766e', '#2563eb', '#b45309', '#dc2626'][index % 4] }))} />
              <ReportBars title="Yearly trend" rows={(analytics?.yearlyTrend || []).map((item, index) => ({ label: item.year, value: statsDirection === 'CREDIT' ? item.creditAmount || 0 : item.totalAmount, color: ['#2563eb', '#0f766e', '#b45309', '#dc2626'][index % 4] }))} />
            </>}
          </section>
        )}

        {tab === 'rules' && <RulesPanel rules={rules} categories={categories.filter(category => category._id !== 'all')} onSave={saveRule} onDelete={deleteRule} />}

        {tab === 'settings' && (
          <section className="stack">
            <h2>Settings</h2>
            <CategorySettings categories={categories.filter((category) => category._id !== 'all')} onCreate={createCategory} onRename={async (id, name) => {
              await queueChange('category.rename', id, { name }, categories.find(row => row._id === id));
            }} />
            <OutboxPanel operations={pendingOperations} onRetry={() => { void outbox.retryNow(); }} onResolve={async (id, action) => {
              try {
                await outbox.resolve(id, action);
                if (action === 'discard') {
                  const result = await dataSync.recover();
                  applySnapshot(result.snapshot);
                  if (result.persisted) await outbox.reconcile(result.snapshot.revision);
                }
              }
              catch (error: any) { setToast(error.message || 'Could not resolve pending change'); }
            }} />
            <AiReference api={api} onChoose={prefix => {
              setChatInput(previous => prefix + previous.replace(/^@[a-z]+\s*/i, ''));
              setTab('ai'); setTimeout(() => chatComposer.current?.focus(), 80);
            }} />
            <div className="form-card">
              <div className="settings-row">
                <span>Backend</span>
                <strong className={connection}>{connection === 'cached' ? 'Saved data' : connection}</strong>
              </div>
              {lastSyncedAt && <div className="settings-row"><span>Last synced</span><small>{new Date(lastSyncedAt).toLocaleString('en-IN')}</small></div>}
              <div className="settings-row">
                <span>Remote notifications</span>
                <strong>{remotePushEnabled ? remotePushStatus : 'Disabled'}</strong>
              </div>
              <label className="toggle"><span>Spending summaries & review alerts</span><input type="checkbox" checked={remotePushEnabled} onChange={(event) => setRemotePushPreference(event.target.checked)} /></label>
              <label className="toggle"><span>Biometric unlock</span><input type="checkbox" checked={biometricEnabled} onChange={(event) => setBiometricPreference(event.target.checked)} /></label>
              <button className="secondary-button" onClick={exportContext}>Export LLM context</button>
              <button className="secondary-button" type="button" onClick={async () => {
                setLoading(true);
                try {
                  const result = await dataSync.recover();
                  applySnapshot(result.snapshot);
                  if (result.persisted) await outbox.reconcile(result.snapshot.revision);
                  showToast('Fresh server snapshot restored');
                } catch (e: any) {
                  showToast(e.message || 'Recovery failed');
                } finally {
                  setLoading(false);
                }
              }}>Reload full server snapshot</button>
            </div>
            <section className="form-card collapsible">
              <button className="collapse-head" type="button" onClick={sync}>
                <span>{syncing ? 'Ingesting Gmail...' : 'Manual Gmail ingestion'}</span>
                <RefreshCw size={18} className={syncing ? 'spin' : ''} />
              </button>
            </section>
            <section className="form-card collapsible">
              <button className="collapse-head" type="button" onClick={() => setSecurityOpen((open) => !open)}>
                <span>Security PIN</span>
                <ChevronRight size={18} className={securityOpen ? 'open' : ''} />
              </button>
              {securityOpen && (
                <form className="pin-form" onSubmit={updatePin}>
                  <label>Current PIN<input inputMode="numeric" value={pinForm.current} onChange={(event) => setPinForm({ ...pinForm, current: event.target.value })} maxLength={4} /></label>
                  <label>New PIN<input inputMode="numeric" value={pinForm.next} onChange={(event) => setPinForm({ ...pinForm, next: event.target.value })} maxLength={4} /></label>
                  <label>Confirm PIN<input inputMode="numeric" value={pinForm.confirm} onChange={(event) => setPinForm({ ...pinForm, confirm: event.target.value })} maxLength={4} /></label>
                  <button className="primary-button" type="submit">Update PIN</button>
                </form>
              )}
            </section>
            <section className="form-card collapsible">
              <button className="collapse-head" type="button">
                <span>APK logs</span>
                <small>{debugLogs.length}</small>
              </button>
              <div className="log-box">
                {debugLogs.length === 0 ? <span>No logs yet</span> : debugLogs.slice(0, 20).map((line) => <code key={line}>{line}</code>)}
              </div>
              <div className="two-col pad-inline">
                <button className="secondary-button" onClick={() => navigator.clipboard?.writeText(debugLogs.join('\n')).then(() => showToast('Logs copied')).catch(() => showToast('Copy failed'))}>Copy logs</button>
                <button className="secondary-button" onClick={() => { localStorage.removeItem('lekka_debug_logs'); setDebugLogs([]); showToast('Logs cleared'); }}>Clear</button>
              </div>
            </section>
          </section>
        )}
      </main>

      {selectedEntry && (
        <EntrySheet
          entry={selectedEntry}
          categories={categories.filter((category) => category._id !== 'all')}
          onClose={() => setSelectedEntry(null)}
          onReassign={(categoryId) => reassign(selectedEntry, categoryId)}
          onCreateCategory={createCategory}
          onUpdate={(payload) => updateEntry(selectedEntry, payload)}
          onDelete={() => deleteEntry(selectedEntry)}
        />
      )}

      <nav className="bottom-nav">
        <NavButton active={tab === 'today'} icon={<Wallet size={20} />} label="Today" onClick={() => setTab('today')} />
        <NavButton active={tab === 'ledger'} icon={<ListFilter size={20} />} label="Ledger" onClick={() => setTab('ledger')} />
        <NavButton active={tab === 'add'} icon={<Plus size={22} />} label="Add" onClick={() => setTab('add')} />
        <NavButton active={tab === 'review'} icon={<Bell size={20} />} label="Review" badge={reviewEntries.length > 0 || notifications.some((item) => item.type === 'REVIEW' && !item.read)} onClick={() => setTab('review')} />
        <NavButton active={tab === 'insights'} icon={<BarChart3 size={20} />} label="Stats" onClick={() => setTab('insights')} />
        <NavButton active={tab === 'rules'} icon={<SlidersHorizontal size={20} />} label="Rules" onClick={() => setTab('rules')} />
        <NavButton active={tab === 'settings'} icon={<Settings size={20} />} label="Set" onClick={() => setTab('settings')} />
      </nav>
    </div>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return <div className="metric"><span>{label}</span><strong>{value}</strong></div>;
}

function SectionTitle({ title, action, onAction }: { title: string; action?: string; onAction?: () => void }) {
  return <div className="section-title"><h2>{title}</h2>{action && <button onClick={onAction}>{action}<ChevronRight size={16} /></button>}</div>;
}

function AssistantMessage({ message }: { message: ChatMessage }) {
  if (message.role === 'user') return <div className="chat-message user">{message.content}</div>;

  const renderInline = (text: string) => {
    const parts = text.split(/(\*\*[^*]+\*\*)/g);
    return parts.map((part, index) => {
      if (part.startsWith('**') && part.endsWith('**')) {
        return <strong key={index}>{part.slice(2, -2)}</strong>;
      }
      return <React.Fragment key={index}>{part}</React.Fragment>;
    });
  };

  return (
    <div className={`chat-message ${message.role}`}>
      {message.content.trim().split(/\n\s*\n/).map((paragraph, index) => (
        <div className="reply-block" key={index}>
          {paragraph.split(/\n/).map((line, lineIndex) => (
            <p key={lineIndex}>{renderInline(line.trim())}</p>
          ))}
        </div>
      ))}
    </div>
  );
}

function TypingDots() {
  return (
    <div className="chat-message assistant typing" role="status" aria-label="AI is thinking">
      <i />
      <i />
      <i />
    </div>
  );
}

function EntryList({ entries, onSelect, empty }: { entries: EmailRecord[]; onSelect: (entry: EmailRecord) => void; empty: string }) {
  if (entries.length === 0) return <div className="empty-state">{empty}</div>;
  return (
    <div className="list">
      {entries.map((entry) => (
        <article className="entry-row" key={entry._id} onClick={() => onSelect(entry)}>
          <div className="entry-main">
            <strong>{entry.parsedJson?.merchantName || entry.subject}</strong>
            <span>{shortDateTime(entry.receivedAt)}</span>
            <small>{entry.categoryId?.name || 'Unassigned'} · {modeOf(entry)} · {directionOf(entry) === 'CREDIT' ? 'Credit' : 'Debit'}</small>
          </div>
          <div className="entry-side">
            <strong className={directionOf(entry) === 'CREDIT' ? 'amount-credit' : ''}>{directionOf(entry) === 'CREDIT' ? '+' : '-'}{moneyExact(amountOf(entry))}</strong>
            {entry.needsUserReview && <span className="pill warning">Review</span>}
            {entry.syncState && <span className={`pill ${entry.syncState === 'blocked' ? 'sync-blocked' : 'sync-pending'}`}>{entry.syncState === 'blocked' ? 'Needs attention' : entry.pendingDelete ? 'Delete pending' : 'Pending sync'}</span>}
          </div>
        </article>
      ))}
    </div>
  );
}

function NotificationList({ notifications, onRead }: { notifications: NotificationItem[]; onRead: (id: string) => void }) {
  if (notifications.length === 0) return <div className="empty-state">No notifications</div>;
  return (
    <div className="list">
      {notifications.map((item) => (
        <article className="note-row" key={item.id}>
          <Bell size={16} />
          <div><strong>{item.title}</strong><span>{item.message}</span></div>
          <div className="note-actions">
            <small>{timeAgo(item.createdAt)}</small>
            {item.type === 'REVIEW' && !item.read && <button className="icon-button" type="button" title="Mark reviewed" aria-label={`Mark reviewed: ${item.title}`} onClick={() => onRead(item.id)}><Check size={17} /></button>}
          </div>
        </article>
      ))}
    </div>
  );
}

function ReportBars({ title, rows }: { title: string; rows: Array<{ label: string; value: number; color?: string }> }) {
  const max = Math.max(1, ...rows.map((row) => row.value));
  return (
    <section className="report-card">
      <h2>{title}</h2>
      {rows.length === 0 ? <div className="empty-state small">No data yet</div> : rows.map((row) => (
        <div className="bar-row" key={row.label}>
          <div><span>{row.label}</span><strong>{money(row.value)}</strong></div>
          <i><b style={{ width: `${Math.max(4, (row.value / max) * 100)}%`, background: row.color || '#0f766e' }} /></i>
        </div>
      ))}
    </section>
  );
}

function EntrySheet({
  entry,
  categories,
  onClose,
  onReassign,
  onCreateCategory,
  onUpdate,
  onDelete
}: {
  entry: EmailRecord;
  categories: Category[];
  onClose: () => void;
  onReassign: (categoryId: string) => void;
  onCreateCategory: (name: string) => Promise<Category>;
  onUpdate: (payload: Record<string, any>) => void;
  onDelete: () => void;
}) {
  const [categoryId, setCategoryId] = useState(entry.categoryId?._id || '');
  const [editing, setEditing] = useState(false);
  const receiptContext = entry.parsedJson?.isManual ? '' : receiptPreview(entry.rawTextBody || '');
  const [form, setForm] = useState({
    title: entry.parsedJson?.merchantName || entry.subject,
    amount: String(amountOf(entry) || ''),
    paymentMode: modeOf(entry) as PaymentMode,
    transactionDirection: directionOf(entry),
    friendName: entry.parsedJson?.friendName || '',
    date: new Date(entry.receivedAt).toISOString().slice(0, 10),
    notes: entry.parsedJson?.notes || ''
  });

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    onUpdate({ ...form, amount: Number(form.amount), categoryId });
  };

  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <section className="sheet" onClick={(event) => event.stopPropagation()}>
        <div className="sheet-handle" />
        <div className="entry-detail-head">
          <div><span>Amount</span><strong>{moneyExact(amountOf(entry))}</strong></div>
          <button className="icon-button" onClick={onClose}>×</button>
        </div>
        <h2>{entry.parsedJson?.merchantName || entry.subject}</h2>
        {entry.parsedJson?.notes && <p className="transaction-notes">{entry.parsedJson.notes}</p>}
        {entry.syncState && <p className="entry-sync-state">{entry.syncState === 'blocked' ? 'Change needs attention' : entry.pendingDelete ? 'Deletion pending' : 'Pending sync'}</p>}
        {receiptContext && !editing && <section className="receipt-preview" aria-label="Receipt context">
          <h3>Receipt details</h3>
          <p>{receiptContext}</p>
          <span>{entry.sender}</span>
        </section>}
        {!editing ? (
          <>
            <div className="detail-grid">
              <Metric label="Date" value={shortDate(entry.receivedAt)} />
              <Metric label="Mode" value={modeOf(entry)} />
              <Metric label="Direction" value={directionOf(entry) === 'CREDIT' ? 'Credit' : 'Debit'} />
            </div>
            <CategoryPicker categories={categories} value={categoryId} onChange={setCategoryId} onCreate={onCreateCategory} />
            <button className="primary-button" disabled={!categoryId || entry.pendingDelete || entry.syncState === 'blocked'} onClick={() => onReassign(categoryId)}><Tag size={18} /> Save category</button>
            <div className="two-col">
              <button className="secondary-button" disabled={entry.pendingDelete || entry.syncState === 'blocked'} onClick={() => setEditing(true)}>Edit</button>
              <button className="secondary-button danger-text" disabled={entry.pendingDelete || entry.syncState === 'blocked'} onClick={onDelete}><Trash2 size={17} /> Delete</button>
            </div>
          </>
        ) : (
          <form className="pin-form sheet-form" onSubmit={submit}>
            <label>Direction<Dropdown label="Direction" value={form.transactionDirection} onValueChange={value => setForm({ ...form, transactionDirection: value as 'DEBIT' | 'CREDIT' })} options={[{ value: 'DEBIT', label: 'Debit' }, { value: 'CREDIT', label: 'Credit' }]} /></label>
            <label>Amount<input inputMode="decimal" value={form.amount} onChange={(event) => setForm({ ...form, amount: event.target.value })} required /></label>
            <label>Title<input value={form.title} onChange={(event) => setForm({ ...form, title: event.target.value })} required /></label>
            <label>Mode<Dropdown label="Mode" value={form.paymentMode} onValueChange={(value) => setForm({ ...form, paymentMode: value as PaymentMode })} options={(['CASH', 'UPI', 'CARD', 'FRIEND_PAID'] as PaymentMode[]).map(value => ({ value, label: value.replace('_', ' ') }))} /></label>
            {form.paymentMode === 'FRIEND_PAID' && <label>Friend name<input value={form.friendName} onChange={(event) => setForm({ ...form, friendName: event.target.value })} /></label>}
            <CategoryPicker categories={categories} value={categoryId} onChange={setCategoryId} onCreate={onCreateCategory} />
            <label>Date<input type="date" value={form.date} onChange={(event) => setForm({ ...form, date: event.target.value })} /></label>
            <label>Notes<textarea value={form.notes} onChange={(event) => setForm({ ...form, notes: event.target.value })} /></label>
            <button className="primary-button" type="submit" disabled={!categoryId}>Save changes</button>
            <button className="secondary-button" type="button" onClick={() => setEditing(false)}>Cancel</button>
          </form>
        )}
      </section>
    </div>
  );
}

function NavButton({ active, icon, label, onClick, badge }: { active: boolean; icon: React.ReactNode; label: string; onClick: () => void; badge?: boolean }) {
  return <button className={active ? 'active' : ''} onClick={onClick} aria-label={label}><span className="nav-icon">{icon}{badge && <i className="review-dot" aria-label="Pending review actions" />}</span><span>{label}</span></button>;
}
