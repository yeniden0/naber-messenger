import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AppState, Image, KeyboardAvoidingView, Linking, Platform, Pressable, ScrollView, Share, StyleSheet, Text, TextInput, View } from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import * as FileSystem from 'expo-file-system/legacy';
import { VideoView, useVideoPlayer } from 'expo-video';
import { Image as ImageCompressor, Video as VideoCompressor } from 'react-native-compressor';
import * as SecureStore from 'expo-secure-store';
import AsyncStorage from '@react-native-async-storage/async-storage';
import sodium from 'libsodium-wrappers';
import Svg, { Path, Rect } from 'react-native-svg';

const API = (process.env.EXPO_PUBLIC_API_URL || '').replace(/\/$/, '');
const APP_LINK_BASE = (process.env.EXPO_PUBLIC_APP_LINK_BASE || API).replace(/\/$/, '');

type User = { id: string; username: string; publicKey: string };
type ChatMessage = { id: string; text: string; mine: boolean; createdAt?: string };

type Room = { id: string; name?: string; title?: string; memberCount: number; createdAt?: string };
type RoomMember = { id: string; username: string; publicKey: string };
type RoomMode = 'direct' | 'groups' | 'topics';

function NativeVideo({ uri }: { uri: string }) {
  const player = useVideoPlayer(uri, instance => { instance.loop = false; });
  return <VideoView player={player} nativeControls contentFit="contain" style={{ width: 260, height: 190, borderRadius: 12, marginTop: 8 }} />;
}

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
  const [mediaUris, setMediaUris] = useState<Record<string, string>>({});
  const [mediaBusy, setMediaBusy] = useState(false);

  const [roomMode, setRoomMode] = useState<RoomMode>('direct');
  const [groups, setGroups] = useState<Room[]>([]);
  const [topics, setTopics] = useState<Room[]>([]);
  const [activeRoom, setActiveRoom] = useState<Room | null>(null);
  const [roomMembers, setRoomMembers] = useState<RoomMember[]>([]);
  const [roomMessages, setRoomMessages] = useState<ChatMessage[]>([]);
  const [roomName, setRoomName] = useState('');
  const [memberNames, setMemberNames] = useState('');
  const [roomDraft, setRoomDraft] = useState('');
  const [roomBusy, setRoomBusy] = useState(false);

  const wsRef = useRef<WebSocket|null>(null);
  const tokenRef = useRef('');
  const meRef = useRef<User|null>(null);
  const privateRef = useRef('');
  const peerRef = useRef<User|null>(null);
  const busyRef = useRef(false);

  const roomRef = useRef<{ mode: 'groups'|'topics'; id: string } | null>(null);

  const api = useCallback(async (path: string, body?: unknown, method = 'POST', authToken = tokenRef.current) => {
    if (!API) throw new Error('Sunucu adresi ayarlanmamış. EXPO_PUBLIC_API_URL gerekli.');

    const response = await fetch(API + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(authToken ? { Authorization: `Bearer ${authToken}` } : {})
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Sunucu hatası (${response.status})`);
    return data;
  }, []);

  const loadNativeMedia = useCallback(async (item: ChatMessage) => {
    try {
      const payload = JSON.parse(item.text);
      if (!['image','video'].includes(payload?.type) || !payload.mediaId || !payload.key || !payload.nonce || mediaUris[item.id]) return;
      const metadata = await api('/api/media/' + encodeURIComponent(payload.mediaId), undefined, 'GET');
      const encryptedPath = (FileSystem.cacheDirectory || '') + 'naber-' + payload.mediaId + '.enc';
      await FileSystem.downloadAsync(metadata.downloadUrl, encryptedPath);
      const encryptedBase64 = await FileSystem.readAsStringAsync(encryptedPath, { encoding: FileSystem.EncodingType.Base64 });
      const encrypted = sodium.from_base64(encryptedBase64, sodium.base64_variants.ORIGINAL);
      const clear = sodium.crypto_secretbox_open_easy(encrypted, unb64(payload.nonce), unb64(payload.key));
      if (!clear) throw new Error('Medya şifresi doğrulanamadı.');
      const extension = payload.type === 'video' ? '.mp4' : (payload.mime === 'image/png' ? '.png' : '.jpg');
      const localPath = (FileSystem.cacheDirectory || '') + 'naber-' + payload.mediaId + extension;
      await FileSystem.writeAsStringAsync(localPath, sodium.to_base64(clear, sodium.base64_variants.ORIGINAL), { encoding: FileSystem.EncodingType.Base64 });
      setMediaUris(previous => ({ ...previous, [item.id]: localPath }));
    } catch (error: any) {
      console.warn('NABER media download:', error?.message || error);
    }
  }, [api, mediaUris]);

  const sendMedia = async (kind: 'image' | 'video') => {
    const currentPeer = peerRef.current;
    const current = meRef.current;
    const active = roomRef.current;
    if ((!currentPeer && !active) || !current) { Alert.alert('NABER', 'Önce bir sohbet açın.'); return; }
    if (mediaBusy) return;
    setMediaBusy(true);
    try {
      await sodium.ready;
      const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!permission.granted) throw new Error('Fotoğraf ve video erişim izni verilmedi.');
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: kind === 'image' ? ['images'] : ['videos'],
        quality: 0.75,
        videoQuality: ImagePicker.UIImagePickerControllerQualityType.Medium,
        allowsEditing: false,
        exif: false
      });
      if (result.canceled || !result.assets?.length) return;
      const asset = result.assets[0];
      if (!asset.mimeType?.startsWith(kind === 'video' ? 'video/' : 'image/')) throw new Error('Seçilen dosya türü desteklenmiyor.');
      if (!privateRef.current) throw new Error('Bu cihazda özel anahtar açık değil.');
      const uploadUri = kind === 'video'
        ? await VideoCompressor.compress(asset.uri, { compressionMethod: 'auto', preserveMetadata: false }, () => {})
        : await ImageCompressor.compress(asset.uri, { compressionMethod: 'auto', maxWidth: 2560, maxHeight: 2560, quality: 0.85 });
      const fileInfo = await FileSystem.getInfoAsync(uploadUri);
      const size = fileInfo.exists && 'size' in fileInfo ? fileInfo.size : (asset.fileSize || 0);
      const max = kind === 'video' ? 100 * 1024 * 1024 : 25 * 1024 * 1024;
      if (!size || size > max) throw new Error(kind === 'video' ? 'Otomatik sıkıştırma sonrasında video 100 MB sınırını aşıyor.' : 'Optimize edilen fotoğraf 25 MB sınırını aşıyor.');
      const mimeType = kind === 'video' ? 'video/mp4' : 'image/jpeg';
      const fileName = (asset.fileName || (kind === 'video' ? 'naber-video.mp4' : 'naber-fotograf.jpg')).replace(/\\.[^.]+$/, kind === 'video' ? '.mp4' : '.jpg');
      const initialized = await api('/api/media/init', {
        ...(active ? (active.mode === 'groups' ? { groupId: active.id } : { topicId: active.id }) : { to: currentPeer!.username }),
        fileName,
        mimeType,
        mediaType: kind,
        sizeBytes: size,
        ...(kind === 'video' && asset.duration ? { durationSeconds: asset.duration / 1000 } : {})
      });
      const sourceBase64 = await FileSystem.readAsStringAsync(uploadUri, { encoding: FileSystem.EncodingType.Base64 });
      const sourceBytes = sodium.from_base64(sourceBase64, sodium.base64_variants.ORIGINAL);
      const key = sodium.randombytes_buf(sodium.crypto_secretbox_KEYBYTES);
      const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
      const encrypted = sodium.crypto_secretbox_easy(sourceBytes, nonce, key);
      const encryptedPath = (FileSystem.cacheDirectory || '') + 'naber-upload-' + initialized.id + '.bin';
      await FileSystem.writeAsStringAsync(encryptedPath, sodium.to_base64(encrypted, sodium.base64_variants.ORIGINAL), { encoding: FileSystem.EncodingType.Base64 });
      const upload = await FileSystem.uploadAsync(API + '/api' + initialized.uploadPath, encryptedPath, {
        httpMethod: 'PUT',
        uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
        headers: { Authorization: 'Bearer ' + tokenRef.current, 'Content-Type': 'application/octet-stream' }
      });
      if (upload.status < 200 || upload.status >= 300) throw new Error('Şifreli medya yüklenemedi (' + upload.status + ').');
      await api('/api/media/' + initialized.id + '/complete', {});
      const envelope = JSON.stringify({
        type: kind, mediaId: initialized.id, name: fileName,
        mime: mimeType, size, key: b64(key), nonce: b64(nonce), duration: asset.duration ? asset.duration / 1000 : undefined
      });
      const plain = sodium.from_string(envelope);
      let item: ChatMessage;
      if (active) {
        const membersResult = await api(`/api/${active.mode}/${active.id}/members`, undefined, 'GET');
        const recipients: RoomMember[] = membersResult.members || [];
        const ciphertexts: Record<string,string> = {};
        for (const member of recipients) ciphertexts[member.id] = b64(sodium.crypto_box_seal(plain, unb64(member.publicKey)));
        const sent = await api(`/api/${active.mode}/${active.id}/messages`, { ciphertexts });
        item = { id: sent.id, text: envelope, mine: true, createdAt: sent.createdAt };
        setRoomMembers(recipients);
        setRoomMessages(previous => [...previous, item].slice(-300));
      } else {
        const sent = await api('/api/messages', {
          to: currentPeer!.username,
          ciphertext: b64(sodium.crypto_box_seal(plain, unb64(currentPeer!.publicKey))),
          senderCiphertext: b64(sodium.crypto_box_seal(plain, unb64(current.publicKey)))
        });
        item = { id: sent.id, text: envelope, mine: true, createdAt: sent.createdAt };
        await saveMessage(currentPeer!.username, item);
      }
      await loadNativeMedia(item);
    } catch (error: any) {
      Alert.alert('Medya gönderilemedi', error?.message || 'Bilinmeyen hata.');
    } finally {
      setMediaBusy(false);
    }
  };

  const storeSession = async (newToken: string, user: User, secret: string) => {
    tokenRef.current = newToken;
    meRef.current = user;
    privateRef.current = secret;

    setToken(newToken);
    setMe(user);
    setPrivateKey(secret);

    await SecureStore.setItemAsync('naber_token', newToken);
    await SecureStore.setItemAsync(`naber_private_${user.username}`, secret);
  };

  const makePasswordVault = async (secret: Uint8Array, pass: string) => {
    const webCrypto = globalThis.crypto;
    if (!webCrypto?.subtle) throw new Error('Bu cihaz güvenli anahtar şifrelemesini desteklemiyor. Uygulamayı güncelleyin.');
    const salt = webCrypto.getRandomValues(new Uint8Array(16));
    const nonce = webCrypto.getRandomValues(new Uint8Array(12));
    const material = await webCrypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
    const key = await webCrypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 310000, hash: 'SHA-256' }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    const cipher = await webCrypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, secret as unknown as BufferSource);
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
    const storageKey = `naber_history_key_${username}`;
    const storedKey = await SecureStore.getItemAsync(storageKey);
    const key = storedKey ?? b64(sodium.randombytes_buf(sodium.crypto_secretbox_KEYBYTES));

    if (!storedKey) {
      await SecureStore.setItemAsync(storageKey, key);
    }

    return unb64(key);
  };

  const readHistory = async (other: string): Promise<ChatMessage[]> => {
    const current = meRef.current;
    if (!current) return [];

    const storageKey = `naber_history_${current.username}_${other}`;
    const raw = await AsyncStorage.getItem(storageKey);
    if (!raw) return [];

    try {
      const record = JSON.parse(raw);

      if (record?.v === 1 && record.nonce && record.cipher) {
        const clear = sodium.crypto_secretbox_open_easy(
          unb64(record.cipher),
          unb64(record.nonce),
          await getHistoryKey(current.username)
        );

        if (!clear) throw new Error('Yerel sohbet kaydı açılamadı.');
        return JSON.parse(sodium.to_string(clear));
      }

      const legacy = JSON.parse(raw) as ChatMessage[];
      await writeHistory(other, legacy);
      return legacy;
    } catch {
      throw new Error('Sohbet geçmişi okunamadı; yerel kayıt bozulmuş olabilir.');
    }
  };

  const writeHistory = async (other: string, list: ChatMessage[]) => {
    const current = meRef.current;
    if (!current) return;

    const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
    const cipher = sodium.crypto_secretbox_easy(
      sodium.from_string(JSON.stringify(list.slice(-5000))),
      nonce,
      await getHistoryKey(current.username)
    );

    await AsyncStorage.setItem(
      `naber_history_${current.username}_${other}`,
      JSON.stringify({ v: 1, nonce: b64(nonce), cipher: b64(cipher) })
    );
  };

  const loadHistory = async (other: string) => {

    const history = await readHistory(other);
    setMessages(history);
    for (const item of history) void loadNativeMedia(item);
  };

  const saveMessage = async (other: string, item: ChatMessage) => {
    const current = meRef.current;
    if (!current) return;

    const list = await readHistory(other);

    if (!list.some(x => x.id === item.id)) {
      list.push(item);
      const latest = list.slice(-5000);
      await writeHistory(other, latest);

      if (peerRef.current?.username === other) setMessages(latest);
      void loadNativeMedia(item);
    }
  };

  const receivePacket = useCallback(async (packet: any) => {
    try {
      const current = meRef.current;
      const secret = privateRef.current;

      if (!current || !secret || typeof packet.id !== 'string') return;

      const clear = sodium.crypto_box_seal_open(
        unb64(packet.ciphertext),
        unb64(current.publicKey),
        unb64(secret)
      );

      if (!clear) throw new Error('Şifre çözme başarısız.');

      const text = sodium.to_string(clear);

      await saveMessage(packet.from, {
        id: packet.id,
        text,
        mine: false,
        createdAt: packet.createdAt
      });

      if (wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: 'ack', id: packet.id }));
      } else {
        await api(`/api/messages/${packet.id}/ack`, undefined, 'POST');
      }
    } catch (error: any) {
      console.warn('NABER incoming message:', error?.message || error);
    }
  }, [api]);

  const syncPending = useCallback(async () => {
    if (!tokenRef.current || busyRef.current) return;

    busyRef.current = true;

    try {
      const result = await api('/api/messages/pending', undefined, 'GET');

      for (const item of result.messages || []) {
        await receivePacket({ ...item, from: item.sender });
      }
    } catch (error) {
      console.warn('NABER sync:', error);
    } finally {
      busyRef.current = false;
    }
  }, [api, receivePacket]);

  const connectSocket = useCallback((sessionToken: string) => {
    if (!API) return;

    wsRef.current?.close();

    const socketUrl = API
      .replace(/^https:/, 'wss:')
      .replace(/^http:/, 'ws:') +
      `/ws?token=${encodeURIComponent(sessionToken)}`;

    const socket = new WebSocket(socketUrl);
    wsRef.current = socket;

    socket.onmessage = event => {
      try {
        const packet = JSON.parse(String(event.data));
        if (packet.type === 'message') void receivePacket(packet);
        if (packet.type === 'group_message') {
          const current = meRef.current;
          const active = roomRef.current;
          if (current && active?.mode === 'groups' && active.id === packet.groupId) {
            const clear = sodium.crypto_box_seal_open(unb64(packet.ciphertext), unb64(current.publicKey), unb64(privateRef.current));
            if (clear) {
              const incoming: ChatMessage = { id: packet.id, text: sodium.to_string(clear), mine: false, createdAt: packet.createdAt };
              setRoomMessages(previous => previous.some(x => x.id === packet.id) ? previous : [...previous, incoming].slice(-300));
              void loadNativeMedia(incoming);
            }
          }
        }
      } catch (error) {
        console.warn('NABER socket packet:', error);
      }
    };

    socket.onopen = () => {
      void syncPending();
    };

    socket.onerror = () => {
      // Bağlantı yoksa sonraki eşitlemede bekleyen mesajlar alınır.
    };
  }, [receivePacket, syncPending]);

  useEffect(() => {
    let active = true;

    (async () => {
      await sodium.ready;

      const savedToken = await SecureStore.getItemAsync('naber_token');
      if (!savedToken || !active) return;

      try {
        const user = await api('/api/me', undefined, 'GET', savedToken);
        const key = await SecureStore.getItemAsync(`naber_private_${user.username}`);

        if (!key || !active) return;

        await storeSession(savedToken, user, key);
        connectSocket(savedToken);
      } catch {
        await SecureStore.deleteItemAsync('naber_token');
      }
    })();

    const timer = setInterval(() => {
      if (AppState.currentState === 'active') void syncPending();
    }, 12000);

    return () => {
      active = false;
      clearInterval(timer);
      wsRef.current?.close();
    };
  }, [api, connectSocket, syncPending]);


  const refreshRooms = useCallback(async () => {
    if (!tokenRef.current) return;
    try {
      const [g, t] = await Promise.all([
        api('/api/groups', undefined, 'GET'),
        api('/api/topics', undefined, 'GET')
      ]);
      setGroups(g.groups || []);
      setTopics(t.topics || []);
    } catch (error: any) {
      console.warn('NABER rooms:', error?.message || error);
    }
  }, [api]);

  useEffect(() => { if (me) void refreshRooms(); }, [me, refreshRooms]);

  const openRoom = async (mode: 'groups'|'topics', room: Room) => {
    try {
      setRoomBusy(true);
      const membersResult = await api(`/api/${mode}/${room.id}/members`, undefined, 'GET');
      const memberList: RoomMember[] = membersResult.members || [];
      const history = await api(`/api/${mode}/${room.id}/messages`, undefined, 'GET');
      const current = meRef.current;
      if (!current) return;
      const decoded: ChatMessage[] = [];
      for (const row of history.messages || []) {
        try {
          const clear = sodium.crypto_box_seal_open(unb64(row.ciphertext), unb64(current.publicKey), unb64(privateRef.current));
          if (!clear) continue;
          decoded.push({ id: row.id, text: sodium.to_string(clear), mine: row.sender === current.username, createdAt: row.createdAt });
        } catch {}
      }
      roomRef.current = { mode, id: room.id };
      setActiveRoom(room);
      setRoomMembers(memberList);
      setRoomMessages(decoded);
      for (const item of decoded) void loadNativeMedia(item);
      setRoomDraft('');
      setPeer(null);
      peerRef.current = null;
    } catch (error: any) {
      Alert.alert('Sohbet açılamadı', error.message || 'Grup/konu yüklenemedi.');
    } finally {
      setRoomBusy(false);
    }
  };

  const createRoom = async () => {
    const name = roomName.trim();
    if (!name) { Alert.alert('NABER', 'Grup veya konu adını girin.'); return; }
    const members = [...new Set(memberNames.split(/[ ,;]+/).map(x => x.trim().replace(/^@/, '').toLowerCase()).filter(Boolean))];
    try {
      setRoomBusy(true);
      if (roomMode === 'direct') throw new Error('Önce Gruplar veya Konular sekmesini seçin.');
      const mode: 'groups' | 'topics' = roomMode === 'groups' ? 'groups' : 'topics';
      if (mode === 'groups' && members.length === 0) throw new Error('Grup oluşturmak için en az bir kullanıcı adı ekleyin.');
      const result = await api(mode === 'groups' ? '/api/groups' : '/api/topics', mode === 'groups' ? { name, members } : { title: name, members });
      setRoomName('');
      setMemberNames('');
      await refreshRooms();
      const created: Room = { id: result.id, name: result.name, title: result.title, memberCount: result.members?.length || 1 };
      await openRoom(mode, created);
    } catch (error: any) {
      Alert.alert('Oluşturulamadı', error.message || 'İşlem başarısız.');
    } finally {
      setRoomBusy(false);
    }
  };

  const sendRoomText = async () => {
    const room = roomRef.current;
    const current = meRef.current;
    const text = roomDraft.trim();
    if (!room || !current || !text || !roomMembers.length) return;
    try {
      if (!privateRef.current) throw new Error('Özel anahtar bulunamadı.');
      const ciphertexts: Record<string,string> = {};
      for (const member of roomMembers) {
        ciphertexts[member.id] = b64(sodium.crypto_box_seal(sodium.from_string(text), unb64(member.publicKey)));
      }
      const result = await api(`/api/${room.mode}/${room.id}/messages`, { ciphertexts });
      setRoomMessages(previous => [...previous, { id: result.id, text, mine: true, createdAt: result.createdAt }].slice(-300));
      setRoomDraft('');
    } catch (error: any) {
      Alert.alert('Mesaj gönderilemedi', error.message || 'Sunucu hatası.');
    }
  };

  const addTopicMembers = async () => {
    const room = roomRef.current;
    if (!room || room.mode !== 'topics') { Alert.alert('NABER', 'Katılımcı eklemek için bir konu sohbeti açın.'); return; }
    const names = [...new Set(memberNames.split(/[ ,;]+/).map(x => x.trim().replace(/^@/, '').toLowerCase()).filter(Boolean))];
    if (!names.length) { Alert.alert('NABER', 'Eklenecek kullanıcı adını yazın.'); return; }
    try {
      const result = await api(`/api/topics/${room.id}/members`, { members: names });
      setRoomMembers(result.members || []);
      setMemberNames('');
      Alert.alert('NABER', 'Katılımcılar eklendi. Yeni katılımcılar bundan sonraki mesajları alır.');
    } catch (error: any) { Alert.alert('Katılımcı eklenemedi', error.message || 'İşlem başarısız.'); }
  };

  const syncActiveRoom = useCallback(async () => {
    const room = roomRef.current;
    const current = meRef.current;
    if (!room || !current || room.mode !== 'topics') return;
    try {
      const result = await api(`/api/topics/${room.id}/messages`, undefined, 'GET');
      const decoded: ChatMessage[] = [];
      for (const row of result.messages || []) {
        try {
          const clear = sodium.crypto_box_seal_open(unb64(row.ciphertext), unb64(current.publicKey), unb64(privateRef.current));
          if (clear) decoded.push({ id: row.id, text: sodium.to_string(clear), mine: row.sender === current.username, createdAt: row.createdAt });
        } catch {}
      }
      setRoomMessages(decoded);
      for (const item of decoded) void loadNativeMedia(item);
    } catch {}
  }, [api, loadNativeMedia]);

  useEffect(() => {
    if (!activeRoom || roomRef.current?.mode !== 'topics') return;
    const timer = setInterval(() => { if (AppState.currentState === 'active') void syncActiveRoom(); }, 7000);
    return () => clearInterval(timer);
  }, [activeRoom, syncActiveRoom]);

  const register = async () => {

    if (password.length < 6) { Alert.alert('NABER', 'Şifre en az 6 karakter olmalı.'); return; }
    try {
      await sodium.ready;

      const kp = sodium.crypto_box_keypair();
      const recoveryBytes = sodium.randombytes_buf(32);
      const recoveryKey = b64(recoveryBytes);
      const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);

      const recoveryVault = JSON.stringify({
        nonce: b64(nonce),
        cipher: b64(sodium.crypto_secretbox_easy(kp.privateKey, nonce, recoveryBytes))
      });

      const passwordVault = await makePasswordVault(kp.privateKey, password);
      const result = await api('/api/register', {
        username: username.trim().toLowerCase(),
        password,
        publicKey: b64(kp.publicKey),
        recoveryKey,
        recoveryVault,
        passwordVault
      }, 'POST', '');

      await storeSession(result.token, result.user, b64(kp.privateKey));
      setRecoveryShown(recoveryKey);
      connectSocket(result.token);
    } catch (error: any) {
      Alert.alert('NABER', error.message);
    }
  };

  const login = async () => {
    try {
      await sodium.ready;

      const result = await api('/api/login', {
        username: username.trim().toLowerCase(),
        password
      }, 'POST', '');

      let secret: string | null = null;
      if (result.passwordVault) {
        secret = b64(await openPasswordVault(result.passwordVault, password));
      } else {
        secret = await SecureStore.getItemAsync(`naber_private_${result.user.username}`);
        if (secret) {
          const passwordVault = await makePasswordVault(unb64(secret), password);
          await api('/api/keys/password-vault', { passwordVault });
        }
      }

      if (!secret) {
        Alert.alert('Özel anahtar bulunamadı', 'Bu cihazda şifreleme anahtarı yok. Hesap kurtarma ekranından kurtarma anahtarınızla hesabı kurtarın.');
        return;
      }

      await storeSession(result.token, result.user, secret);
      connectSocket(result.token);
    } catch (error: any) {
      Alert.alert('NABER', error.message);
    }
  };

  const recover = async () => {
    if (newPassword.length < 6) { Alert.alert('NABER', 'Yeni şifre en az 6 karakter olmalı.'); return; }
    try {
      await sodium.ready;

      const name = username.trim().toLowerCase();

      const vaultData = await api(
        `/api/recovery-vault/${encodeURIComponent(name)}`,
        undefined,
        'GET',
        ''
      );

      const vault = JSON.parse(vaultData.recoveryVault);
      const recoveryBytes = unb64(recoveryKeyInput.trim());

      const privateBytes = sodium.crypto_secretbox_open_easy(
        unb64(vault.cipher),
        unb64(vault.nonce),
        recoveryBytes
      );

      if (!privateBytes) throw new Error('Kurtarma anahtarı yanlış.');

      const passwordVault = await makePasswordVault(privateBytes, newPassword);
      const result = await api('/api/recover', {
        username: name,
        recoveryKey: recoveryKeyInput.trim(),
        newPassword,
        passwordVault
      }, 'POST', '');

      await storeSession(result.token, result.user, b64(privateBytes));
      connectSocket(result.token);
      setScreen('login');

      Alert.alert('NABER', 'Hesabın kurtarıldı ve bu cihazda oturum açıldı.');
    } catch (error: any) {
      Alert.alert('Hesap kurtarma', error.message);
    }
  };

  const openChat = async (name = target) => {
    try {
      const normalized = name.trim().replace(/^@/, '').toLowerCase();
      if (!normalized) return;

      const user = await api(
        `/api/users/${encodeURIComponent(normalized)}`,
        undefined,
        'GET'
      );

      if (user.username === meRef.current?.username) {
        throw new Error('Kendi hesabınla sohbet açamazsın.');
      }

      roomRef.current = null;
      setActiveRoom(null);
      setRoomMode('direct');
      peerRef.current = user;
      setPeer(user);
      setTarget(user.username);

      await loadHistory(user.username);
      await syncPending();
    } catch (error: any) {
      Alert.alert('NABER', error.message);
    }
  };

  useEffect(() => {
    const acceptLink = (rawUrl: string) => {
      try {
        const parsed = new URL(rawUrl);
        let usernameFromLink = '';

        if (parsed.protocol === 'naber:' && parsed.hostname === 'user') {
          usernameFromLink = decodeURIComponent(
            parsed.pathname.replace(/^\//, '')
          ).trim();
        } else if (parsed.protocol === 'https:' && parsed.pathname.startsWith('/u/')) {
          usernameFromLink = decodeURIComponent(parsed.pathname.slice(3)).trim();
        }

        if (usernameFromLink) setPendingDeepLink(usernameFromLink);
      } catch {
        // Geçersiz bağlantı yok sayılır.
      }
    };

    void Linking.getInitialURL().then(url => {
      if (url) acceptLink(url);
    });

    const subscription = Linking.addEventListener('url', event => {
      acceptLink(event.url);
    });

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

      const result = await api('/api/messages', {
        to: currentPeer.username,
        ciphertext: b64(encrypted),
        senderCiphertext: b64(senderEncrypted)
      });

      await saveMessage(currentPeer.username, {
        id: result.id,
        text,
        mine: true,
        createdAt: result.createdAt
      });

      setDraft('');
    } catch (error: any) {
      Alert.alert('Mesaj gönderilemedi', error.message);
    }
  };

  const logout = async () => {
    try {
      await api('/api/logout');
    } catch {
      // Oturum sunucuda zaten kapanmış olabilir.
    }

    wsRef.current?.close();
    await SecureStore.deleteItemAsync('naber_token');

    tokenRef.current = '';
    meRef.current = null;
    privateRef.current = '';
    peerRef.current = null;

    setToken('');
    setMe(null);
    setPrivateKey('');
    setPeer(null);
    setMessages([]);
    setPassword('');
  };

  if (recoveryShown) {
    return (
      <View style={s.root}>
        <Text style={s.logo}>NABER</Text>
        <Text style={s.title}>Kurtarma anahtarın</Text>
        <Text style={s.body}>
          Bu anahtarı güvenli bir yere yaz. Telefonunu kaybedersen hesabını ve şifreleme anahtarını kurtarmak için gerekecek. Bu anahtar tekrar gösterilemez.
        </Text>
        <View style={s.keyBox}>
          <Text selectable style={s.keyText}>{recoveryShown}</Text>
        </View>
        <Pressable
          style={s.button}
          onPress={() => {
            setRecoveryShown('');
            Alert.alert('NABER', 'Anahtarı güvenli bir yere kaydettiğinden emin ol.');
          }}
        >
          <Text style={s.buttonText}>Kaydettim, devam et</Text>
        </Pressable>
      </View>
    );
  }

  if (!me) {
    return (
      <KeyboardAvoidingView
        style={s.authRoot}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <View style={s.authBrand}><View style={s.brandDot} /><Text style={s.logo}>NABER</Text></View>
        <View style={s.authContent}>
          <Text style={s.authTitle}>{screen === 'recover' ? 'Hesabını kurtar' : screen === 'register' ? 'NABER’ya katıl' : 'Sohbetlerin, özel kalsın.'}</Text>
          <Text style={s.authSubtitle}>{screen === 'recover' ? 'Hesabını açarken oluşturduğun kurtarma anahtarını gir.' : screen === 'register' ? 'Telefon numarası yok. E-posta yok. Sadece NABER.' : 'Bağlantıda kalmanın daha sakin ve güvenli yolu.'}</Text>

          <View style={s.fieldGroup}>
            <Text style={s.fieldLabel}>Kullanıcı adı</Text>
            <TextInput style={s.input} placeholder="Kullanıcı adını gir" autoCapitalize="none" autoCorrect={false} value={username} onChangeText={setUsername} />
          </View>

          {screen === 'recover' ? (
            <>
              <View style={s.fieldGroup}>
                <Text style={s.fieldLabel}>Kurtarma anahtarı</Text>
                <TextInput style={s.input} placeholder="Tek kullanımlık kurtarma anahtarın" autoCapitalize="none" value={recoveryKeyInput} onChangeText={setRecoveryKeyInput} />
              </View>
              <View style={s.recoveryNotice}><Text style={s.recoveryNoticeText}>Kurtarma anahtarın değiştirilemez. Güvenli bir yerde sakla.</Text></View>
              <View style={s.fieldGroup}>
                <Text style={s.fieldLabel}>Yeni şifre</Text>
                <TextInput style={s.input} placeholder="Yeni şifreni gir" secureTextEntry value={newPassword} onChangeText={setNewPassword} />
              </View>
            </>
          ) : (
            <View style={s.fieldGroup}>
              <Text style={s.fieldLabel}>Şifre</Text>
              <TextInput style={s.input} placeholder="Şifreni gir" secureTextEntry value={password} onChangeText={setPassword} />
            </View>
          )}

          <Pressable style={s.button} onPress={screen === 'register' ? register : screen === 'recover' ? recover : login}>
            <Text style={s.buttonText}>{screen === 'register' ? 'Hesap oluştur' : screen === 'recover' ? 'Kurtarma anahtarını doğrula' : 'Giriş yap'}</Text>
          </Pressable>
          <View style={s.authLinks}>
            <Pressable onPress={() => setScreen('login')}><Text style={s.authLink}>Giriş yap</Text></Pressable>
            <Pressable onPress={() => setScreen('register')}><Text style={s.authLink}>Hesap oluştur</Text></Pressable>
            <Pressable onPress={() => setScreen('recover')}><Text style={s.authLink}>Kurtarma anahtarı</Text></Pressable>
          </View>
        </View>
        <Text style={s.authFooter}>Telefon numarası yok. E-posta yok. Sadece NABER.</Text>
      </KeyboardAvoidingView>
    );
  }

  return (
    <KeyboardAvoidingView
      style={s.root}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <View style={s.top}>
        <View style={s.authBrand}><View style={s.brandDot} /><Text style={s.logo}>NABER</Text></View>
        <Pressable onPress={logout}><Text style={s.logout}>Çıkış</Text></Pressable>
      </View>

      <View style={s.messagesTitleRow}>
        <View><Text style={s.messagesTitle}>Mesajlar</Text><Text style={s.small}>@{me.username}</Text></View>
        <Pressable style={s.newChatButton} onPress={() => setPeer(null)}><Text style={s.newChatPlus}>＋</Text></Pressable>
      </View>

      <View style={s.shareRow}>
        <Text style={s.small}>Kişisel bağlantın</Text>
        <Pressable onPress={() => Share.share({ message: `NABER'da benimle sohbet et: ${APP_LINK_BASE ? `${APP_LINK_BASE}/u/${me?.username}` : `naber://user/${me?.username}`}` })}>
          <Text style={s.link}>Paylaş</Text>
        </Pressable>
      </View>

      {roomMode === 'direct' ? <View style={s.searchRow}>
        <TextInput
          style={[s.input, { flex: 1, marginBottom: 0 }]}
          placeholder="Kullanıcı adıyla sohbet bul"
          autoCapitalize="none"
          value={target}
          onChangeText={setTarget}
        />
        <Pressable style={s.smallButton} onPress={() => openChat()}>
          <Text style={s.buttonText}>Aç</Text>
        </Pressable>
      </View> : null}

      <View style={s.roomTabs}>
        <Pressable style={[s.roomTab,roomMode==='direct'&&s.roomTabActive]} onPress={() => { setRoomMode('direct'); setActiveRoom(null); roomRef.current=null; setPeer(null); }}><Text style={s.roomTabText}>Birebir</Text></Pressable>
        <Pressable style={[s.roomTab,roomMode==='groups'&&s.roomTabActive]} onPress={() => { setRoomMode('groups'); setActiveRoom(null); roomRef.current=null; setPeer(null); void refreshRooms(); }}><Text style={s.roomTabText}>Gruplar</Text></Pressable>
        <Pressable style={[s.roomTab,roomMode==='topics'&&s.roomTabActive]} onPress={() => { setRoomMode('topics'); setActiveRoom(null); roomRef.current=null; setPeer(null); void refreshRooms(); }}><Text style={s.roomTabText}>Konular</Text></Pressable>
      </View>
      {roomMode !== 'direct' && !activeRoom ? (
        <View style={s.roomPanel}>
          <Text style={s.heading}>{roomMode==='groups'?'Gruplarım':'Konu sohbetlerim'}</Text>
          <TextInput style={s.input} placeholder={roomMode==='groups'?'Grup adı':'Konu başlığı'} value={roomName} onChangeText={setRoomName} />
          <TextInput style={[s.input,{marginTop:8}]} placeholder="Kullanıcı adları (virgülle ayır)" value={memberNames} onChangeText={setMemberNames} autoCapitalize="none" />
          <Pressable style={[s.smallButton,{marginTop:8,alignItems:'center'}]} disabled={roomBusy} onPress={() => void createRoom()}><Text style={s.buttonText}>{roomBusy?'İşleniyor…':roomMode==='groups'?'Grup oluştur':'Konu oluştur'}</Text></Pressable>
          <ScrollView style={{maxHeight:230,marginTop:10}}>
            {(roomMode==='groups'?groups:topics).map(room => <Pressable key={room.id} style={s.roomItem} onPress={() => void openRoom(roomMode,room)}>
              <Text style={s.roomItemTitle}>{room.name || room.title}</Text><Text style={s.small}>{room.memberCount} kişi</Text>
            </Pressable>)}
            {!(roomMode==='groups'?groups:topics).length ? <Text style={s.small}>Henüz sohbet yok.</Text> : null}
          </ScrollView>
        </View>
      ) : null}
      {activeRoom ? (
        <>
          <View style={s.chatHeader}>
            <Pressable onPress={() => { roomRef.current = null; setActiveRoom(null); setRoomMessages([]); }}><Text style={s.link}>‹ Geri</Text></Pressable>
            <Text style={s.heading}>{activeRoom.name || activeRoom.title || 'Sohbet'}</Text>
            <Text style={s.small}>{roomMembers.length} kişi</Text>
          </View>
          {roomMode === 'topics' ? (
            <View style={s.searchRow}>
              <TextInput style={[s.input,{flex:1}]} placeholder="Konuya kullanıcı adı ekle" value={memberNames} onChangeText={setMemberNames} autoCapitalize="none" />
              <Pressable style={s.smallButton} onPress={() => void addTopicMembers()}><Text style={s.buttonText}>Ekle</Text></Pressable>
            </View>
          ) : null}
          <ScrollView style={s.chat} contentContainerStyle={{paddingBottom:12}}>
            {roomMessages.map(item => {
              let payload: any = null; try { payload = JSON.parse(item.text); } catch {}
              const uri = mediaUris[item.id];
              return <View key={item.id} style={[s.bubble,item.mine?s.mine:s.theirs]}>
                {payload?.mediaId && payload.type === 'image' && uri ? <Image source={{uri}} style={{width:250,height:220,borderRadius:12}} resizeMode="contain" />
                : payload?.mediaId && payload.type === 'video' && uri ? <NativeVideo uri={uri} />
                : <Text style={s.messageText}>{payload?.mediaId ? (payload.type === 'video' ? '🎬 Video indiriliyor…' : '🖼 Fotoğraf indiriliyor…') : item.text}</Text>}
              </View>;
            })}
          </ScrollView>
          <View style={s.sendRow}>
            <Pressable style={[s.smallButton,{paddingHorizontal:10,opacity:mediaBusy?0.55:1}]} disabled={mediaBusy} onPress={() => void sendMedia('image')}><Text style={s.buttonText}>＋ Foto</Text></Pressable>
            <Pressable style={[s.smallButton,{paddingHorizontal:10,opacity:mediaBusy?0.55:1}]} disabled={mediaBusy} onPress={() => void sendMedia('video')}><Text style={s.buttonText}>＋ Video</Text></Pressable>
            <TextInput style={[s.input,{flex:1}]} placeholder="Mesaj yaz" value={roomDraft} onChangeText={setRoomDraft} multiline />
            <Pressable style={s.smallButton} onPress={() => void sendRoomText()}><Text style={s.buttonText}>Gönder</Text></Pressable>
          </View>
        </>
      ) : peer ? (
        <>
          <View style={s.chatHeader}>
            <Text style={s.heading}>@{peer.username}</Text>
            <View style={s.callActions}>
              <Pressable
                style={s.iconButton}
                accessibilityRole="button"
                accessibilityLabel="Sesli arama"
                disabled
              >
                <Svg width={30} height={30} viewBox="0 0 30 30" fill="none">
                  <Path d="M8.05 4.75 11.1 4.2c.72-.13 1.42.3 1.63 1l1.28 4.2c.18.6-.05 1.24-.56 1.58l-1.92 1.28a16.4 16.4 0 0 0 7.43 7.43l1.28-1.92c.34-.51.98-.74 1.58-.56l4.2 1.28c.7.21 1.13.91 1 1.63l-.55 3.05c-.13.72-.76 1.24-1.49 1.24C12.08 24.43 5.57 17.92 5.57 10.1c0-.73.52-1.36 1.24-1.49Z" stroke="#263746" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" />
                </Svg>
              </Pressable>
              <Pressable
                style={s.iconButton}
                accessibilityRole="button"
                accessibilityLabel="Görüntülü arama"
                disabled
              >
                <Svg width={30} height={30} viewBox="0 0 30 30" fill="none">
                  <Rect x={3.8} y={7.2} width={16.2} height={15.6} rx={3.1} stroke="#263746" strokeWidth={1.8} />
                  <Path d="m20 12.1 6.2-3.8v14.4L20 18.9V12.1Z" stroke="#263746" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" />
                </Svg>
              </Pressable>
            </View>
          </View>
          <ScrollView
            style={s.chat}
            contentContainerStyle={{ paddingBottom: 12 }}
          >
            {messages.map(item => {
              let payload: any = null;
              try { payload = JSON.parse(item.text); } catch {}
              const uri = mediaUris[item.id];
              return (
                <View key={item.id} style={[s.bubble, item.mine ? s.mine : s.theirs]}>
                  {payload?.mediaId && payload.type === 'image' && uri
                    ? <Image source={{ uri }} style={{ width: 250, height: 220, borderRadius: 12 }} resizeMode="contain" />
                    : payload?.mediaId && payload.type === 'video' && uri
                      ? <NativeVideo uri={uri} />
                      : <Text style={s.messageText}>{payload?.mediaId ? (payload.type === 'video' ? '🎬 Video indiriliyor…' : '🖼 Fotoğraf indiriliyor…') : item.text}</Text>}
                </View>
              );
            })}
          </ScrollView>

          <View style={s.sendRow}>
            <Pressable style={[s.smallButton, { paddingHorizontal: 13, opacity: mediaBusy ? 0.55 : 1 }]} disabled={mediaBusy} onPress={() => void sendMedia('image')}>
              <Text style={s.buttonText}>＋ Foto</Text>
            </Pressable>
            <Pressable style={[s.smallButton, { paddingHorizontal: 13, opacity: mediaBusy ? 0.55 : 1 }]} disabled={mediaBusy} onPress={() => void sendMedia('video')}>
              <Text style={s.buttonText}>＋ Video</Text>
            </Pressable>
            <TextInput
              style={[s.input, { flex: 1, marginBottom: 0 }]}
              placeholder="Mesaj yaz"
              value={draft}
              onChangeText={setDraft}
              multiline
            />
            <Pressable style={s.smallButton} onPress={send}>
              <Text style={s.buttonText}>Gönder</Text>
            </Pressable>
          </View>
        </>
      ) : (
        <View style={s.empty}>
          <Text style={s.body}>Sohbet başlatmak için kullanıcı adını yaz.</Text>
        </View>
      )}

      <Text style={s.note}>
        Mesajlar cihazında saklanır. Teslim edilmemiş şifreli mesajlar alıcı teslim alana kadar sunucuda bekler.
      </Text>
    </KeyboardAvoidingView>
  );
}

const s = StyleSheet.create({
  root:{flex:1,backgroundColor:'#FFFFFF',paddingHorizontal:20,paddingTop:Platform.OS==='ios'?60:38,paddingBottom:18},
  authRoot:{flex:1,backgroundColor:'#F7F8FA',paddingHorizontal:28,paddingTop:Platform.OS==='ios'?74:48,paddingBottom:26,justifyContent:'space-between'},
  authBrand:{flexDirection:'row',alignItems:'center',justifyContent:'center',gap:10},
  brandDot:{width:12,height:12,borderRadius:6,backgroundColor:'#38586B'},
  logo:{fontSize:32,fontWeight:'800',color:'#263746',letterSpacing:1.4},
  authContent:{width:'100%',marginTop:40},
  authTitle:{fontSize:34,lineHeight:42,fontWeight:'800',letterSpacing:-.8,color:'#263746',marginBottom:14},
  authSubtitle:{fontSize:16,lineHeight:25,color:'#718B98',marginBottom:42},
  fieldGroup:{marginBottom:18},
  fieldLabel:{fontSize:14,fontWeight:'600',color:'#718B98',marginBottom:8},
  tagline:{color:'#718B98',marginBottom:30,marginTop:5,fontSize:14},
  title:{fontSize:26,fontWeight:'800',marginVertical:18,color:'#263746'},
  body:{color:'#536875',lineHeight:22},
  input:{backgroundColor:'#FFFFFF',borderWidth:1,borderColor:'#DFE6E9',borderRadius:14,paddingHorizontal:16,paddingVertical:16,minHeight:58,marginBottom:0,color:'#263746',fontSize:16},
  button:{backgroundColor:'#38586B',paddingHorizontal:20,paddingVertical:20,borderRadius:18,alignItems:'center',marginTop:12,minHeight:82,justifyContent:'center'},
  buttonText:{color:'#FFFFFF',fontWeight:'700',fontSize:17},
  authLinks:{flexDirection:'row',justifyContent:'center',flexWrap:'wrap',gap:16,marginTop:28},
  authLink:{color:'#38586B',fontSize:14,fontWeight:'600'},
  authFooter:{textAlign:'center',color:'#718B98',fontSize:14,marginBottom:16},
  recoveryNotice:{backgroundColor:'#EAF0F2',borderRadius:14,padding:15,marginBottom:18},
  recoveryNoticeText:{fontSize:14,lineHeight:21,color:'#263746'},
  note:{color:'#82919A',fontSize:11,marginTop:22,lineHeight:18,textAlign:'center'},
  keyBox:{backgroundColor:'#FFFFFF',borderRadius:16,padding:16,borderWidth:1,borderColor:'#dfe3ed',marginVertical:18},
  keyText:{color:'#202438',fontSize:16,fontWeight:'700'},
  top:{flexDirection:'row',justifyContent:'space-between',alignItems:'center',paddingBottom:18},
  small:{color:'#718B98',fontSize:13},
  logout:{color:'#38586B',fontWeight:'700',padding:10},
  messagesTitleRow:{flexDirection:'row',alignItems:'center',justifyContent:'space-between',marginTop:22,marginBottom:18},
  messagesTitle:{fontSize:32,fontWeight:'800',color:'#263746'},
  newChatButton:{width:52,height:52,borderRadius:26,alignItems:'center',justifyContent:'center',backgroundColor:'#EEF2F4'},
  newChatPlus:{fontSize:32,color:'#38586B',lineHeight:36},
  shareRow:{flexDirection:'row',justifyContent:'space-between',alignItems:'center',paddingVertical:12,paddingHorizontal:2},
  link:{color:'#38586B',fontWeight:'700'},
  searchRow:{flexDirection:'row',gap:8,alignItems:'center',marginBottom:12},
  smallButton:{backgroundColor:'#38586B',borderRadius:14,paddingHorizontal:18,paddingVertical:17,marginBottom:0},
  heading:{fontSize:19,fontWeight:'700',color:'#263746',marginVertical:10},
  chatHeader:{flexDirection:'row',alignItems:'center',justifyContent:'space-between',paddingVertical:14,borderBottomWidth:1,borderBottomColor:'#E4E9EE',marginBottom:12},
  callActions:{flexDirection:'row',alignItems:'center',gap:8},
  iconButton:{width:58,height:58,borderRadius:18,backgroundColor:'#EEF2F4',alignItems:'center',justifyContent:'center'},
  chat:{flex:1,backgroundColor:'#FFFFFF',padding:10},
  bubble:{maxWidth:'85%',padding:13,borderRadius:20,marginVertical:6},
  mine:{alignSelf:'flex-end',backgroundColor:'#EAF0F2',borderWidth:0},
  theirs:{alignSelf:'flex-start',backgroundColor:'#F5F7F9',borderWidth:0},
  messageText:{color:'#263746',fontSize:16,lineHeight:23},
  sendRow:{flexDirection:'row',gap:8,alignItems:'center',marginTop:10,paddingTop:12,borderTopWidth:1,borderTopColor:'#E4E9EE'},
  empty:{flex:1,alignItems:'center',justifyContent:'center',padding:22}
,
  roomTabs:{flexDirection:'row',gap:8,marginBottom:10},
  roomTab:{flex:1,paddingVertical:11,borderRadius:12,backgroundColor:'#EEF2F4',alignItems:'center'},
  roomTabActive:{backgroundColor:'#D7E4EA'},
  roomTabText:{color:'#263746',fontWeight:'700',fontSize:13},
  roomPanel:{flex:1,minHeight:160},
  roomItem:{padding:14,borderRadius:12,backgroundColor:'#F5F7F9',marginBottom:7,flexDirection:'row',justifyContent:'space-between',alignItems:'center'},
  roomItemTitle:{fontSize:15,fontWeight:'700',color:'#263746'}
});
