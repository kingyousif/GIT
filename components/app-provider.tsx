'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { seedAppData } from '@/lib/seed';
import { getSettings as readSettings } from '@/lib/queries';
import { initStorageCache } from '@/lib/storage';
import { clearSession, initSession } from '@/lib/auth';
import { AppSettings, Role, UserAccount } from '@/lib/types';
import { LocaleProvider } from '@/hooks/use-locale';
import { LocalFolderProvider } from '@/hooks/use-local-folder';
import { syncCropConfigFromServer } from '@/lib/crop-config';

interface AppContextValue {
  initialized: boolean;
  currentUser: UserAccount | null;
  role: Role | null;
  settings: AppSettings | null;
  dataVersion: number;
  login: (user: UserAccount) => void | Promise<void>;
  logout: () => void;
  refreshData: (options?: { refetch?: boolean }) => Promise<void>;
  refreshSettings: () => Promise<void>;
}

const AppContext = createContext<AppContextValue | undefined>(undefined);

const MIN_FOCUS_SYNC_INTERVAL_MS = 5000;
const PERIODIC_SYNC_INTERVAL_MS = 30000;

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [initialized, setInitialized] = useState(false);
  const [currentUser, setCurrentUser] = useState<UserAccount | null>(null);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [dataVersion, setDataVersion] = useState(0);
  const lastSyncRef = useRef<number>(0);

  useEffect(() => {
    const init = async () => {
      const session = await initSession();
      setCurrentUser(session);
      if (session) {
        await initStorageCache();
        seedAppData();
        setSettings(readSettings());
        lastSyncRef.current = Date.now();
        // Hydrate per-user crop settings from server in background
        void syncCropConfigFromServer(session.id);
      }
      setInitialized(true);
    };
    void init();
  }, []);

  const role = currentUser?.role ?? null;

  const login = useCallback(async (user: UserAccount) => {
    // authenticateUser already set the HTTP-only cookie and localStorage session
    await initStorageCache(true);
    setSettings(readSettings());
    setCurrentUser(user);
    lastSyncRef.current = Date.now();
    setDataVersion((prev) => prev + 1);
    void syncCropConfigFromServer(user.id);
  }, []);

  const logout = useCallback(() => {
    clearSession();
    setCurrentUser(null);
    setDataVersion((prev) => prev + 1);
  }, []);

  const refreshData = useCallback(async (options?: { refetch?: boolean }) => {
    if (options?.refetch !== false) {
      await initStorageCache(true);
      lastSyncRef.current = Date.now();
    }
    setSettings(readSettings());
    setDataVersion((prev) => prev + 1);
  }, []);

  const refreshSettings = useCallback(async () => {
    await initStorageCache(true);
    lastSyncRef.current = Date.now();
    setSettings(readSettings());
    setDataVersion((prev) => prev + 1);
  }, []);

  // Cross-PC freshness: re-sync shared server state on window focus / tab visibility & every 30s
  // so changes made on another PC appear automatically without hard refresh.
  useEffect(() => {
    if (!currentUser) return;

    const triggerBackgroundSync = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastSyncRef.current < MIN_FOCUS_SYNC_INTERVAL_MS) return;
      lastSyncRef.current = now;
      initStorageCache(true)
        .then((changed) => {
          if (changed) {
            setSettings(readSettings());
            setDataVersion((prev) => prev + 1);
          }
        })
        .catch(() => {});
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        triggerBackgroundSync();
      }
    };

    window.addEventListener('focus', triggerBackgroundSync);
    document.addEventListener('visibilitychange', handleVisibility);
    const interval = window.setInterval(triggerBackgroundSync, PERIODIC_SYNC_INTERVAL_MS);

    return () => {
      window.removeEventListener('focus', triggerBackgroundSync);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.clearInterval(interval);
    };
  }, [currentUser]);

  const value = useMemo(
    () => ({ initialized, currentUser, role, settings, dataVersion, login, logout, refreshData, refreshSettings }),
    [currentUser, dataVersion, initialized, login, logout, refreshData, refreshSettings, role, settings],
  );

  return (
    <AppContext.Provider value={value}>
      <LocaleProvider>
        <LocalFolderProvider>{children}</LocalFolderProvider>
      </LocaleProvider>
    </AppContext.Provider>
  );
}

export function useAppState() {
  const context = useContext(AppContext);
  if (!context) {
    throw new Error('useAppState must be used within AppProvider');
  }
  return context;
}
