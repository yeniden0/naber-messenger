import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AppState, KeyboardAvoidingView, Linking, Platform, Pressable, ScrollView, Share, StyleSheet, Text, TextInput, View } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import AsyncStorage from '@react-native-async-storage/async-storage';
import sodium from 'libsodium-wrappers';

const API = (process.env.EXPO_PUBLIC_API_URL || '').replace(/\/$/, '');
const APP_LINK_BASE = (process.env.EXPO_PUBLIC_APP_LINK_BASE || API).replace(/\/$/, '');
type User = { id: string; username: string; publicKey: string };
type ChatMessage = { id: string; text: string; mine: boolean; createdAt?: string };
const b64 = (bytes: Uint8Array) => sodium.to_base64(bytes, sodium.base64_variants.URLSAFE_NO_PADDING);
const unb64 = (value: string) => sodium.from_base64(value, sodium.base64_variants.URLSAFE_NO_PADDING);

export default function Home() {
  const [screen, setScreen] = useState<'login'|'register'|'recover'>('login');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [recoveryKeyInput, setRecoveryKeyInput] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [recoveryShown, setRecoveryShown] = useState('');
  const [token, setToken] = useState('');
  const [me, setMe] = useState<User|null>(null);
  const [privateKey, setPrivateKey] = useState('');
  const [target, setTarget] = useState('');
  const [pendingDeepLink, setPendingDeepLink] = useState('');
  const [peer, setPeer] = useState<User|null>(null);
  const [draft, setDraft] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const wsRef = useRef<WebSocket|null>(null);
  const tokenRef = useRef('');
  const meRef = useRef<User|null>(null);
  const privateRef = useRef('');
  const peerRef = useRef<User|null>(null);
  const busyRef = useRef(false);

  const api = useCallback(async (path: string, body?: unknown, method = 'POST', authToken = tokenRef.current) => {
    if (!API) throw new Error('Sunucu adresi ayarlanmamış. EXPO_PUBLIC_API_URL gerekli.');
    const response = await fetch(API + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(data.error || `Sunucu hatası (${response.status})`), { status: response.status });
    return data;
  }, []);

  const storeSession = async (newToken: string, user: User, secret: string) => {
    tokenRef.current = newToken; meRef.current = user; privateRef.current = secret;
    setToken(newToken); setMe(user); setPrivateKey(secret);
    await SecureStore.setItemAsync('nova_token', newToken);
    await SecureStore.setItemAsync(`nova_private_${user.username}`, secret);
  };

  const makePasswordVault = async (secret: Uint8Array, pass: string) => {
    const webCrypto = globalThis.crypto;
    if (!webCrypto?.subtle) throw new Error('Bu cihaz güvenli anahtar şifrelemesini desteklemiyor. Uygulamayı güncelleyin.');
    const salt = webCrypto.getRandomValues(new Uint8Array(16));
    const nonce = webCrypto.getRandomValues(new Uint8Array(12));
    const material = await webCrypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
    const key = await webCrypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 310000, hash: 'SHA-256' }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    const cipher = await webCrypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, Uint8Array.from(secret));
    return JSON.stringify({ v: 1, kdf: 'PBKDF2-SHA256', iterations: 310000, salt: b64(salt), nonce: b64(nonce), cipher: b64(new Uint8Array(cipher)) });
  };

  const openPasswordVault = async (vault: string, pass: string) => {
    const webCrypto = globalThis.crypto;
    if (!webCrypto?.subtle) throw new Error('Bu cihaz güvenli anahtar şifrelemesini desteklemiyor. Uygulamayı güncelleyin.');
    const v = JSON.parse(vault);
    const material = await webCrypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
    const key = await webCrypto.subtle.deriveKey({ name: 'PBKDF2', salt: unb64(v.salt), iterations: v.iterations || 310000, hash: 'SHA-256' }, material, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    try {
      return new Uint8Array(await webCrypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(v.nonce) }, key, unb64(v.cipher)));
    } catch {
      throw new Error('Şifreleme anahtarı açılamadı. Şifrenizi kontrol edin.');
    }
  };

  const getHistoryKey = async (username: string) => {
    const storageKey = `nova_history_key_${username}`;
    const storedKey = await SecureStore.getItemAsync(storageKey);
    const key = storedKey ?? b64(sodium.randombytes_buf(sodium.crypto_secretbox_KEYBYTES));
    if (!storedKey) await SecureStore.setItemAsync(storageKey, key);
    return unb64(key);
  };
  const readHistory = async (other: string): Promise<ChatMessage[]> => {
    const current = meRef.current;
    if (!current) return [];
    const storageKey = `nova_history_${current.username}_${other}`;
    const raw = await AsyncStorage.getItem(storageKey);
    if (!raw) return [];
    try {
      const record = JSON.parse(raw);
      if (record?.v === 1 && record.nonce && record.cipher) {
        const clear = sodium.crypto_secretbox_open_easy(unb64(record.cipher), unb64(record.nonce), await getHistoryKey(current.username));
        if (!clear) throw new Error('Yerel sohbet kaydı açılamadı.');
        return JSON.parse(sodium.to_string(clear));
      }
      // Eski düz metin geçmişi, ilk okumada cihaz anahtarıyla şifrelenerek dönüştürülür.
      const legacy = JSON.parse(raw) as ChatMessage[];
      await writeHistory(other, legacy);
      return legacy;
    } catch { throw new Error('Sohbet geçmişi okunamadı; yerel kayıt bozulmuş olabilir.'); }
  };
  const writeHistory = async (other: string, list: ChatMessage[]) => {
    const current = meRef.current;
    if (!current) return;
    const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
    const cipher = sodium.crypto_secretbox_easy(sodium.from_string(JSON.stringify(list.slice(-5000))), nonce, await getHistoryKey(current.username));
    await AsyncStorage.setItem(`nova_history_${current.username}_${other}`, JSON.stringify({ v: 1, nonce: b64(nonce), cipher: b64(cipher) }));
  };
  const loadHistory = async (other: string) => setMessages(await readHistory(other));
  const saveMessage = async (other: string, item: ChatMessage) => {
    const current = meRef.current;
    if (!current) return;
    const list = await readHistory(other);
    if (!list.some(x => x.id === item.id)) {
      list.push(item);
      const latest = list.slice(-5000);
      await writeHistory(other, latest);
      if (peerRef.current?.username === other) setMessages(latest);
    }
  };

  const receivePacket = useCallback(async (packet: any) => {
    try {
      const current = meRef.current;
      const secret = privateRef.current;
      if (!current || !secret || typeof packet.id !== 'string') return;
      const clear = sodium.crypto_box_seal_open(unb64(packet.ciphertext), unb64(current.publicKey), unb64(secret));
      if (!clear) throw new Error('Şifre çözme başarısız.');
      const text = sodium.to_string(clear);
      await saveMessage(packet.from, { id: packet.id, text, mine: false, createdAt: packet.createdAt });
      if (wsRef.current?.readyState === WebSocket.OPEN) wsRef.current.send(JSON.stringify({ type: 'ack', id: packet.id }));
      else await api(`/api/messages/${packet.id}/ack`, undefined, 'POST');
    } catch (error: any) {
      console.warn('Naber incoming message:', error?.message || error);
    }
  }, [api]);

  const syncPending = useCallback(async () => {
    if (!tokenRef.current || busyRef.current) return;
    busyRef.current = true;
    try {
      const result = await api('/api/messages/pending', undefined, 'GET');
      for (const item of result.messages || []) await receivePacket({ ...item, from: item.sender });
    } catch (error) { console.warn('Naber sync:', error); }
    finally { busyRef.current = false; }
  }, [api, receivePacket]);

  const connectSocket = useCallback((sessionToken: string) => {
    if (!API) return;
    wsRef.current?.close();
    const socketUrl = API.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:') + `/ws?token=${encodeURIComponent(sessionToken)}`;
    const socket = new WebSocket(socketUrl);
    wsRef.current = socket;
    socket.onmessage = event => {
      try { const packet = JSON.parse(String(event.data)); if (packet.type === 'message') void receivePacket(packet); }
      catch (error) { console.warn('Naber socket packet:', error); }
    };
    socket.onopen = () => { void syncPending(); };
    socket.onerror = () => { /* Bağlantı yoksa bekleyen mesajlar sonraki eşitlemede alınır. */ };
  }, [receivePacket, syncPending]);

  useEffect(() => {
    let active = true;
    (async () => {
      await sodium.ready;
      const savedToken = await SecureStore.getItemAsync('nova_token');
      if (!savedToken || !active) return;
      try {
        const user = await api('/api/me', undefined, 'GET', savedToken);
        const key = await SecureStore.getItemAsync(`nova_private_${user.username}`);
        if (!key || !active) return;
        await storeSession(savedToken, user, key);
        connectSocket(savedToken);
      } catch (error) {
        if (active && (error as { status?: number })?.status === 401) {
          await SecureStore.deleteItemAsync('nova_token');
        }
      }
    })();
    const timer = setInterval(() => { if (AppState.currentState === 'active') void syncPending(); }, 12000);
    return () => { active = false; clearInterval(timer); wsRef.current?.close(); };
  }, [api, connectSocket, syncPending]);

  const register = async () => {
    try {
      await sodium.ready;
      const kp = sodium.crypto_box_keypair();
      const recoveryBytes = sodium.randombytes_buf(32);
      const recoveryKey = b64(recoveryBytes);
      const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
      const recoveryVault = JSON.stringify({ nonce: b64(nonce), cipher: b64(sodium.crypto_secretbox_easy(kp.privateKey, nonce, recoveryBytes)) });
      const passwordVault = await makePasswordVault(kp.privateKey, password);
      const result = await api('/api/register', { username: username.trim().toLowerCase(), password, publicKey: b64(kp.publicKey), recoveryKey, recoveryVault, passwordVault }, 'POST', '');
      await storeSession(result.token, result.user, b64(kp.privateKey));
      setRecoveryShown(recoveryKey);
      connectSocket(result.token);
    } catch (error: any) { Alert.alert('Naber', error.message); }
  };

  const login = async () => {
    try {
      await sodium.ready;
      const result = await api('/api/login', { username: username.trim().toLowerCase(), password }, 'POST', '');
      let secret: string | null = null;
      if (result.passwordVault) {
        secret = b64(await openPasswordVault(result.passwordVault, password));
      } else {
        secret = await SecureStore.getItemAsync(`nova_private_${result.user.username}`);
        if (secret) {
          const passwordVault = await makePasswordVault(unb64(secret), password);
          await api('/api/keys/password-vault', { passwordVault }, 'POST', result.token);
        }
      }
      if (!secret) { Alert.alert('Özel anahtar bulunamadı', 'Bu cihazda şifreleme anahtarı yok. Hesap kurtarma ekranından kurtarma anahtarınızla hesabı kurtarın.'); return; }
      await storeSession(result.token, result.user, secret);
      connectSocket(result.token);
    } catch (error: any) { Alert.alert('Naber', error.message); }
  };

  const recover = async () => {
    try {
      await sodium.ready;
      const name = username.trim().toLowerCase();
      const vaultData = await api(`/api/recovery-vault/${encodeURIComponent(name)}`, undefined, 'GET', '');
      const vault = JSON.parse(vaultData.recoveryVault);
      const recoveryBytes = unb64(recoveryKeyInput.trim());
      const privateBytes = sodium.crypto_secretbox_open_easy(unb64(vault.cipher), unb64(vault.nonce), recoveryBytes);
      if (!privateBytes) throw new Error('Kurtarma anahtarı yanlış.');
      const passwordVault = await makePasswordVault(privateBytes, newPassword);
      const result = await api('/api/recover', { username: name, recoveryKey: recoveryKeyInput.trim(), newPassword, passwordVault }, 'POST', '');
      await storeSession(result.token, result.user, b64(privateBytes));
      connectSocket(result.token);
      setScreen('login');
      Alert.alert('Naber', 'Hesabın kurtarıldı ve bu cihazda oturum açıldı.');
    } catch (error: any) { Alert.alert('Hesap kurtarma', error.message); }
  };

  const openChat = async (name = target) => {
    try {
      const normalized = name.trim().replace(/^@/, '').toLowerCase();
      if (!normalized) return;
      const user = await api(`/api/users/${encodeURIComponent(normalized)}`, undefined, 'GET');
      if (user.username === meRef.current?.username) throw new Error('Kendi hesabınla sohbet açamazsın.');
      peerRef.current = user; setPeer(user); setTarget(user.username);
      await loadHistory(user.username);
      await syncPending();
    } catch (error: any) { Alert.alert('Naber', error.message); }
  };

  useEffect(() => {
    const acceptLink = (rawUrl: string) => {
      try {
        const parsed = new URL(rawUrl);
        let usernameFromLink = '';
        if (parsed.protocol === 'naber:' && parsed.hostname === 'user') usernameFromLink = decodeURIComponent(parsed.pathname.replace(/^\//, '')).trim();
        else if (parsed.protocol === 'https:' && parsed.pathname.startsWith('/u/')) usernameFromLink = decodeURIComponent(parsed.pathname.slice(3)).trim();
        if (usernameFromLink) setPendingDeepLink(usernameFromLink);
      } catch { /* Geçersiz bağlantı yok sayılır. */ }
    };
    void Linking.getInitialURL().then(url => { if (url) acceptLink(url); });
    const subscription = Linking.addEventListener('url', event => acceptLink(event.url));
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    if (me && pendingDeepLink) {
      const name = pendingDeepLink;
      setPendingDeepLink('');
      setTarget(name);
      void openChat(name);
    }
  }, [me, pendingDeepLink]);

  const send = async () => {
    try {
      const currentPeer = peerRef.current;
      const current = meRef.current;
      const text = draft.trim();
      if (!currentPeer || !current || !text) return;
      if (!privateRef.current) throw new Error('Bu cihazda özel anahtar açık değil. Kurtarma anahtarıyla hesabınızı kurtarın.');
      const plain = sodium.from_string(text);
      const encrypted = sodium.crypto_box_seal(plain, unb64(currentPeer.publicKey));
      const senderEncrypted = sodium.crypto_box_seal(plain, unb64(current.publicKey));
      const result = await api('/api/messages', { to: currentPeer.username, ciphertext: b64(encrypted), senderCiphertext: b64(senderEncrypted) });
      await saveMessage(currentPeer.username, { id: result.id, text, mine: true, createdAt: result.createdAt });
      setDraft('');
    } catch (error: any) { Alert.alert('Mesaj gönderilemedi', error.message); }
  };

  const logout = async () => {
    try { await api('/api/logout'); } catch { /* Oturum sunucuda zaten kapanmış olabilir. */ }
    wsRef.current?.close();
    await SecureStore.deleteItemAsync('nova_token');
    tokenRef.current = ''; meRef.current = null; privateRef.current = ''; peerRef.current = null;
    setToken(''); setMe(null); setPrivateKey(''); setPeer(null); setMessages([]); setPassword('');
  };

  if (recoveryShown) return <View style={s.root}><Text style={s.logo}>NBR</Text><Text style={s.title}>Kurtarma anahtarın</Text><Text style={s.body}>Bu anahtarı güvenli bir yere yaz. Telefonunu kaybedersen hesabını ve şifreleme anahtarını kurtarmak için gerekecek. Bu anahtar tekrar gösterilemez.</Text><View style={s.keyBox}><Text selectable style={s.keyText}>{recoveryShown}</Text></View><Pressable style={s.button} onPress={() => { setRecoveryShown(''); Alert.alert('Naber', 'Anahtarı güvenli bir yere kaydettiğinden emin ol.'); }}><Text style={s.buttonText}>Kaydettim, devam et</Text></Pressable></View>;

  if (!me) return <KeyboardAvoidingView style={s.root} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
    <Text style={s.logo}>NBR</Text><Text style={s.tagline}>Telefon numarası yok. E-posta yok.</Text>
    <View style={s.tabs}><Text onPress={() => setScreen('login')} style={[s.tab, screen === 'login' && s.activeTab]}>Giriş</Text><Text onPress={() => setScreen('register')} style={[s.tab, screen === 'register' && s.activeTab]}>Hesap oluştur</Text><Text onPress={() => setScreen('recover')} style={[s.tab, screen === 'recover' && s.activeTab]}>Kurtarma</Text></View>
    <TextInput style={s.input} placeholder="Kullanıcı adı" autoCapitalize="none" autoCorrect={false} value={username} onChangeText={setUsername}/>
    {screen !== 'recover' ? <TextInput style={s.input} placeholder="Şifre (en az 12 karakter)" secureTextEntry value={password} onChangeText={setPassword}/> : <>
      <TextInput style={s.input} placeholder="Kurtarma anahtarı" autoCapitalize="none" value={recoveryKeyInput} onChangeText={setRecoveryKeyInput}/>
      <TextInput style={s.input} placeholder="Yeni şifre (en az 12 karakter)" secureTextEntry value={newPassword} onChangeText={setNewPassword}/>
    </>}
    <Pressable style={s.button} onPress={screen === 'register' ? register : screen === 'recover' ? recover : login}><Text style={s.buttonText}>{screen === 'register' ? 'Hesap oluştur' : screen === 'recover' ? 'Hesabı kurtar' : 'Giriş yap'}</Text></Pressable>
    <Text style={s.note}>Kullanıcı adı 3–24 karakter; şifre en az 12 karakter olmalıdır.</Text>
  </KeyboardAvoidingView>;

  return <KeyboardAvoidingView style={s.root} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
    <View style={s.top}><View><Text style={s.logo}>NBR</Text><Text style={s.small}>@{me.username}</Text></View><Pressable onPress={logout}><Text style={s.logout}>Çıkış</Text></Pressable></View>
    <View style={s.shareRow}><Text style={s.small}>Kişisel bağlantın hazır</Text><Pressable onPress={() => Share.share({ message: `Naber’de benimle sohbet et: ${APP_LINK_BASE ? `${APP_LINK_BASE}/u/${me?.username}` : `naber://user/${me?.username}`}` })}><Text style={s.link}>Bağlantıyı paylaş</Text></Pressable></View>
    <View style={s.searchRow}><TextInput style={[s.input, { flex: 1, marginBottom: 0 }]} placeholder="Kullanıcı adıyla sohbet bul" autoCapitalize="none" value={target} onChangeText={setTarget}/><Pressable style={s.smallButton} onPress={() => openChat()}><Text style={s.buttonText}>Aç</Text></Pressable></View>
    {peer ? <><Text style={s.heading}>@{peer.username}</Text><ScrollView style={s.chat} contentContainerStyle={{ paddingBottom: 12 }}>{messages.map(item => <View key={item.id} style={[s.bubble, item.mine ? s.mine : s.theirs]}><Text style={s.messageText}>{item.text}</Text></View>)}</ScrollView><View style={s.sendRow}><TextInput style={[s.input, { flex: 1, marginBottom: 0 }]} placeholder="Mesaj yaz" value={draft} onChangeText={setDraft} multiline/><Pressable style={s.smallButton} onPress={send}><Text style={s.buttonText}>Gönder</Text></Pressable></View></> : <View style={s.empty}><Text style={s.body}>Sohbet başlatmak için kullanıcı adını yaz.</Text></View>}
    <Text style={s.note}>Mesajlar cihazında saklanır. Teslim edilmemiş şifreli mesajlar alıcı teslim alana kadar sunucuda bekler.</Text>
  </KeyboardAvoidingView>;
}

const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#f5f6fa', padding: 22, paddingTop: Platform.OS === 'ios' ? 68 : 42 },
  logo: { fontSize: 36, fontWeight: '900', color: '#5268ee', letterSpacing: 1 },
  tagline: { color: '#687086', marginBottom: 24 },
  title: { fontSize: 23, fontWeight: '800', marginVertical: 18, color: '#202438' },
  body: { color: '#5d6478', lineHeight: 22 },
  tabs: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 14 },
  tab: { paddingVertical: 10, color: '#687086', fontWeight: '600' },
  activeTab: { color: '#5268ee', borderBottomWidth: 2, borderBottomColor: '#5268ee' },
  input: { backgroundColor: '#fff', borderWidth: 1, borderColor: '#dfe3ed', borderRadius: 12, padding: 14, marginBottom: 10, color: '#202438' },
  button: { backgroundColor: '#5268ee', padding: 15, borderRadius: 12, alignItems: 'center', marginTop: 8 },
  buttonText: { color: '#fff', fontWeight: '800' },
  note: { color: '#8a90a1', fontSize: 11, marginTop: 18, lineHeight: 17 },
  keyBox: { backgroundColor: '#fff', borderRadius: 12, padding: 16, borderWidth: 1, borderColor: '#dfe3ed', marginVertical: 18 },
  keyText: { color: '#202438', fontSize: 16, fontWeight: '700' },
  top: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  small: { color: '#687086', fontSize: 13 },
  logout: { color: '#d34d4d', fontWeight: '700', padding: 10 },
  shareRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 12 },
  link: { color: '#5268ee', fontWeight: '700' },
  searchRow: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  smallButton: { backgroundColor: '#5268ee', borderRadius: 11, paddingHorizontal: 17, paddingVertical: 14, marginBottom: 10 },
  heading: { fontSize: 19, fontWeight: '800', color: '#202438', marginVertical: 10 },
  chat: { flex: 1, backgroundColor: '#edf0f7', borderRadius: 14, padding: 10 },
  bubble: { maxWidth: '85%', padding: 11, borderRadius: 13, marginVertical: 4 },
  mine: { alignSelf: 'flex-end', backgroundColor: '#dce2ff' },
  theirs: { alignSelf: 'flex-start', backgroundColor: '#fff' },
  messageText: { color: '#202438', fontSize: 15 },
  sendRow: { flexDirection: 'row', gap: 8, alignItems: 'flex-end', marginTop: 10 },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center' }
});
