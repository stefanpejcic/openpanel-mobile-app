import React, { useEffect, useRef, useState, useCallback } from 'react';
import {
  View,
  Text,
  Image,
  TextInput,
  TouchableOpacity,
  FlatList,
  ScrollView,
  KeyboardAvoidingView,
  StyleSheet,
  Alert,
  ActivityIndicator,
  StatusBar,
  Platform,
  BackHandler,
  useColorScheme,
} from 'react-native';
import type { TextInputProps, TextProps } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import * as SecureStore from 'expo-secure-store';
import { File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import * as DocumentPicker from 'expo-document-picker';
import CryptoJS from 'crypto-js';
import { WebView } from 'react-native-webview';

const logoMark = require('./assets/logo-mark.png');
const serverArt = require('./assets/server.png');
const backupIcon = require('./assets/icon-backup.png');

type PanelType = 'openpanel' | 'openadmin';

type ServerMeta = {
  id: string;
  name: string;
  baseUrl: string;
  username: string;
  panel: PanelType;
};

const SERVERS_KEY = 'oa_servers_meta';
const pwKey = (id: string) => `oa_pw_${id}`;

// strip trailing slash so we can safely concat "${baseUrl}${path}"
function normalizeBaseUrl(raw: string): string {
  let url = raw.trim();
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  return url.replace(/\/+$/, '');
}

async function loadServers(): Promise<ServerMeta[]> {
  const raw = await SecureStore.getItemAsync(SERVERS_KEY);
  if (!raw) return [];
  try {
    const list = JSON.parse(raw) as ServerMeta[];
    // servers saved before panel-type support default to openadmin (the only type back then)
    return list.map((s) => ({ ...s, panel: s.panel ?? 'openadmin' }));
  } catch {
    return [];
  }
}

async function saveServers(servers: ServerMeta[]) {
  await SecureStore.setItemAsync(SERVERS_KEY, JSON.stringify(servers));
}

const BACKUP_VERSION = 2;

type BackupPayload = {
  version: number;
  exportedAt: string;
  servers: (ServerMeta & { password: string })[];
};

// The backup file on disk is just { version, exportedAt, encrypted: <AES ciphertext string> } --
// CryptoJS.AES.encrypt/decrypt with a passphrase handle salting and key derivation themselves
// (OpenSSL-compatible EVP_BytesToKey), so there's no separate salt/IV bookkeeping here.
type EncryptedBackupFile = {
  version: number;
  exportedAt: string;
  encrypted: string;
};

// crypto-js generates its 8-byte salt via crypto.getRandomValues, which Hermes on Android doesn't
// have ("Native crypto module could not be used to get secure random number"). So we pass the salt
// ourselves. It's stored in plaintext in the output (the OpenSSL "Salted__" header) and only has
// to be unique per export, not secret or unpredictable -- the password is what protects the file.
// Timestamp + Math.random is plenty for that, and avoids needing a native RNG module.
let saltCounter = 0;
function makeSalt(): CryptoJS.lib.WordArray {
  saltCounter = (saltCounter + 1) >>> 0;
  const words = [
    (Date.now() ^ (Math.random() * 0x100000000)) | 0,
    ((Math.random() * 0x100000000) ^ (saltCounter << 16)) | 0,
  ];
  return CryptoJS.lib.WordArray.create(words, 8);
}

async function exportServers(servers: ServerMeta[], password: string): Promise<void> {
  const withPasswords = await Promise.all(
    servers.map(async (s) => ({ ...s, password: (await SecureStore.getItemAsync(pwKey(s.id))) ?? '' }))
  );
  const payload: BackupPayload = {
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    servers: withPasswords,
  };
  const file: EncryptedBackupFile = {
    version: BACKUP_VERSION,
    exportedAt: payload.exportedAt,
    encrypted: CryptoJS.AES.encrypt(JSON.stringify(payload), password, { salt: makeSalt() }).toString(),
  };
  const out = new File(Paths.cache, `openpanel-servers-${Date.now()}.json`);
  out.write(JSON.stringify(file));
  if (!(await Sharing.isAvailableAsync())) {
    throw new Error('Sharing is not available on this device.');
  }
  await Sharing.shareAsync(out.uri, { mimeType: 'application/json', dialogTitle: 'Export servers' });
}

// Merges by (panel, baseUrl, username) so re-importing the same backup, or one that
// overlaps with servers already on this device, doesn't create duplicate entries.
async function importServers(
  existing: ServerMeta[],
  password: string
): Promise<{ servers: ServerMeta[]; added: number }> {
  const picked = await DocumentPicker.getDocumentAsync({ type: 'application/json', copyToCacheDirectory: true });
  if (picked.canceled) return { servers: existing, added: 0 };

  const raw = await new File(picked.assets[0].uri).text();
  let file: EncryptedBackupFile;
  try {
    file = JSON.parse(raw);
  } catch {
    throw new Error('That file is not valid JSON.');
  }
  if (typeof file?.encrypted !== 'string') {
    throw new Error('That file does not look like an OpenPanel server backup.');
  }

  let decrypted: string;
  try {
    decrypted = CryptoJS.AES.decrypt(file.encrypted, password).toString(CryptoJS.enc.Utf8);
  } catch {
    decrypted = '';
  }
  if (!decrypted) {
    throw new Error('Wrong password, or the file is corrupted.');
  }

  let payload: BackupPayload;
  try {
    payload = JSON.parse(decrypted);
  } catch {
    throw new Error('Wrong password, or the file is corrupted.');
  }
  if (!Array.isArray(payload?.servers)) {
    throw new Error('That file does not look like an OpenPanel server backup.');
  }

  const seen = new Set(existing.map((s) => `${s.panel}:${s.baseUrl}:${s.username}`));
  const next = [...existing];
  let added = 0;
  for (const [i, s] of payload.servers.entries()) {
    if (!s?.baseUrl || !s?.username || (s.panel !== 'openpanel' && s.panel !== 'openadmin')) continue;
    const key = `${s.panel}:${s.baseUrl}:${s.username}`;
    if (seen.has(key)) continue;
    const id = `${Date.now()}_${i}`;
    next.push({ id, name: s.name || s.baseUrl, baseUrl: s.baseUrl, username: s.username, panel: s.panel });
    await SecureStore.setItemAsync(pwKey(id), s.password || '');
    seen.add(key);
    added++;
  }
  await saveServers(next);
  return { servers: next, added };
}

type ServerStatus = 'checking' | 'online' | 'offline';

// GET /login is an unauthenticated page on both OpenPanel and OpenAdmin --
// cheap way to know a server is reachable before the user taps in to log in.
async function checkServerStatus(server: ServerMeta): Promise<boolean> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`${server.baseUrl}/login`, { method: 'GET', signal: controller.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

// OpenPanel has no SSO handoff like OpenAdmin's, so adding one is validated
// upfront instead: log in for a real API token, then probe a feature-gated
// endpoint, since login itself succeeds even when API access is disabled.
async function testOpenPanelConnection(baseUrl: string, username: string, password: string): Promise<void> {
  const loginRes = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const loginBody = await loginRes.json().catch(() => ({}));
  if (!loginRes.ok) {
    if (loginBody?.twofa_required) {
      throw new Error("This account has 2FA enabled, which isn't supported here yet. Disable 2FA to add it for now.");
    }
    throw new Error(loginBody?.error || `Login failed (HTTP ${loginRes.status})`);
  }
  const token = loginBody?.token;
  if (!token) throw new Error('OpenPanel did not return an API token.');

  const checkRes = await fetch(`${baseUrl}/api/sites`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (checkRes.status === 403) {
    const checkBody = await checkRes.json().catch(() => ({}));
    if ((checkBody?.hint || '').toLowerCase().includes('api access')) {
      throw new Error(
        "API access is not enabled for this account. Check Account > API Reference in your OpenPanel account. " +
          "If it's not there, contact your hosting provider to enable API access."
      );
    }
    throw new Error(checkBody?.error || 'Access denied.');
  }
  if (!checkRes.ok) {
    throw new Error(`Could not verify API access (HTTP ${checkRes.status}).`);
  }
}

type Screen =
  | { name: 'list' }
  | { name: 'add' }
  | { name: 'edit'; server: ServerMeta; password: string }
  | { name: 'backup' }
  | { name: 'connecting'; server: ServerMeta }
  | { name: 'failed'; server: ServerMeta; message: string }
  | { name: 'webview'; server: ServerMeta; url: string };

export default function App() {
  const { c, styles } = useTheme();
  const [servers, setServers] = useState<ServerMeta[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [statuses, setStatuses] = useState<Record<string, ServerStatus>>({});
  const [screen, setScreen] = useState<Screen>({ name: 'list' });
  // URLs of pages the panel opened as new windows (target="_blank" / window.open), e.g.
  // OpenAdmin's "Impersonate" link to the user panel. Without onOpenWindow, react-native-webview
  // hands these to the system browser, which has no session cookie -- so they're stacked as
  // in-app tabs over the main WebView instead (cookies are shared, so autologin just works).
  const [tabs, setTabs] = useState<string[]>([]);
  const openTab = useCallback((url: string) => setTabs((prev) => [...prev, url]), []);
  const closeTab = useCallback(() => setTabs((prev) => prev.slice(0, -1)), []);

  // Every connect gets a number, so a login that answers after the user went back to the list
  // (or started another one) is ignored instead of opening its panel anyway.
  const connectAttempt = useRef(0);

  const backToList = useCallback(() => {
    connectAttempt.current++;
    setScreen({ name: 'list' });
  }, []);

  // The phone's back button: closes the top tab over a panel, and leaves the app's own screens
  // for the list. On the list and on a panel without tabs it does what Android does by default.
  useEffect(() => {
    if (screen.name === 'list' || (screen.name === 'webview' && tabs.length === 0)) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (screen.name === 'webview') closeTab();
      else backToList();
      return true;
    });
    return () => sub.remove();
  }, [screen.name, tabs.length, closeTab, backToList]);

  const refreshStatuses = useCallback((list: ServerMeta[]) => {
    setStatuses((prev) => {
      const next = { ...prev };
      list.forEach((s) => (next[s.id] = 'checking'));
      return next;
    });
    list.forEach((server) => {
      checkServerStatus(server).then((ok) => {
        setStatuses((prev) => ({ ...prev, [server.id]: ok ? 'online' : 'offline' }));
      });
    });
  }, []);

  useEffect(() => {
    loadServers()
      .then((list) => {
        setServers(list);
        refreshStatuses(list);
      })
      .finally(() => setLoaded(true));
  }, [refreshStatuses]);

  const handleAddServer = useCallback(
    async (name: string, rawBaseUrl: string, username: string, password: string, panel: PanelType) => {
      const baseUrl = normalizeBaseUrl(rawBaseUrl);
      if (panel === 'openpanel') {
        await testOpenPanelConnection(baseUrl, username, password);
      }
      const id = `${Date.now()}`;
      const entry: ServerMeta = { id, name, baseUrl, username, panel };
      const next = [...servers, entry];
      await saveServers(next);
      await SecureStore.setItemAsync(pwKey(id), password);
      setServers(next);
      setScreen({ name: 'list' });
      refreshStatuses([entry]);
    },
    [servers]
  );

  const handleEditPress = useCallback(async (server: ServerMeta) => {
    const password = (await SecureStore.getItemAsync(pwKey(server.id))) ?? '';
    setScreen({ name: 'edit', server, password });
  }, []);

  const handleEditServer = useCallback(
    async (
      id: string,
      name: string,
      rawBaseUrl: string,
      username: string,
      password: string,
      panel: PanelType
    ) => {
      const baseUrl = normalizeBaseUrl(rawBaseUrl);
      if (panel === 'openpanel') {
        await testOpenPanelConnection(baseUrl, username, password);
      }
      const entry: ServerMeta = { id, name, baseUrl, username, panel };
      const next = servers.map((s) => (s.id === id ? entry : s));
      await saveServers(next);
      await SecureStore.setItemAsync(pwKey(id), password);
      setServers(next);
      setScreen({ name: 'list' });
      refreshStatuses([entry]);
    },
    [servers]
  );

  const handleDeleteServer = useCallback(
    async (id: string) => {
      const next = servers.filter((s) => s.id !== id);
      await saveServers(next);
      await SecureStore.deleteItemAsync(pwKey(id));
      setServers(next);
    },
    [servers]
  );

  const handleConnect = useCallback(async (server: ServerMeta) => {
    const attempt = ++connectAttempt.current;
    if (server.panel === 'openpanel') {
      // No SSO handoff on OpenPanel yet -- open its normal login page and let
      // the user sign in there, same as they would in a regular browser.
      setScreen({ name: 'webview', server, url: `${server.baseUrl}/login` });
      return;
    }
    setScreen({ name: 'connecting', server });
    try {
      const password = await SecureStore.getItemAsync(pwKey(server.id));
      const res = await fetch(`${server.baseUrl}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: server.username, password }),
      });
      const body = await res.json().catch(() => ({}));
      if (attempt !== connectAttempt.current) return;
      if (res.status === 401 && /two-factor/i.test(body?.error || '')) {
        // The password is right but the account has 2FA on, and the code can't be saved here.
        // OpenAdmin's own login page asks for it.
        setScreen({ name: 'webview', server, url: `${server.baseUrl}/login` });
        return;
      }
      if (res.status === 401 || res.status === 403) {
        // A genuine credential/account problem -- surface it instead of silently falling back.
        throw new Error(body?.error || `Login failed (HTTP ${res.status})`);
      }
      if (res.status === 404 && /API access is disabled/i.test(body?.error || '')) {
        // The app signs in through the OpenAdmin API, so say what to turn on instead of
        // dropping the user on a login form they can't get past from here.
        throw new Error(
          'API access is disabled on this OpenAdmin server. Enable it in OpenAdmin > Settings > API Access, then try again.'
        );
      }
      const loginPath = res.ok ? body?.login_path : undefined;
      if (!loginPath) {
        // Quick-login isn't available -- most likely an OpenAdmin build old enough to predate
        // the /api/login SSO handoff (or its CSRF exemption), so it rejects this request for
        // reasons unrelated to the password. Fall back to the normal login page instead of a
        // dead end, same as the no-SSO-yet path for OpenPanel above.
        setScreen({ name: 'webview', server, url: `${server.baseUrl}/login` });
        return;
      }
      setScreen({ name: 'webview', server, url: `${server.baseUrl}${loginPath}` });
    } catch (err: any) {
      if (attempt !== connectAttempt.current) return;
      setScreen({ name: 'failed', server, message: err?.message || String(err) });
    }
  }, []);

  const handleExport = useCallback(
    async (password: string) => {
      await exportServers(servers, password);
    },
    [servers]
  );

  const handleImport = useCallback(
    async (password: string) => {
      const { servers: next, added } = await importServers(servers, password);
      setServers(next);
      if (added > 0) refreshStatuses(next.slice(next.length - added));
      return added;
    },
    [servers, refreshStatuses]
  );

  let content: React.ReactNode;

  if (screen.name === 'add') {
    content = <AddServerScreen onCancel={backToList} onSave={handleAddServer} />;
  } else if (screen.name === 'edit') {
    content = (
      <AddServerScreen
        mode="edit"
        initialName={screen.server.name}
        initialBaseUrl={screen.server.baseUrl}
        initialUsername={screen.server.username}
        initialPassword={screen.password}
        initialPanel={screen.server.panel}
        onCancel={backToList}
        onSave={(name, baseUrl, username, password, panel) =>
          handleEditServer(screen.server.id, name, baseUrl, username, password, panel)
        }
        onDelete={async () => {
          await handleDeleteServer(screen.server.id);
          backToList();
        }}
      />
    );
  } else if (screen.name === 'backup') {
    content = (
      <BackupScreen onBack={backToList} onExport={handleExport} onImport={handleImport} />
    );
  } else if (screen.name === 'connecting' || screen.name === 'failed') {
    const { server } = screen;
    content = (
      <SafeAreaView style={styles.webviewSafeArea}>
        <TopBar title={server.name} backLabel="Servers" onBack={backToList} />
        {screen.name === 'connecting' ? (
          <View style={styles.centered} accessibilityLiveRegion="polite">
            <ActivityIndicator size="large" color={c.text} />
            <T style={styles.centeredText}>Connecting to {server.name}…</T>
          </View>
        ) : (
          <ScrollView contentContainerStyle={styles.failed}>
            <View style={styles.failedBody} accessibilityLiveRegion="polite">
              <T style={styles.failedTitle} accessibilityRole="header">
                Could not connect
              </T>
              <T style={styles.failedText}>{screen.message}</T>
            </View>
            <PrimaryButton label="Try again" onPress={() => handleConnect(server)} />
            <SecondaryButton label="Edit server" onPress={() => handleEditPress(server)} />
          </ScrollView>
        )}
      </SafeAreaView>
    );
  } else if (screen.name === 'webview') {
    const renderWebView = (url: string) => (
      <WebView
        source={{ uri: url }}
        style={styles.webview}
        sharedCookiesEnabled
        startInLoadingState
        onOpenWindow={(e) => openTab(e.nativeEvent.targetUrl)}
        renderLoading={() => (
          <View style={styles.webviewLoading}>
            <ActivityIndicator size="large" color={c.text} />
          </View>
        )}
      />
    );
    content = (
      <SafeAreaView style={styles.webviewSafeArea} edges={['top', 'bottom', 'left', 'right']}>
        <TopBar
          title={screen.server.name}
          backLabel={tabs.length > 0 ? 'Back' : 'Servers'}
          onBack={() => {
            if (tabs.length > 0) {
              closeTab();
              return;
            }
            backToList();
            refreshStatuses(servers);
          }}
        />
        <View style={styles.webview}>
          {renderWebView(screen.url)}
          {/* tabs sit on top of the main WebView rather than replacing it, so closing one
              returns to the panel page exactly as it was left */}
          {tabs.map((url, i) => (
            <View key={i} style={styles.webviewTab}>
              {renderWebView(url)}
            </View>
          ))}
        </View>
      </SafeAreaView>
    );
  } else {
    content = (
      <ServerListScreen
        servers={servers}
        loaded={loaded}
        statuses={statuses}
        onConnect={handleConnect}
        onEdit={handleEditPress}
        onAdd={() => setScreen({ name: 'add' })}
        onBackup={() => setScreen({ name: 'backup' })}
      />
    );
  }

  return (
    <SafeAreaProvider>
      <StatusBar barStyle={c.dark ? 'light-content' : 'dark-content'} />
      {content}
    </SafeAreaProvider>
  );
}

// Colors of the OpenPanel website and panels (graphite.css): neutral grays, one green, red only
// for errors and removing. Dark mode follows the phone.
const light = {
  dark: false,
  bg: '#fafaf9',
  sheet: '#ffffff',
  line: '#d9d9d5',
  text: '#171717',
  muted: '#5c5c59',
  placeholder: '#6b6b68',
  onText: '#fafaf9',
  idle: '#c0c0bc',
  green: '#0b7a55',
  red: '#b3232a',
};
const dark: typeof light = {
  dark: true,
  bg: '#141414',
  sheet: '#1a1a1a',
  line: '#363636',
  text: '#fafafa',
  muted: '#a3a3a3',
  placeholder: '#949494',
  onText: '#141414',
  idle: '#5c5c5c',
  green: '#34d399',
  red: '#f87171',
};

function useTheme() {
  const c = useColorScheme() === 'dark' ? dark : light;
  return { c, styles: c.dark ? darkStyles : lightStyles };
}

function T({ style, ...props }: TextProps) {
  const { styles } = useTheme();
  return <Text {...props} style={[styles.base, style]} />;
}

function PrimaryButton({ label, disabled, onPress }: { label: string; disabled?: boolean; onPress: () => void }) {
  const { styles } = useTheme();
  return (
    <TouchableOpacity
      style={[styles.primaryButton, disabled && styles.disabled]}
      disabled={disabled}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled }}
    >
      <T style={styles.primaryButtonText}>{label}</T>
    </TouchableOpacity>
  );
}

function SecondaryButton({
  label,
  danger,
  disabled,
  onPress,
}: {
  label: string;
  danger?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  const { styles } = useTheme();
  return (
    <TouchableOpacity
      style={[styles.secondaryButton, disabled && styles.disabled]}
      disabled={disabled}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled }}
    >
      <T style={[styles.secondaryButtonText, danger && styles.dangerText]}>{label}</T>
    </TouchableOpacity>
  );
}

function Field({ label, password, ...props }: TextInputProps & { label: string; password?: boolean }) {
  const { c, styles } = useTheme();
  const [shown, setShown] = useState(false);
  const [focused, setFocused] = useState(false);
  return (
    <View style={styles.field}>
      <T style={styles.label}>{label}</T>
      <View style={[styles.inputBox, focused && styles.inputBoxFocused]}>
        <TextInput
          {...props}
          style={styles.input}
          accessibilityLabel={label}
          placeholderTextColor={c.placeholder}
          selectionColor={c.muted}
          secureTextEntry={password && !shown}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
        />
        {password && (
          <TouchableOpacity
            style={styles.showButton}
            onPress={() => setShown((v) => !v)}
            accessibilityRole="button"
            accessibilityLabel={shown ? 'Hide password' : 'Show password'}
          >
            <T style={styles.showText}>{shown ? 'Hide' : 'Show'}</T>
          </TouchableOpacity>
        )}
      </View>
    </View>
  );
}

function Notice({ text, error, onLayout }: { text: string; error?: boolean; onLayout?: () => void }) {
  const { styles } = useTheme();
  return (
    <View
      style={[styles.notice, error && styles.noticeError]}
      onLayout={onLayout}
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
    >
      <T style={[styles.noticeText, error && styles.dangerText]}>{text}</T>
    </View>
  );
}

// A screen with a title and fields: scrolls, and keeps the focused field above the keyboard
function FormScreen({
  title,
  scrollRef,
  children,
}: {
  title: string;
  scrollRef?: React.RefObject<ScrollView | null>;
  children: React.ReactNode;
}) {
  const { styles } = useTheme();
  return (
    <KeyboardAvoidingView style={styles.fill} behavior="padding">
      <SafeAreaView style={styles.fill}>
        <ScrollView ref={scrollRef} contentContainerStyle={styles.formContent} keyboardShouldPersistTaps="handled">
          <View style={styles.headerRow}>
            <T style={styles.header} accessibilityRole="header">
              {title}
            </T>
          </View>
          {children}
        </ScrollView>
      </SafeAreaView>
    </KeyboardAvoidingView>
  );
}

// The slim bar over a panel. Font growth is capped here so the name still fits beside the button.
function TopBar({ title, backLabel, onBack }: { title: string; backLabel: string; onBack: () => void }) {
  const { styles } = useTheme();
  return (
    <View style={styles.topBar}>
      <TouchableOpacity
        onPress={onBack}
        style={styles.topBarSide}
        accessibilityRole="button"
        accessibilityLabel={backLabel === 'Servers' ? 'Back to servers' : backLabel}
      >
        <T style={styles.topBarBack} numberOfLines={1} maxFontSizeMultiplier={1.3}>
          ‹ {backLabel}
        </T>
      </TouchableOpacity>
      <T style={styles.topBarTitle} numberOfLines={1} maxFontSizeMultiplier={1.3} accessibilityRole="header">
        {title}
      </T>
      <View style={styles.topBarSide} />
    </View>
  );
}

const STATUS_TEXT: Record<ServerStatus, string> = {
  checking: 'checking status',
  online: 'online',
  offline: 'not reachable',
};

function StatusDot({ status }: { status: ServerStatus }) {
  const { c, styles } = useTheme();
  const color = status === 'online' ? c.green : status === 'offline' ? c.red : c.idle;
  return <View style={[styles.statusDot, { backgroundColor: color }]} />;
}

function ServerRow({
  server,
  status,
  onConnect,
  onEdit,
}: {
  server: ServerMeta;
  status: ServerStatus;
  onConnect: () => void;
  onEdit: () => void;
}) {
  const { styles } = useTheme();
  const address = server.baseUrl.replace(/^https?:\/\//, '');
  const panel = server.panel === 'openpanel' ? 'OpenPanel' : 'OpenAdmin';
  return (
    <View style={styles.serverRow}>
      <TouchableOpacity
        style={styles.serverMain}
        onPress={onConnect}
        accessibilityRole="button"
        accessibilityLabel={`${server.name}, ${address}, ${panel}, ${STATUS_TEXT[status]}`}
      >
        <StatusDot status={status} />
        <View style={styles.serverText}>
          <T style={styles.serverName} numberOfLines={2}>
            {server.name}
          </T>
          <T style={styles.serverSub} numberOfLines={2}>
            {address}
          </T>
          <T style={styles.serverPanel}>{panel}</T>
        </View>
      </TouchableOpacity>
      <TouchableOpacity
        style={styles.editButton}
        onPress={onEdit}
        accessibilityRole="button"
        accessibilityLabel={`Edit ${server.name}`}
      >
        <T style={styles.editText}>Edit</T>
      </TouchableOpacity>
    </View>
  );
}

function ServerListScreen({
  servers,
  loaded,
  statuses,
  onConnect,
  onEdit,
  onAdd,
  onBackup,
}: {
  servers: ServerMeta[];
  loaded: boolean;
  statuses: Record<string, ServerStatus>;
  onConnect: (s: ServerMeta) => void;
  onEdit: (s: ServerMeta) => void;
  onAdd: () => void;
  onBackup: () => void;
}) {
  const { styles } = useTheme();
  return (
    <SafeAreaView style={styles.listScreen}>
      <View style={styles.headerRow}>
        <Image source={logoMark} style={styles.headerLogo} resizeMode="contain" />
        <T style={styles.header} accessibilityRole="header">
          OpenPanel
        </T>
        <TouchableOpacity
          onPress={onBackup}
          style={styles.headerButton}
          accessibilityRole="button"
          accessibilityLabel="Backup and restore servers"
        >
          <Image source={backupIcon} style={styles.headerIcon} />
        </TouchableOpacity>
      </View>
      <FlatList
        style={styles.fill}
        data={servers}
        keyExtractor={(s) => s.id}
        contentContainerStyle={styles.listContent}
        ListEmptyComponent={
          loaded ? (
            <View style={styles.centered}>
              <Image source={serverArt} style={styles.emptyArt} resizeMode="contain" />
              <T style={styles.centeredText}>No servers yet. Add one to get started.</T>
            </View>
          ) : null
        }
        renderItem={({ item }) => (
          <ServerRow
            server={item}
            status={statuses[item.id] ?? 'checking'}
            onConnect={() => onConnect(item)}
            onEdit={() => onEdit(item)}
          />
        )}
      />
      <PrimaryButton label="+ Add server" disabled={!loaded} onPress={onAdd} />
    </SafeAreaView>
  );
}

function PanelTypeOption({
  label,
  selected,
  onPress,
}: {
  label: string;
  selected: boolean;
  onPress: () => void;
}) {
  const { c, styles } = useTheme();
  return (
    <TouchableOpacity
      style={[styles.panelOption, selected && styles.panelOptionSelected]}
      onPress={onPress}
      accessibilityRole="radio"
      accessibilityState={{ checked: selected }}
    >
      <Image
        source={logoMark}
        style={[styles.panelOptionLogo, { tintColor: selected ? c.text : c.muted }]}
        resizeMode="contain"
      />
      <T style={[styles.panelOptionLabel, selected && styles.panelOptionLabelSelected]}>{label}</T>
    </TouchableOpacity>
  );
}

function AddServerScreen({
  mode = 'add',
  initialName,
  initialBaseUrl,
  initialUsername,
  initialPassword,
  initialPanel,
  onCancel,
  onSave,
  onDelete,
}: {
  mode?: 'add' | 'edit';
  initialName?: string;
  initialBaseUrl?: string;
  initialUsername?: string;
  initialPassword?: string;
  initialPanel?: PanelType;
  onCancel: () => void;
  onSave: (
    name: string,
    baseUrl: string,
    username: string,
    password: string,
    panel: PanelType
  ) => Promise<void>;
  onDelete?: () => void;
}) {
  const { styles } = useTheme();
  const [name, setName] = useState(initialName ?? '');
  const [baseUrl, setBaseUrl] = useState(initialBaseUrl ?? '');
  const [username, setUsername] = useState(initialUsername ?? '');
  const [password, setPassword] = useState(initialPassword ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [panel, setPanel] = useState<PanelType>(initialPanel ?? 'openpanel');
  // When editing, the panel type is already known -- don't let the auto-pick
  // effect below flip it just because the user is tweaking the URL.
  const [panelTouched, setPanelTouched] = useState(mode === 'edit');

  // Auto-pick the panel type from the port the user typed (2083 -> OpenPanel,
  // 2087 -> OpenAdmin's default), unless they've already picked one themselves.
  useEffect(() => {
    if (panelTouched) return;
    if (/:2087\b/.test(baseUrl)) setPanel('openadmin');
    else if (/:2083\b/.test(baseUrl)) setPanel('openpanel');
  }, [baseUrl, panelTouched]);

  const selectPanel = (p: PanelType) => {
    setPanel(p);
    setPanelTouched(true);
  };

  // The error sits above the Save button, which is at the end of the form
  const scrollRef = useRef<ScrollView>(null);
  const showError = () => scrollRef.current?.scrollToEnd();

  const canSave = name.trim() && baseUrl.trim() && username.trim() && password.length > 0 && !saving;

  const save = async () => {
    setSaving(true);
    setError('');
    try {
      await onSave(name.trim(), baseUrl, username.trim(), password, panel);
    } catch (err: any) {
      setError(
        `${mode === 'edit' ? 'Could not save changes' : 'Could not add server'}. ${err?.message || String(err)}`
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <FormScreen title={mode === 'edit' ? 'Edit server' : 'Add server'} scrollRef={scrollRef}>
      <View style={styles.panelPickerRow} accessibilityRole="radiogroup" accessibilityLabel="Type">
        <PanelTypeOption label="OpenPanel" selected={panel === 'openpanel'} onPress={() => selectPanel('openpanel')} />
        <PanelTypeOption label="OpenAdmin" selected={panel === 'openadmin'} onPress={() => selectPanel('openadmin')} />
      </View>

      <Field label="Name" value={name} onChangeText={setName} placeholder="My server" />
      <Field
        label="Server URL"
        value={baseUrl}
        onChangeText={setBaseUrl}
        placeholder={panel === 'openpanel' ? 'panel.example.com:2083' : 'panel.example.com:2087'}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType={Platform.OS === 'ios' ? 'url' : 'default'}
      />
      <Field label="Username" value={username} onChangeText={setUsername} autoCapitalize="none" autoCorrect={false} />
      <Field
        label="Password"
        password
        value={password}
        onChangeText={setPassword}
        autoCapitalize="none"
        autoCorrect={false}
      />

      <View style={styles.formActions}>
        {!!error && <Notice error text={error} onLayout={showError} />}
        <PrimaryButton
          label={
            saving
              ? panel === 'openpanel'
                ? 'Testing connection…'
                : 'Saving…'
              : mode === 'edit'
                ? 'Save changes'
                : 'Save'
          }
          disabled={!canSave}
          onPress={save}
        />
        <SecondaryButton label="Cancel" onPress={onCancel} />
        {onDelete && (
          <SecondaryButton
            label="Remove server"
            danger
            disabled={saving}
            onPress={() =>
              Alert.alert('Remove server', `Remove ${initialName}?`, [
                { text: 'Cancel', style: 'cancel' },
                { text: 'Remove', style: 'destructive', onPress: onDelete },
              ])
            }
          />
        )}
      </View>
    </FormScreen>
  );
}

type BackupResult = { section: 'export' | 'import'; text: string; error?: boolean };

function BackupScreen({
  onBack,
  onExport,
  onImport,
}: {
  onBack: () => void;
  onExport: (password: string) => Promise<void>;
  onImport: (password: string) => Promise<number>;
}) {
  const { styles } = useTheme();
  const [busy, setBusy] = useState<'export' | 'import' | null>(null);
  const [result, setResult] = useState<BackupResult | null>(null);
  const [exportPassword, setExportPassword] = useState('');
  const [importPassword, setImportPassword] = useState('');

  const handleExportPress = () => {
    Alert.alert(
      'Export servers',
      'The file will be encrypted with the password below. Keep the password somewhere safe, without it the backup can\'t be restored.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Export',
          onPress: async () => {
            setBusy('export');
            setResult(null);
            try {
              await onExport(exportPassword);
              setExportPassword('');
            } catch (err: any) {
              setResult({
                section: 'export',
                error: true,
                text: `Could not export servers. ${err?.message || String(err)}`,
              });
            } finally {
              setBusy(null);
            }
          },
        },
      ]
    );
  };

  const handleImportPress = async () => {
    setBusy('import');
    setResult(null);
    try {
      const added = await onImport(importPassword);
      setImportPassword('');
      setResult({
        section: 'import',
        text: added > 0 ? `Added ${added} server${added === 1 ? '' : 's'}.` : 'No new servers were added.',
      });
    } catch (err: any) {
      setResult({ section: 'import', error: true, text: `Could not import servers. ${err?.message || String(err)}` });
    } finally {
      setBusy(null);
    }
  };

  return (
    <FormScreen title="Backup & restore">
      <T style={styles.sectionTitle} accessibilityRole="header">
        Export
      </T>
      <T style={styles.sectionText}>
        Set a password to encrypt your saved servers and their logins into a file you can keep as a backup or move to
        another device.
      </T>
      <Field
        label="Password to encrypt with"
        password
        value={exportPassword}
        onChangeText={setExportPassword}
        autoCapitalize="none"
        autoCorrect={false}
      />
      <View style={styles.sectionAction}>
        {result?.section === 'export' && <Notice error={result.error} text={result.text} />}
        <PrimaryButton
          label={busy === 'export' ? 'Exporting…' : 'Export servers'}
          disabled={busy !== null || !exportPassword}
          onPress={handleExportPress}
        />
      </View>

      <View style={styles.divider} />

      <T style={styles.sectionTitle} accessibilityRole="header">
        Import
      </T>
      <T style={styles.sectionText}>
        Pick a file exported from this app before, and enter the password it was encrypted with.
      </T>
      <Field
        label="Password it was encrypted with"
        password
        value={importPassword}
        onChangeText={setImportPassword}
        autoCapitalize="none"
        autoCorrect={false}
      />
      <View style={styles.sectionAction}>
        {result?.section === 'import' && <Notice error={result.error} text={result.text} />}
        <PrimaryButton
          label={busy === 'import' ? 'Importing…' : 'Import servers'}
          disabled={busy !== null || !importPassword}
          onPress={handleImportPress}
        />
      </View>

      <SecondaryButton label="Back" onPress={onBack} disabled={busy !== null} />
    </FormScreen>
  );
}

const makeStyles = (c: typeof light) =>
  StyleSheet.create({
    // Geist is built into the app by the expo-font plugin (app.json), see CLAUDE.md
    base: { fontFamily: 'Geist', fontSize: 15, color: c.text },
    fill: { flex: 1, backgroundColor: c.bg },
    listScreen: { flex: 1, backgroundColor: c.bg, paddingHorizontal: 20, paddingBottom: 16 },
    headerRow: { flexDirection: 'row', alignItems: 'center', minHeight: 64 },
    headerLogo: { width: 28, height: 28, marginRight: 9, tintColor: c.text },
    header: { flex: 1, fontSize: 24, fontWeight: '600', letterSpacing: -0.7 },
    headerButton: { width: 44, height: 44, marginRight: -10, alignItems: 'center', justifyContent: 'center' },
    headerIcon: { width: 24, height: 24, tintColor: c.muted },
    listContent: { flexGrow: 1, paddingBottom: 12 },
    centered: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 20, padding: 20 },
    centeredText: { color: c.muted, textAlign: 'center', lineHeight: 22 },
    emptyArt: { width: 188, height: 140 },

    serverRow: { flexDirection: 'row', alignItems: 'center', borderBottomWidth: 1, borderBottomColor: c.line },
    serverMain: { flex: 1, flexDirection: 'row', alignItems: 'center', paddingVertical: 15 },
    statusDot: { width: 10, height: 10, borderRadius: 5, marginRight: 15 },
    serverText: { flex: 1, gap: 2 },
    serverName: { fontSize: 17, fontWeight: '600' },
    serverSub: { fontSize: 14, color: c.muted },
    serverPanel: { fontSize: 13, color: c.muted },
    editButton: { minWidth: 56, minHeight: 48, alignItems: 'flex-end', justifyContent: 'center' },
    editText: { fontSize: 14, color: c.muted },

    primaryButton: {
      minHeight: 50,
      backgroundColor: c.text,
      borderRadius: 10,
      paddingHorizontal: 16,
      paddingVertical: 13,
      alignItems: 'center',
      justifyContent: 'center',
    },
    primaryButtonText: { color: c.onText, fontSize: 16, fontWeight: '600', textAlign: 'center' },
    secondaryButton: { minHeight: 46, alignItems: 'center', justifyContent: 'center', paddingVertical: 10 },
    secondaryButtonText: { color: c.muted, fontWeight: '500', textAlign: 'center' },
    dangerText: { color: c.red },
    disabled: { opacity: 0.4 },

    formContent: { flexGrow: 1, paddingHorizontal: 20, paddingBottom: 12 },
    formActions: { marginTop: 'auto', paddingTop: 24, gap: 6 },
    panelPickerRow: { flexDirection: 'row', gap: 10 },
    panelOption: {
      flex: 1,
      alignItems: 'center',
      gap: 7,
      borderWidth: 1,
      borderColor: c.line,
      borderRadius: 12,
      paddingVertical: 14,
      paddingHorizontal: 6,
      backgroundColor: c.sheet,
    },
    panelOptionSelected: { borderColor: c.text },
    panelOptionLogo: { width: 24, height: 24 },
    panelOptionLabel: { fontWeight: '500', color: c.muted },
    panelOptionLabelSelected: { color: c.text },
    field: { marginTop: 14 },
    label: { fontSize: 13, color: c.muted, marginBottom: 6 },
    inputBox: {
      flexDirection: 'row',
      alignItems: 'center',
      borderWidth: 1,
      borderColor: c.line,
      borderRadius: 9,
      backgroundColor: c.sheet,
    },
    inputBoxFocused: { borderColor: c.text },
    input: {
      flex: 1,
      minWidth: 0,
      minHeight: 46,
      paddingHorizontal: 13,
      paddingVertical: 10,
      fontFamily: 'Geist',
      fontSize: 16,
      color: c.text,
    },
    showButton: { minWidth: 44, minHeight: 46, paddingHorizontal: 13, alignItems: 'center', justifyContent: 'center' },
    showText: { fontSize: 14, color: c.muted },
    notice: {
      borderWidth: 1,
      borderColor: c.line,
      borderRadius: 9,
      backgroundColor: c.sheet,
      paddingHorizontal: 13,
      paddingVertical: 11,
      marginBottom: 6,
    },
    noticeError: { borderColor: c.red },
    noticeText: { fontSize: 14, lineHeight: 20 },

    sectionTitle: { fontSize: 17, fontWeight: '600', marginBottom: 6 },
    sectionText: { fontSize: 14, lineHeight: 21, color: c.muted },
    sectionAction: { marginTop: 14 },
    divider: { height: 1, backgroundColor: c.line, marginVertical: 26 },

    failed: { flexGrow: 1, paddingHorizontal: 20, paddingBottom: 12, gap: 6 },
    failedBody: { flex: 1, justifyContent: 'center', gap: 10, paddingVertical: 24 },
    failedTitle: { fontSize: 20, fontWeight: '600', letterSpacing: -0.5, textAlign: 'center', color: c.red },
    failedText: { lineHeight: 22, color: c.muted, textAlign: 'center' },

    webviewSafeArea: { flex: 1, backgroundColor: c.bg },
    topBar: {
      flexDirection: 'row',
      alignItems: 'center',
      minHeight: 44,
      borderBottomWidth: 1,
      borderBottomColor: c.line,
    },
    topBarSide: { minWidth: 104, minHeight: 44, paddingHorizontal: 16, justifyContent: 'center' },
    topBarBack: { color: c.muted },
    topBarTitle: { flex: 1, textAlign: 'center', fontWeight: '600' },
    webview: { flex: 1, backgroundColor: c.bg },
    webviewTab: { ...StyleSheet.absoluteFill, backgroundColor: c.bg },
    webviewLoading: {
      ...StyleSheet.absoluteFill,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: c.bg,
    },
  });

const lightStyles = makeStyles(light);
const darkStyles = makeStyles(dark);
