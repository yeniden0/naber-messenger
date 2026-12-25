import { NativeCallVideo, useNativeCalls } from '../lib/calls';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AppState, BackHandler, Image, Keyboard, KeyboardAvoidingView, Linking, Platform, Pressable, ScrollView, Share, StyleSheet, Text, TextInput, View } from 'react-native';
import { AudioModule, RecordingPresets, setAudioModeAsync, useAudioPlayer, useAudioPlayerStatus, useAudioRecorder } from 'expo-audio';
import * as DocumentPicker from 'expo-document-picker';
import * as Sharing from 'expo-sharing';
import * as ImagePicker from 'expo-image-picker';
import * as Location from 'expo-location';
import { DiscoverScreen } from '../lib/discover';
import * as FileSystem from 'expo-file-system/legacy';
import { File as NativeFile } from 'expo-file-system';
import { fetch as expoFetch } from 'expo/fetch';
import { PART_BYTES,DOCUMENT_MAX_BYTES,PART_FORMAT,AUTH_BYTES,partCount,partLength,partNonce,checkManifest } from '../lib/media-parts.mjs';
import { VideoView, useVideoPlayer } from 'expo-video';
import { Image as ImageCompressor, Video as VideoCompressor } from 'react-native-compressor';
import * as SecureStore from 'expo-secure-store';
import AsyncStorage from '@react-native-async-storage/async-storage';
import sodium from '../lib/sodium';
import { getRandomValues } from 'expo-crypto';
import { gcm } from '@noble/ciphers/aes';
import { pbkdf2Async } from '@noble/hashes/pbkdf2';
import { sha256 } from '@noble/hashes/sha256';
import Svg, { Path, Rect } from 'react-native-svg';

const API = (process.env.EXPO_PUBLIC_API_URL || '').replace(/\/$/, '');
const APP_LINK_BASE = (process.env.EXPO_PUBLIC_APP_LINK_BASE || API).replace(/\/$/, '');

type User = { id: string; username: string; publicKey: string };
type ChatMessage = { id: string; text: string; mine: boolean; createdAt?: string };

type Room = { id: string; name?: string; title?: string; memberCount: number; createdAt?: string; createdBy?: string };
type RoomMember = { id: string; username: string; publicKey: string };
type RoomMode = 'direct' | 'groups' | 'topics' | 'discover';
type MediaKind = 'image' | 'video' | 'audio' | 'document';
type MediaQuality = 'standard' | 'hd';
type MediaSource = { uri: string; name: string; mime: string; duration?: number };

function NativeAudio({ uri }: { uri: string }) {
  const player = useAudioPlayer(uri);
  const status = useAudioPlayerStatus(player);
  return (
    <Pressable onPress={() => {
      if (status.playing) player.pause();
      else {
        if (status.didJustFinish || (status.duration > 0 && status.currentTime >= status.duration)) void player.seekTo(0);
        player.play();
      }
    }} accessibilityRole="button" accessibilityLabel={status.playing ? 'Sesli mesajı duraklat' : 'Sesli mesajı oynat'}>
      <Text style={s.messageText}>{status.playing ? 'Ⅱ Duraklat' : '▶ Sesli mesaj'}</Text>
    </Pressable>
  );
}

function MediaMessage({ item, uri, onDownload, downloading, downloadProgress, onCancel }: { item: ChatMessage; uri?: string; onDownload?:()=>void; downloading?:boolean; downloadProgress?:number; onCancel?:()=>void }) {
  let payload;
  try { payload = JSON.parse(item.text); } catch {}
  const locationMatch = item.text.match(/^📍 Konumum: (https:\/\/maps\.google\.com\/\?q=(-?[0-9]+(?:\.[0-9]+)?),(-?[0-9]+(?:\.[0-9]+)?))$/);
  if (locationMatch && Math.abs(Number(locationMatch[2]))<=90 && Math.abs(Number(locationMatch[3]))<=180) return (
    <Pressable accessibilityRole="link" onPress={()=>void Linking.openURL(locationMatch[1]).catch(()=>Alert.alert('Harita açılamadı'))}>
      <Text style={s.messageText}>📍 Konum paylaşıldı</Text><Text style={s.link}>Haritada aç</Text>
    </Pressable>
  );
  if (!payload?.mediaId) return <Text style={s.messageText}>{item.text}</Text>;
  if (!uri && payload.format===PART_FORMAT) return <Pressable accessibilityRole="button" onPress={downloading?onCancel:onDownload}>
    <Text style={s.messageText}>{typeof payload.name==='string'?payload.name:'Büyük dosya'}</Text>
    <Text style={s.link}>{downloading?'%'+(downloadProgress||0)+' · İptal et':'İndir · '+(Number(payload.size)/1024/1024).toFixed(1)+' MB'}</Text>
  </Pressable>;
  if (!uri) return <Text style={s.messageText}>Dosya indiriliyor…</Text>;
  if (payload.type === 'image') return <Image source={{uri}} style={{width:250,height:220,borderRadius:12}} resizeMode="contain" />;
  if (payload.type === 'video') return <NativeVideo uri={uri} />;
  if (payload.type === 'audio') return <NativeAudio uri={uri} />;
  if (payload.type === 'document') return (
    <Pressable onPress={() => {
      void Sharing.isAvailableAsync().then(available => {
        if (!available) throw new Error('Bu cihazda dosya paylaşımı kullanılamıyor.');
        return Sharing.shareAsync(uri, { dialogTitle: 'Belgeyi aç veya kaydet' });
      }).catch(error => Alert.alert('Belge açılamadı', error.message));
    }} accessibilityRole="button">
      <Text style={s.messageText}>{payload.name || 'Belgeyi aç'}</Text>
    </Pressable>
  );
  return <Text style={s.messageText}>{item.text}</Text>;
}

function NativeVideo({ uri }: { uri: string }) {
  const player = useVideoPlayer(uri, instance => { instance.loop = false; });
  return <VideoView player={player} nativeControls contentFit="contain" style={{ width: 260, height: 190, borderRadius: 12, marginTop: 8 }} />;
}

const b64 = (bytes: Uint8Array) => sodium.to_base64(bytes, sodium.base64_variants.URLSAFE_NO_PADDING);
const unb64 = (value: string) => sodium.from_base64(value, sodium.base64_variants.URLSAFE_NO_PADDING);

async function waitForAuthCrypto() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      sodium.ready,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Güvenli oturum başlatılamadı. Uygulamayı kapatıp yeniden aç.')), 10000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export default function Home() {
  const [screen, setScreen] = useState<'login'|'register'|'recover'>('login');
  const [authBusy, setAuthBusy] = useState(false);
  const authInFlight = useRef(false);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [recoveryKeyInput, setRecoveryKeyInput] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [recoveryShown, setRecoveryShown] = useState('');
  const [token, setToken] = useState('');
  const [me, setMe] = useState<User|null>(null);
  const [privateKey, setPrivateKey] = useState('');
  const [target, setTarget] = useState('');
  const [recentPeers, setRecentPeers] = useState<string[]>([]);
  const recentPeersRef = useRef<string[]>([]);
  const recentOwnerRef = useRef('');
  const [pendingDeepLink, setPendingDeepLink] = useState('');
  const [peer, setPeer] = useState<User|null>(null);
  const [draft, setDraft] = useState('');
  const directDrafts = useRef<Record<string, string>>({});
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [mediaUris, setMediaUris] = useState<Record<string, string>>({});
  const mediaDownloads=useRef(new Set<string>());
  const cancelledDownloads=useRef(new Set<string>());
  const [downloadProgress,setDownloadProgress]=useState<Record<string,number>>({});
  const [downloadingIds,setDownloadingIds]=useState<Record<string,boolean>>({});
  const [mediaProgress,setMediaProgress]=useState<number|null>(null);
  const mediaCancelled=useRef(false);
  const [mediaBusy, setMediaBusy] = useState(false);
  const [recordingVoice, setRecordingVoice] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [locationBusy,setLocationBusy]=useState(false);
  const locationInFlight=useRef(false);
  const recorder = useAudioRecorder(RecordingPresets.HIGH_QUALITY);
  const audioSession = useRef('');
  const voiceAction = useRef<((send: boolean) => Promise<void>) | null>(null);
  const voiceTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mediaInFlight = useRef(false);

  const [roomMode, setRoomMode] = useState<RoomMode>('direct');
  const [groups, setGroups] = useState<Room[]>([]);
  const [topics, setTopics] = useState<Room[]>([]);
  const [activeRoom, setActiveRoom] = useState<Room | null>(null);
  const [roomMembers, setRoomMembers] = useState<RoomMember[]>([]);
  const [roomMessages, setRoomMessages] = useState<ChatMessage[]>([]);
  const [roomName, setRoomName] = useState('');
  const [memberNames, setMemberNames] = useState('');
  const [roomDraft, setRoomDraft] = useState('');
  const roomDrafts = useRef<Record<string, string>>({});
  const [roomBusy, setRoomBusy] = useState(false);
  const [roomSettings, setRoomSettings] = useState(false);

  const wsRef = useRef<WebSocket|null>(null);
  const { call, start: startCall, accept: acceptCall, handle: handleCallSignal, finish: endCall, toggle: toggleCallTrack } = useNativeCalls(wsRef);
  const tokenRef = useRef('');
  const meRef = useRef<User|null>(null);
  const privateRef = useRef('');
  const peerRef = useRef<User|null>(null);
  const busyRef = useRef(false);

  const roomRef = useRef<{ mode: 'groups'|'topics'; id: string } | null>(null);

  const rememberPeer = useCallback((other: string) => {
    const owner = meRef.current?.username;
    if (!owner || owner === other) return;
    if (recentOwnerRef.current !== owner) { recentOwnerRef.current = owner; recentPeersRef.current = []; }
    const next = [other, ...recentPeersRef.current.filter(name => name !== other)].slice(0, 200);
    recentPeersRef.current = next;
    setRecentPeers(next);
    void AsyncStorage.setItem('naber_recent_peers_' + owner, JSON.stringify(next)).catch(() => {});
  }, []);

  useEffect(() => {
    const owner = me?.username || '';
    if (recentOwnerRef.current !== owner) {
      recentOwnerRef.current = owner;
      recentPeersRef.current = [];
      setRecentPeers([]);
    }
    if (!owner) return;
    void AsyncStorage.getItem('naber_recent_peers_' + owner).then(raw => {
      if (recentOwnerRef.current !== owner || !raw) return;
      const value: unknown = JSON.parse(raw);
      if (!Array.isArray(value)) return;
      const saved = value.filter((item): item is string => typeof item === 'string' && item !== owner);
      const merged = [...new Set([...recentPeersRef.current, ...saved])].slice(0, 200);
      recentPeersRef.current = merged;
      setRecentPeers(merged);
    }).catch(() => {});
  }, [me?.username]);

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
    if (!response.ok) throw Object.assign(new Error(data.error || `Sunucu hatası (${response.status})`), { status: response.status });
    return data;
  }, []);

  const loadNativeMedia = useCallback(async (item: ChatMessage, manual=false) => {
    const sessionToken = tokenRef.current;
    const owner = meRef.current?.id;
    if (!sessionToken || !owner) return;
    let encryptedPath: string | undefined;
    let partialPath:string|undefined;
    let downloading=false;
    const downloadKey=owner+':'+item.id;
    try {
      const payload = JSON.parse(item.text);
      if (!['image','video','audio','document'].includes(payload?.type) || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(payload.mediaId||'') || !payload.key || !payload.nonce || mediaUris[item.id] || mediaDownloads.current.has(downloadKey)) return;
      if(payload.format===PART_FORMAT&&!manual)return;
      if(payload.format===PART_FORMAT&&mediaDownloads.current.size>0){Alert.alert('Naber','Önce açık indirme işleminin bitmesini bekleyin.');return;}
      mediaDownloads.current.add(downloadKey);cancelledDownloads.current.delete(downloadKey);downloading=true;setDownloadProgress(previous=>({...previous,[item.id]:0}));setDownloadingIds(previous=>({...previous,[item.id]:true}));
      const metadata = await api('/api/media/' + encodeURIComponent(payload.mediaId), undefined, 'GET', sessionToken);
      if (tokenRef.current !== sessionToken) return;
      if(payload.format===PART_FORMAT){
        checkManifest(payload,metadata);
        const key=unb64(payload.key),prefix=unb64(payload.nonce);
        if(key.length!==sodium.crypto_secretbox_KEYBYTES||prefix.length!==16)throw Error('Dosya anahtarı geçersiz.');
        if(await FileSystem.getFreeDiskStorageAsync()<payload.size+PART_BYTES*2)throw Error('Dosyayı indirmek için yeterli boş alan yok.');
        const ext=typeof payload.name==='string'?payload.name.match(/\.[a-z0-9]{1,10}$/i)?.[0]:undefined;
        partialPath=(FileSystem.cacheDirectory||'')+'naber-'+owner+'-'+payload.mediaId+'-partial'+(ext||'.bin');
        const destination=new NativeFile(partialPath);destination.create({overwrite:true});
        const handle=destination.open();
        try{
          for(let index=0;index<payload.partCount;index++){
            if(tokenRef.current!==sessionToken||cancelledDownloads.current.has(downloadKey))throw Error('İndirme iptal edildi.');
            const expected=partLength(payload.size,index);
            const response=await expoFetch(API+'/api/media/'+encodeURIComponent(payload.mediaId)+'/parts/'+index,{headers:{Authorization:'Bearer '+sessionToken}});
            if(!response.ok||Number(response.headers.get('content-length'))!==expected+AUTH_BYTES)throw Error('Dosya parçası eksik.');
            const encrypted=new Uint8Array(await response.arrayBuffer());
            if(encrypted.length!==expected+AUTH_BYTES)throw Error('Dosya parçası eksik.');
            const clear=sodium.crypto_secretbox_open_easy(encrypted,partNonce(prefix,index),key);
            if(!clear||clear.length!==expected)throw Error('Dosya parçası doğrulanamadı.');
            if(tokenRef.current!==sessionToken||cancelledDownloads.current.has(downloadKey))throw Error('İndirme iptal edildi.');
            handle.writeBytes(clear);
            setDownloadProgress(previous=>({...previous,[item.id]:Math.round((index+1)*100/payload.partCount)}));
          }
        }finally{handle.close();}
        if(destination.size!==payload.size)throw Error('Dosya bütünlüğü doğrulanamadı.');
        if(tokenRef.current!==sessionToken)throw Error('Oturum değişti.');
        // The file becomes visible to the user only after every chunk is authenticated.
        const path=(FileSystem.cacheDirectory||'')+'naber-'+owner+'-'+payload.mediaId+(ext||'.bin');
        await FileSystem.deleteAsync(path,{idempotent:true});
        await FileSystem.moveAsync({from:partialPath,to:path});partialPath=undefined;
        if(tokenRef.current===sessionToken)setMediaUris(previous=>({...previous,[item.id]:path}));
        else await FileSystem.deleteAsync(path,{idempotent:true});
        return;
      }
      encryptedPath = (FileSystem.cacheDirectory || '') + 'naber-' + owner + '-' + payload.mediaId + '.enc';
      const expectedPath = '/api/media/' + encodeURIComponent(payload.mediaId) + '/content';
      const useRelay = metadata.downloadPath === expectedPath;
      const downloaded = await FileSystem.downloadAsync(useRelay ? API + expectedPath : metadata.downloadUrl, encryptedPath,
        useRelay ? { headers: { Authorization: 'Bearer ' + sessionToken } } : undefined);
      if (downloaded.status !== 200) throw new Error('Medya dosyası indirilemedi.');
      const encryptedBase64 = await FileSystem.readAsStringAsync(encryptedPath, { encoding: FileSystem.EncodingType.Base64 });
      if (tokenRef.current !== sessionToken) return;
      const encrypted = sodium.from_base64(encryptedBase64, sodium.base64_variants.ORIGINAL);
      const clear = sodium.crypto_secretbox_open_easy(encrypted, unb64(payload.nonce), unb64(payload.key));
      if (!clear) throw new Error('Medya şifresi doğrulanamadı.');
      const ext = typeof payload.name === 'string' ? payload.name.match(/\.[a-z0-9]{1,10}$/i)?.[0] : undefined;
      const extension = payload.type === 'document' ? ext || '.bin'
        : payload.type === 'audio' ? ({ 'audio/webm': '.webm', 'audio/ogg': '.ogg', 'audio/mpeg': '.mp3', 'audio/wav': '.wav' }[metadata.mimeType as string] || '.m4a')
        : payload.type === 'video' ? (metadata.mimeType === 'video/webm' ? '.webm' : '.mp4')
        : metadata.mimeType === 'image/png' ? '.png' : '.jpg';
      const localPath = (FileSystem.cacheDirectory || '') + 'naber-' + owner + '-' + payload.mediaId + extension;
      await FileSystem.writeAsStringAsync(localPath, sodium.to_base64(clear, sodium.base64_variants.ORIGINAL), { encoding: FileSystem.EncodingType.Base64 });
      if (tokenRef.current === sessionToken) setMediaUris(previous => ({ ...previous, [item.id]: localPath }));
      else await FileSystem.deleteAsync(localPath, { idempotent: true });
    } catch (error: any) {
      console.warn('Naber media download:', error?.message || error);
      if(manual&&tokenRef.current===sessionToken)Alert.alert('Dosya indirilemedi',error?.message||'İndirme başarısız.');
    } finally {
      if (encryptedPath) await FileSystem.deleteAsync(encryptedPath, { idempotent: true }).catch(() => {});
      if(partialPath)await FileSystem.deleteAsync(partialPath,{idempotent:true}).catch(()=>{});
      if(downloading){mediaDownloads.current.delete(downloadKey);cancelledDownloads.current.delete(downloadKey);if(tokenRef.current===sessionToken)setDownloadingIds(previous=>({...previous,[item.id]:false}));}
    }
  }, [api, mediaUris]);

  const captureMediaTarget = () => ({
    currentPeer: peerRef.current, current: meRef.current, active: roomRef.current, sessionToken: tokenRef.current
  });

  const sendMedia = async (kind: MediaKind, source?: MediaSource, target = captureMediaTarget(), quality: MediaQuality = 'hd') => {
    const { currentPeer, current, active, sessionToken } = target;
    if ((!currentPeer && !active) || !current) { Alert.alert('Naber', 'Önce bir sohbet açın.'); return; }
    if (mediaInFlight.current) return;
    mediaInFlight.current = true;
    setMediaBusy(true);
    let encryptedPath: string | undefined;
    let mediaId: string | undefined;
    let completed = false;
    let messageRequested=false;
    let copiedDocumentUri:string|undefined;
    mediaCancelled.current=false;setMediaProgress(null);
    const mediaApi = (path: string, body?: unknown, method = 'POST') => api(path, body, method, sessionToken);
    try {
      await sodium.ready;
      let selected = source;
      if (kind === 'document') {
        const result = await DocumentPicker.getDocumentAsync({ copyToCacheDirectory: true });
        if (result.canceled) return;
        const asset = result.assets[0];
        selected = { uri: asset.uri, name: asset.name, mime: 'application/octet-stream' };
        if(asset.uri.startsWith(FileSystem.cacheDirectory||'__never__'))copiedDocumentUri=asset.uri;
      } else if (kind === 'image' || kind === 'video') {
        const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
        if (!permission.granted) throw new Error('Fotoğraf ve video erişim izni verilmedi.');
        const result = await ImagePicker.launchImageLibraryAsync({
          mediaTypes: kind === 'image' ? ['images'] : ['videos'],
          quality: 1,
          videoQuality: ImagePicker.UIImagePickerControllerQualityType.High,
          exif: false
        });
        if (result.canceled || !result.assets.length) return;
        const asset = result.assets[0];
        const extension = kind === 'video' ? '.mp4' : '.jpg';
        const uri = kind === 'video'
          ? await VideoCompressor.compress(asset.uri, { compressionMethod: 'manual', maxSize: quality==='hd'?1280:854, bitrate: quality==='hd'?4000000:1800000, preserveMetadata: false }, () => {})
          : await ImageCompressor.compress(asset.uri, { compressionMethod: 'manual', maxWidth: quality==='hd'?4096:1600, maxHeight:quality==='hd'?4096:1600, quality:quality==='hd'?0.9:0.75, output:'jpg' });
        selected = {
          uri, name: (asset.fileName || 'naber').replace(/\.[^.]+$/, '') + extension,
          mime: kind === 'video' ? 'video/mp4' : 'image/jpeg',
          duration: asset.duration ? asset.duration / 1000 : undefined
        };
      }
      if (!selected || tokenRef.current !== sessionToken) return;
      if (!privateRef.current) throw new Error('Bu cihazda özel anahtar açık değil.');
      const { uri: uploadUri, name: fileName, mime: mimeType, duration } = selected;
      const fileInfo = await FileSystem.getInfoAsync(uploadUri);
      const size = fileInfo.exists ? fileInfo.size : 0;
      const maxMB = kind === 'document' ? 2048 : kind === 'video' ? 100 : 25;
      const maxBytes=kind==='document'?DOCUMENT_MAX_BYTES:maxMB*1024*1024;
      if (!size || size > maxBytes) throw new Error(`Dosya boş veya ${maxMB} MB sınırını aşıyor.`);
      const chunked=kind==='document'&&size>100*1024*1024;
      const initialized = await mediaApi('/api/media/init', {
        ...(active ? (active.mode === 'groups' ? { groupId: active.id } : { topicId: active.id }) : { to: currentPeer!.username }),
        fileName,
        mimeType,
        mediaType: kind,
        sizeBytes: size,
        ...(chunked?{format:PART_FORMAT}:{}),
        ...(duration ? { durationSeconds: duration } : {})
      });
      mediaId = initialized.id;
      const key = sodium.randombytes_buf(sodium.crypto_secretbox_KEYBYTES);
      const nonce = sodium.randombytes_buf(chunked?16:sodium.crypto_secretbox_NONCEBYTES);
      if(chunked){
        setMediaProgress(0);
        if(initialized.format!==PART_FORMAT||initialized.partBytes!==PART_BYTES||initialized.partCount!==partCount(size))throw Error('Sunucu büyük dosya aktarımını desteklemiyor.');
        const input=new NativeFile(uploadUri).open();
        encryptedPath=(FileSystem.cacheDirectory||'')+'naber-upload-'+initialized.id+'.part';
        const temporary=new NativeFile(encryptedPath);
        try{
          for(let index=0;index<initialized.partCount;index++){
            if(tokenRef.current!==sessionToken||mediaCancelled.current)throw Error('Aktarım iptal edildi.');
            const expected=partLength(size,index),clear=input.readBytes(expected);
            if(clear.length!==expected)throw Error('Dosya okunamadı veya değişti.');
            const encrypted=sodium.crypto_secretbox_easy(clear,partNonce(nonce,index),key);
            temporary.create({overwrite:true});temporary.write(encrypted);
            let uploaded=false;
            for(let attempt=0;attempt<2&&!uploaded;attempt++){
              try{
                const response=await FileSystem.uploadAsync(API+'/api/media/'+initialized.id+'/parts/'+index,encryptedPath,{httpMethod:'PUT',uploadType:FileSystem.FileSystemUploadType.BINARY_CONTENT,headers:{Authorization:'Bearer '+sessionToken,'Content-Type':'application/octet-stream'}});
                if(response.status<200||response.status>=300){const error=Object.assign(new Error('Parça yüklenemedi ('+response.status+').'),{status:response.status});throw error;}
                uploaded=true;
              }catch(error:any){if(attempt===1||(error.status&&error.status<500)||tokenRef.current!==sessionToken||mediaCancelled.current)throw error;}
            }
            setMediaProgress(Math.round((index+1)*100/initialized.partCount));
          }
        }finally{input.close();}
      }else{
      const sourceBase64 = await FileSystem.readAsStringAsync(uploadUri, { encoding: FileSystem.EncodingType.Base64 });
      const sourceBytes = sodium.from_base64(sourceBase64, sodium.base64_variants.ORIGINAL);
      const encrypted = sodium.crypto_secretbox_easy(sourceBytes, nonce, key);
      encryptedPath = (FileSystem.cacheDirectory || '') + 'naber-upload-' + initialized.id + '.bin';
      await FileSystem.writeAsStringAsync(encryptedPath, sodium.to_base64(encrypted, sodium.base64_variants.ORIGINAL), { encoding: FileSystem.EncodingType.Base64 });
      const upload = await FileSystem.uploadAsync(API + '/api' + initialized.uploadPath, encryptedPath, {
        httpMethod: 'PUT',
        uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
        headers: { Authorization: 'Bearer ' + sessionToken, 'Content-Type': 'application/octet-stream' }
      });
      if (upload.status < 200 || upload.status >= 300) {
        let detail: string | undefined;
        try { detail = JSON.parse(upload.body)?.error; } catch {}
        throw new Error(detail || 'Şifreli medya yüklenemedi (' + upload.status + ').');
      }
      }
      if (tokenRef.current !== sessionToken || mediaCancelled.current) return;
      await mediaApi('/api/media/' + initialized.id + '/complete', {});
      completed = true;
      if(tokenRef.current!==sessionToken||mediaCancelled.current)return;
      const envelope = JSON.stringify({
        type: kind, mediaId: initialized.id, name: fileName,
        mime: mimeType, size, key: b64(key), nonce: b64(nonce), duration,
        ...(chunked?{format:PART_FORMAT,partBytes:PART_BYTES,partCount:partCount(size)}:{})
      });
      const plain = sodium.from_string(envelope);
      let item: ChatMessage;
      if (active) {
        const membersResult = await mediaApi(`/api/${active.mode}/${active.id}/members`, undefined, 'GET');
        const recipients: RoomMember[] = membersResult.members || [];
        if(chunked){
          const expected=new Set<string>(initialized.recipientIds||[]);
          const currentRecipients=recipients.filter(member=>member.id!==current.id);
          if(currentRecipients.length!==expected.size||currentRecipients.some(member=>!expected.has(member.id)))throw Error('Sohbet üyeleri değişti; dosyayı yeniden gönderin.');
        }
        const ciphertexts: Record<string,string> = {};
        for (const member of recipients) ciphertexts[member.id] = b64(sodium.crypto_box_seal(plain, unb64(member.publicKey)));
        messageRequested=true;
        const sent = await mediaApi(`/api/${active.mode}/${active.id}/messages`, { ciphertexts });
        item = { id: sent.id, text: envelope, mine: true, createdAt: sent.createdAt };
        if (roomRef.current === active) {
          setRoomMembers(recipients);
          setRoomMessages(previous => [...previous, item].slice(-300));
        }
      } else {
        messageRequested=true;
        const sent = await mediaApi('/api/messages', {
          to: currentPeer!.username,
          ciphertext: b64(sodium.crypto_box_seal(plain, unb64(currentPeer!.publicKey))),
          senderCiphertext: b64(sodium.crypto_box_seal(plain, unb64(current.publicKey)))
        });
        item = { id: sent.id, text: envelope, mine: true, createdAt: sent.createdAt };
        if (tokenRef.current === sessionToken) await saveMessage(currentPeer!.username, item);
      }
      if (tokenRef.current === sessionToken) await loadNativeMedia(item);
    } catch (error: any) {
      Alert.alert('Medya gönderilemedi', error?.message || 'Bilinmeyen hata.');
      if(error?.status===409&&!mediaId&&kind==='document')void managePendingUploads();
    } finally {
      if (encryptedPath) await FileSystem.deleteAsync(encryptedPath, { idempotent: true }).catch(() => {});
      if (mediaId && (!completed||!messageRequested)) await mediaApi('/api/media/' + mediaId, undefined, 'DELETE').catch(() => {});
      if(copiedDocumentUri)await FileSystem.deleteAsync(copiedDocumentUri,{idempotent:true}).catch(()=>{});
      setMediaProgress(null);
      mediaInFlight.current = false;
      setMediaBusy(false);
    }
  };

  const startVoice = async () => {
    if (call || voiceAction.current || voiceBusy || mediaBusy) return;
    const target = captureMediaTarget();
    if (!target.current || (!target.currentPeer && !target.active)) return;
    setVoiceBusy(true);
    try {
      if (!(await AudioModule.requestRecordingPermissionsAsync()).granted) throw new Error('Mikrofon izni verilmedi.');
      if (tokenRef.current !== target.sessionToken) return;
      await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
      await recorder.prepareToRecordAsync();
      recorder.record();
      audioSession.current = target.sessionToken;
      const finish = async (send: boolean) => {
        if (voiceAction.current !== finish) return;
        voiceAction.current = null;
        if (voiceTimeout.current) clearTimeout(voiceTimeout.current);
        voiceTimeout.current = null;
        setVoiceBusy(true);
        setRecordingVoice(false);
        try {
          await recorder.stop();
          const uri = recorder.uri;
          await setAudioModeAsync({ allowsRecording: false });
          if (send && uri && tokenRef.current === audioSession.current) {
            await sendMedia('audio', { uri, name: 'naber-ses.m4a', mime: 'audio/mp4' }, target);
          }
          if (uri) await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
        } catch (error: any) { Alert.alert('Ses kaydı', error.message); }
        finally { setVoiceBusy(false); }
      };
      voiceAction.current = finish;
      setRecordingVoice(true);
      voiceTimeout.current = setTimeout(() => void finish(true), 5 * 60 * 1000);
    } catch (error: any) {
      await setAudioModeAsync({ allowsRecording: false }).catch(() => {});
      Alert.alert('Ses kaydı', error.message);
    } finally { setVoiceBusy(false); }
  };

  const sendLocation = () => {
    const target=captureMediaTarget();
    if(!target.current||(!target.currentPeer&&!target.active)||locationInFlight.current)return;
    const label=target.active?'bu sohbetin üyeleriyle':'@'+target.currentPeer!.username+' ile';
    Alert.alert('Konum paylaş', 'Şu anki konumun '+label+' uçtan uca şifreli mesaj olarak paylaşılacak. Canlı takip açılmaz.', [
      {text:'Vazgeç',style:'cancel'},
      {text:'Konumumu gönder',onPress:async()=>{
        if(locationInFlight.current)return;
        const unchanged=()=>tokenRef.current===target.sessionToken&&meRef.current===target.current&&roomRef.current===target.active&&peerRef.current===target.currentPeer;
        if(!unchanged())return;
        locationInFlight.current=true;setLocationBusy(true);
        try{
          const permission=await Location.requestForegroundPermissionsAsync();
          if(!permission.granted)throw new Error('Konum izni verilmedi.');
          if(!unchanged())return;
          const {coords}=await Location.getCurrentPositionAsync({accuracy:Location.Accuracy.Balanced});
          if(!unchanged())return;
          if(!Number.isFinite(coords.latitude)||!Number.isFinite(coords.longitude)||Math.abs(coords.latitude)>90||Math.abs(coords.longitude)>180)throw new Error('Geçerli konum alınamadı.');
          const text='📍 Konumum: https://maps.google.com/?q='+coords.latitude.toFixed(6)+','+coords.longitude.toFixed(6);
          const plain=sodium.from_string(text);
          if(!privateRef.current)throw new Error('Özel anahtar açık değil.');
          if(target.active){
            const room=target.active,latest=await api(`/api/${room.mode}/${room.id}/members`,undefined,'GET',target.sessionToken);
            if(!unchanged())return;
            const ciphertexts:Record<string,string>={};
            for(const member of latest.members||[])ciphertexts[member.id]=b64(sodium.crypto_box_seal(plain,unb64(member.publicKey)));
            const sent=await api(`/api/${room.mode}/${room.id}/messages`,{ciphertexts},'POST',target.sessionToken);
            if(unchanged())setRoomMessages(previous=>[...previous,{id:sent.id,text,mine:true,createdAt:sent.createdAt}].slice(-300));
          }else{
            const other=target.currentPeer!,owner=target.current!;
            const sent=await api('/api/messages',{to:other.username,ciphertext:b64(sodium.crypto_box_seal(plain,unb64(other.publicKey))),senderCiphertext:b64(sodium.crypto_box_seal(plain,unb64(owner.publicKey)))},'POST',target.sessionToken);
            if(tokenRef.current===target.sessionToken)await saveMessage(other.username,{id:sent.id,text,mine:true,createdAt:sent.createdAt});
          }
        }catch(error:any){if(tokenRef.current===target.sessionToken)Alert.alert('Konum gönderilemedi',error.message||'Konum alınamadı.');}
        finally{locationInFlight.current=false;setLocationBusy(false);}
      }}
    ]);
  };

  const managePendingUploads=async()=>{
    const session=tokenRef.current;
    try{
      const result=await api('/api/media/pending-uploads',undefined,'GET',session);
      if(tokenRef.current!==session)return;
      const rows:Array<{id:string;fileName:string;sizeBytes:number}>=result.uploads||[];
      if(!rows.length)return;
      Alert.alert('Bekleyen büyük dosyalar', rows.map(row=>row.fileName+' · '+(Number(row.sizeBytes)/1024/1024).toFixed(1)+' MB').join('\n')+'\nYalnızca tamamlanmamış yüklemeler iptal edilecek. Gönderilmiş mesajlar silinmeyecek.',[
        {text:'Vazgeç',style:'cancel'},
        {text:'Bekleyenleri iptal et',style:'destructive',onPress:async()=>{
          if(tokenRef.current!==session)return;
          try{for(const row of rows)await api('/api/media/'+row.id+'?pendingOnly=1',undefined,'DELETE',session);Alert.alert('Naber','Bekleyen yüklemeler iptal edildi.');}
          catch(error:any){Alert.alert('İptal edilemedi',error.message);}
        }}
      ]);
    }catch(error:any){Alert.alert('Bekleyen yüklemeler açılamadı',error.message);}
  };

  const chooseMediaQuality=(kind:'image'|'video'|'document')=>{
    const target=captureMediaTarget();
    if(kind==='document'){void sendMedia(kind,undefined,target);return;}
    const pick=(quality:MediaQuality)=>{
      if(tokenRef.current===target.sessionToken&&peerRef.current===target.currentPeer&&roomRef.current===target.active)void sendMedia(kind,undefined,target,quality);
    };
    Alert.alert('Gönderim kalitesi',kind==='image'?'Standart daha az veri kullanır; HD daha fazla ayrıntı korur.':'Standart 480p sınıfı, HD 720p sınıfı. Video sınırı 100 MB.',[
      {text:'Vazgeç',style:'cancel'},{text:'Standart',onPress:()=>pick('standard')},{text:'HD',onPress:()=>pick('hd')}
    ]);
  };

  const renderMediaActions = () => (
    <View style={s.mediaActions}>
      {(['image', 'video', 'document'] as const).map((kind, index) => (
        <Pressable key={kind} accessibilityRole="button" style={({pressed}) => [s.mediaButton, pressed && s.pressed]} disabled={mediaBusy || recordingVoice || voiceBusy}
          onPress={() => chooseMediaQuality(kind)}>
          <Text style={s.mediaButtonText}>{['Fotoğraf', 'Video', 'Belge'][index]}</Text>
        </Pressable>
      ))}
      <Pressable accessibilityRole="button" style={({pressed}) => [s.mediaButton, pressed && s.pressed]} disabled={mediaBusy || voiceBusy}
        onPress={() => recordingVoice ? void voiceAction.current?.(true) : void startVoice()}>
        <Text style={s.mediaButtonText}>{recordingVoice ? 'Durdur ve gönder' : 'Ses kaydet'}</Text>
      </Pressable>
      <Pressable accessibilityRole="button" style={s.mediaButton} disabled={locationBusy || mediaBusy || recordingVoice || voiceBusy} onPress={sendLocation}>
        <Text style={s.mediaButtonText}>{locationBusy?'Konum alınıyor…':'Konum'}</Text>
      </Pressable>
      {mediaProgress!==null&&<Pressable accessibilityRole="button" style={s.mediaButton} onPress={()=>{mediaCancelled.current=true;}}><Text style={s.mediaButtonText}>%{mediaProgress} · İptal</Text></Pressable>}
      {recordingVoice && <Pressable accessibilityRole="button" style={({pressed}) => [s.mediaButton, pressed && s.pressed]} onPress={() => void voiceAction.current?.(false)}>
        <Text style={s.mediaButtonText}>İptal</Text>
      </Pressable>}
    </View>
  );

  const storeSession = async (newToken: string, user: User, secret: string) => {
    tokenRef.current = newToken;
    meRef.current = user;
    privateRef.current = secret;

    setToken(newToken);
    setMe(user);
    setPrivateKey(secret);

    await SecureStore.setItemAsync('nova_token', newToken);
    await SecureStore.setItemAsync(`nova_private_${user.username}`, secret);
  };

  const makePasswordVault = async (secret: Uint8Array, pass: string) => {
    const salt = getRandomValues(new Uint8Array(16));
    const nonce = getRandomValues(new Uint8Array(12));
    const iterations = 310000;
    const key = await pbkdf2Async(sha256, pass, salt, { c: iterations, dkLen: 32 });
    const cipher = gcm(key, nonce).encrypt(secret);
    return JSON.stringify({ v: 1, kdf: 'PBKDF2-SHA256', iterations, salt: b64(salt), nonce: b64(nonce), cipher: b64(cipher) });
  };

  const openPasswordVault = async (vault: string, pass: string) => {
    const v = JSON.parse(vault);
    const key = await pbkdf2Async(sha256, pass, unb64(v.salt), {
      c: v.iterations || 310000,
      dkLen: 32
    });
    try {
      return gcm(key, unb64(v.nonce)).decrypt(unb64(v.cipher));
    } catch {
      throw new Error('Şifreleme anahtarı açılamadı. Şifrenizi kontrol edin.');
    }
  };

  const getHistoryKey = async (username: string) => {
    const storageKey = `nova_history_key_${username}`;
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

    const storageKey = `nova_history_${current.username}_${other}`;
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
      `nova_history_${current.username}_${other}`,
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
      rememberPeer(other);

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
      console.warn('Naber incoming message:', error?.message || error);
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
      console.warn('Naber sync:', error);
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
        if (packet.type === 'call_signal') void handleCallSignal(packet);
        if (packet.type === 'message') void receivePacket(packet);
        if (packet.type === 'group_message') {
          const current = meRef.current;
          const active = roomRef.current;
          if (current && packet.from !== current.username && active?.mode === 'groups' && active.id === packet.groupId) {
            const clear = sodium.crypto_box_seal_open(unb64(packet.ciphertext), unb64(current.publicKey), unb64(privateRef.current));
            if (clear) {
              const incoming: ChatMessage = { id: packet.id, text: sodium.to_string(clear), mine: false, createdAt: packet.createdAt };
              setRoomMessages(previous => previous.some(x => x.id === packet.id) ? previous : [...previous, incoming].slice(-300));
              void loadNativeMedia(incoming);
            }
          }
        }
      } catch (error) {
        console.warn('Naber socket packet:', error);
      }
    };

    socket.onopen = () => {
      void syncPending();
    };

    socket.onclose = () => {
      if (wsRef.current !== socket || tokenRef.current !== sessionToken) return;
      endCall();
      setTimeout(() => {
        if (wsRef.current === socket && tokenRef.current === sessionToken) connectSocket(sessionToken);
      }, 3000);
    };
  }, [endCall, handleCallSignal, receivePacket, syncPending]);

  useEffect(() => {
    let active = true;

    (async () => {
      const savedToken = await SecureStore.getItemAsync('nova_token');
      if (!savedToken || !active) return;

      try {
        await sodium.ready;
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

    const timer = setInterval(() => {
      if (AppState.currentState === 'active') void syncPending();
    }, 12000);

    return () => {
      active = false;
      clearInterval(timer);
      const socket = wsRef.current;
      wsRef.current = null;
      socket?.close();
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
      console.warn('Naber rooms:', error?.message || error);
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
      Keyboard.dismiss();
      roomRef.current = { mode, id: room.id };
      setActiveRoom({ ...room, createdBy: membersResult.createdBy || room.createdBy });
      setRoomSettings(false);
      setRoomMembers(memberList);
      setRoomMessages(decoded);
      for (const item of decoded) void loadNativeMedia(item);
      setRoomDraft(roomDrafts.current[room.id] || '');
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
    if (!name) { Alert.alert('Naber', 'Grup veya konu adını girin.'); return; }
    const members = [...new Set(memberNames.split(/[ ,;]+/).map(x => x.trim().replace(/^@/, '').toLowerCase()).filter(Boolean))];
    try {
      setRoomBusy(true);
      if (roomMode !== 'groups' && roomMode !== 'topics') throw new Error('Önce Gruplar veya Konular sekmesini seçin.');
      const mode: 'groups' | 'topics' = roomMode === 'groups' ? 'groups' : 'topics';
      if (mode === 'groups' && members.length === 0) throw new Error('Grup oluşturmak için en az bir kullanıcı adı ekleyin.');
      const result = await api(mode === 'groups' ? '/api/groups' : '/api/topics', mode === 'groups' ? { name, members } : { title: name, members });
      setRoomName('');
      setMemberNames('');
      await refreshRooms();
      const created: Room = { id: result.id, name: result.name, title: result.title, memberCount: result.members?.length || 1, createdBy: meRef.current?.username };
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
      const latest = await api(`/api/${room.mode}/${room.id}/members`, undefined, 'GET');
      if (roomRef.current !== room) return;
      const recipients: RoomMember[] = latest.members || [];
      setRoomMembers(recipients);
      const ciphertexts: Record<string,string> = {};
      for (const member of recipients) {
        ciphertexts[member.id] = b64(sodium.crypto_box_seal(sodium.from_string(text), unb64(member.publicKey)));
      }
      const result = await api(`/api/${room.mode}/${room.id}/messages`, { ciphertexts });
      if (roomRef.current === room) {
        setRoomMessages(previous => [...previous, { id: result.id, text, mine: true, createdAt: result.createdAt }].slice(-300));
        if (roomDrafts.current[room.id]?.trim() === text) {
          delete roomDrafts.current[room.id];
          setRoomDraft(current => current.trim() === text ? '' : current);
        }
      }
    } catch (error: any) {
      Alert.alert('Mesaj gönderilemedi', error.message || 'Sunucu hatası.');
    }
  };

  const addRoomMembers = async () => {
    const room = roomRef.current;
    if (!room || roomBusy) return;
    const names = [...new Set(memberNames.split(/[ ,;]+/).map(x => x.trim().replace(/^@/, '').toLowerCase()).filter(Boolean))];
    if (!names.length) { Alert.alert('Naber', 'Eklenecek kullanıcı adını yazın.'); return; }
    setRoomBusy(true);
    try {
      const result = await api(`/api/${room.mode}/${room.id}/members`, { members: names });
      if (roomRef.current !== room) return;
      setRoomMembers(result.members || []);
      setMemberNames('');
      await refreshRooms();
    } catch (error: any) { Alert.alert('Kişi eklenemedi', error.message || 'İşlem başarısız.'); }
    finally { setRoomBusy(false); }
  };

  const removeRoomMember = (member: RoomMember) => {
    const room = roomRef.current;
    if (!room || roomBusy || member.username === meRef.current?.username) return;
    Alert.alert('Kişiyi çıkar', '@'+member.username+' bundan sonraki mesajları almayacak.', [
      {text:'Vazgeç',style:'cancel'},
      {text:'Çıkar',style:'destructive',onPress:async()=>{
        if(roomRef.current!==room)return;
        setRoomBusy(true);
        try{
          const result=await api(`/api/${room.mode}/${room.id}/members/${member.id}`,undefined,'DELETE');
          if(roomRef.current===room)setRoomMembers(result.members||[]);
          await refreshRooms();
        }catch(error:any){Alert.alert('Kişi çıkarılamadı',error.message||'İşlem başarısız.');}
        finally{setRoomBusy(false);}
      }}
    ]);
  };

  const deleteRoom = () => {
    const room=roomRef.current;
    if(!room||roomBusy)return;
    const label=room.mode==='groups'?'Grup':'Konu';
    Alert.alert(label+' silinsin mi?', 'Sohbet tüm üyeler için kapanacak. Bu işlem geri alınamaz.', [
      {text:'Vazgeç',style:'cancel'},
      {text:'Sil',style:'destructive',onPress:async()=>{
        if(roomRef.current!==room)return;
        setRoomBusy(true);
        try{
          await api(`/api/${room.mode}/${room.id}`,undefined,'DELETE');
          if(roomRef.current===room){delete roomDrafts.current[room.id];closeConversation();}
          await refreshRooms();
        }catch(error:any){Alert.alert(label+' silinemedi',error.message||'İşlem başarısız.');}
        finally{setRoomBusy(false);}
      }}
    ]);
  };

  const syncActiveRoom = useCallback(async () => {
    const room = roomRef.current;
    const current = meRef.current;
    if (!room || !current) return;
    try {
      const [result, membership] = await Promise.all([api(`/api/${room.mode}/${room.id}/messages`, undefined, 'GET'),api(`/api/${room.mode}/${room.id}/members`,undefined,'GET')]);
      const decoded: ChatMessage[] = [];
      for (const row of result.messages || []) {
        try {
          const clear = sodium.crypto_box_seal_open(unb64(row.ciphertext), unb64(current.publicKey), unb64(privateRef.current));
          if (clear) decoded.push({ id: row.id, text: sodium.to_string(clear), mine: row.sender === current.username, createdAt: row.createdAt });
        } catch {}
      }
      if (roomRef.current !== room || meRef.current !== current) return;
      setRoomMembers(membership.members || []);
      setRoomMessages(decoded);
      for (const item of decoded) void loadNativeMedia(item);
    } catch(error:any) { if(error.status===404&&roomRef.current===room){roomRef.current=null;setActiveRoom(null);setRoomMessages([]);setRoomMembers([]);setRoomSettings(false);void refreshRooms();} }
  }, [api, loadNativeMedia, refreshRooms]);

  useEffect(() => {
    if (!activeRoom) return;
    const timer = setInterval(() => { if (AppState.currentState === 'active') void syncActiveRoom(); }, 7000);
    return () => clearInterval(timer);
  }, [activeRoom, syncActiveRoom]);

  const register = async () => {

    if (password.length < 6) { Alert.alert('Naber', 'Şifre en az 6 karakter olmalı.'); return; }
    try {
      await waitForAuthCrypto();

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
      Alert.alert('Naber', error.message);
    }
  };

  const login = async () => {
    try {
      await waitForAuthCrypto();

      const result = await api('/api/login', {
        username: username.trim().toLowerCase(),
        password
      }, 'POST', '');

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

      if (!secret) {
        Alert.alert('Özel anahtar bulunamadı', 'Bu cihazda şifreleme anahtarı yok. Hesap kurtarma ekranından kurtarma anahtarınızla hesabı kurtarın.');
        return;
      }

      await storeSession(result.token, result.user, secret);
      connectSocket(result.token);
    } catch (error: any) {
      Alert.alert('Naber', error.message);
    }
  };

  const recover = async () => {
    if (newPassword.length < 6) { Alert.alert('Naber', 'Yeni şifre en az 6 karakter olmalı.'); return; }
    try {
      await waitForAuthCrypto();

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

      Alert.alert('Naber', 'Hesabın kurtarıldı ve bu cihazda oturum açıldı.');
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
      Keyboard.dismiss();
      peerRef.current = user;
      setPeer(user);
      setDraft(directDrafts.current[user.username] || '');
      setTarget(user.username);
      rememberPeer(user.username);

      await loadHistory(user.username);
      await syncPending();
    } catch (error: any) {
      Alert.alert('Naber', error.message);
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

      if (directDrafts.current[currentPeer.username]?.trim() === text) {
        delete directDrafts.current[currentPeer.username];
        if (peerRef.current?.username === currentPeer.username) {
          setDraft(current => current.trim() === text ? '' : current);
        }
      }
    } catch (error: any) {
      Alert.alert('Mesaj gönderilemedi', error.message);
    }
  };

  const logout = async () => {
    endCall('hangup');
    await voiceAction.current?.(false);
    try {
      await api('/api/logout');
    } catch {
      // Oturum sunucuda zaten kapanmış olabilir.
    }

    const socket = wsRef.current;
    wsRef.current = null;
    socket?.close();
    await SecureStore.deleteItemAsync('nova_token');

    tokenRef.current = '';
    meRef.current = null;
    privateRef.current = '';
    peerRef.current = null;

    setToken('');
    setMe(null);
    setPrivateKey('');
    setPeer(null);
    setMessages([]);
    setMediaUris({});
    setDownloadingIds({});
    setDownloadProgress({});
    setActiveRoom(null);
    roomRef.current = null;
    setRoomMode('direct');
    setRoomMembers([]);
    setRoomMessages([]);
    setDraft('');
    setRoomDraft('');
    directDrafts.current = {};
    roomDrafts.current = {};
    recentOwnerRef.current = '';
    recentPeersRef.current = [];
    setRecentPeers([]);
    setPassword('');
  };

  const closeConversation = useCallback(() => {
    Keyboard.dismiss();
    peerRef.current = null;
    roomRef.current = null;
    setPeer(null);
    setActiveRoom(null);
    setMessages([]);
    setRoomMessages([]);
    setRoomSettings(false);
    setMemberNames('');
  }, []);

  useEffect(() => {
    if (Platform.OS !== 'android' || (!peer && !activeRoom)) return;
    const listener = BackHandler.addEventListener('hardwareBackPress', () => {
      closeConversation();
      return true;
    });
    return () => listener.remove();
  }, [peer, activeRoom, closeConversation]);

  if (recoveryShown) {
    return (
      <View style={s.root}>
        <Text style={s.logo}>NBR</Text>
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
            Alert.alert('Naber', 'Anahtarı güvenli bir yere kaydettiğinden emin ol.');
          }}
        >
          <Text style={s.buttonText}>Kaydettim, devam et</Text>
        </Pressable>
      </View>
    );
  }

  const submitAuth = async () => {
    if (authInFlight.current) return;
    if (!username.trim() || (screen === 'recover' ? !recoveryKeyInput.trim() : !password)) {
      Alert.alert('Naber', 'Gerekli alanları doldur.');
      return;
    }
    Keyboard.dismiss();
    authInFlight.current = true;
    setAuthBusy(true);
    try {
      await (screen === 'register' ? register : screen === 'recover' ? recover : login)();
    } finally {
      authInFlight.current = false;
      setAuthBusy(false);
    }
  };

  if (!me) {
    return (
      <KeyboardAvoidingView
        style={s.authShell}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <ScrollView contentContainerStyle={s.authRoot} keyboardShouldPersistTaps="always" keyboardDismissMode="on-drag">
        <View style={s.authBrand}><View style={s.brandDot} /><Text style={s.logo}>NBR</Text></View>
        <View style={s.authContent}>
          <Text style={s.authTitle}>{screen === 'recover' ? 'Hesabını kurtar' : screen === 'register' ? 'Naber’e katıl' : 'Naber adamım'}</Text>
          <Text style={s.authSubtitle}>{screen === 'recover' ? 'Hesabını açarken oluşturduğun kurtarma anahtarını gir.' : screen === 'register' ? 'Telefon numarası yok. E-posta yok. Sadece Naber.' : 'Bağlantıda kalmanın daha sakin ve güvenli yolu.'}</Text>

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
                <TextInput style={s.input} placeholder="Yeni şifreni gir" secureTextEntry value={newPassword} onChangeText={setNewPassword} returnKeyType="go" onSubmitEditing={() => void submitAuth()} />
              </View>
            </>
          ) : (
            <View style={s.fieldGroup}>
              <Text style={s.fieldLabel}>Şifre</Text>
              <TextInput style={s.input} placeholder="Şifreni gir" secureTextEntry value={password} onChangeText={setPassword} returnKeyType="go" onSubmitEditing={() => void submitAuth()} />
            </View>
          )}

          <Pressable style={s.button} accessibilityRole="button" disabled={authBusy} onPress={submitAuth}>
            <Text style={s.buttonText}>{authBusy ? 'İşleniyor…' : screen === 'register' ? 'Hesap oluştur' : screen === 'recover' ? 'Kurtarma anahtarını doğrula' : 'Giriş yap'}</Text>
          </Pressable>
          <View style={s.authLinks}>
            <Pressable accessibilityRole="button" disabled={authBusy} hitSlop={6} onPress={() => setScreen('login')}><Text style={s.authLink}>Giriş yap</Text></Pressable>
            <Pressable accessibilityRole="button" disabled={authBusy} hitSlop={6} onPress={() => setScreen('register')}><Text style={s.authLink}>Hesap oluştur</Text></Pressable>
            <Pressable accessibilityRole="button" disabled={authBusy} hitSlop={6} onPress={() => setScreen('recover')}><Text style={s.authLink}>Kurtarma anahtarı</Text></Pressable>
          </View>
        </View>
        <Text style={s.authFooter}>Telefon numarası yok. E-posta yok. Sadece Naber.</Text>
        </ScrollView>
      </KeyboardAvoidingView>
    );
  }

  const inConversation = Boolean(peer || activeRoom);
  return (
    <KeyboardAvoidingView
      style={s.root}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      {!inConversation && <View style={s.top}>
        <View style={s.authBrand}><View style={s.brandDot} /><Text style={s.logo}>NBR</Text></View>
        <Pressable onPress={logout}><Text style={s.logout}>Çıkış</Text></Pressable>
      </View>}

      {call && <View style={s.callPanel}>
        <Text style={s.heading}>@{call.peer} · {call.media === 'video' ? 'Görüntülü arama' : 'Sesli arama'}</Text>
        <Text style={s.small}>{({ incoming: 'Gelen arama', calling: 'Aranıyor…', connecting: 'Bağlanıyor…', connected: 'Görüşme sürüyor' })[call.phase]}</Text>
        {call.media === 'video' && NativeCallVideo && (call.local || call.remote) && <View style={s.callVideo}>
          {call.remote && <NativeCallVideo style={StyleSheet.absoluteFill} streamURL={call.remote.toURL()} objectFit="cover" />}
          {call.local && !call.cameraOff && <NativeCallVideo style={s.callPreview} streamURL={call.local.toURL()} objectFit="cover" mirror zOrder={1} />}
        </View>}
        <View style={s.callActions}>
          {call.phase === 'incoming' ? <>
            <Pressable style={s.smallButton} onPress={async () => { if (voiceBusy) return; await voiceAction.current?.(false); acceptCall(); }}><Text>Kabul et</Text></Pressable>
            <Pressable style={s.smallButton} onPress={() => endCall('decline')}><Text>Reddet</Text></Pressable>
          </> : <>
            {call.local && <Pressable style={s.smallButton} onPress={() => toggleCallTrack('audio')}><Text>{call.muted ? 'Sesi aç' : 'Sessize al'}</Text></Pressable>}
            {call.local && call.media === 'video' && <Pressable style={s.smallButton} onPress={() => toggleCallTrack('video')}><Text>{call.cameraOff ? 'Kamerayı aç' : 'Kamerayı kapat'}</Text></Pressable>}
            <Pressable style={s.smallButton} onPress={() => endCall('hangup')}><Text>Bitir</Text></Pressable>
          </>}
        </View>
      </View>}

      {!inConversation && <>
      <View style={s.messagesTitleRow}>
        <View><Text style={s.messagesTitle}>Mesajlar</Text><Text style={s.small}>@{me.username}</Text></View>
        <Pressable style={s.newChatButton} onPress={() => setPeer(null)}><Text style={s.newChatPlus}>＋</Text></Pressable>
      </View>

      {roomMode !== 'discover' && <View style={s.shareRow}>
        <Text style={s.small}>Kişisel bağlantın</Text>
        <Pressable onPress={() => Share.share({ message: `Naber’de benimle sohbet et: ${APP_LINK_BASE ? `${APP_LINK_BASE}/u/${me?.username}` : `naber://user/${me?.username}`}` })}>
          <Text style={s.link}>Paylaş</Text>
        </Pressable>
      </View>}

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
        <Pressable style={[s.roomTab,roomMode==='discover'&&s.roomTabActive]} onPress={() => { Keyboard.dismiss();setRoomMode('discover');setActiveRoom(null);roomRef.current=null;peerRef.current=null;setPeer(null); }}><Text style={s.roomTabText}>Keşfet</Text></Pressable>
      </View>
      </>}
      {(roomMode === 'groups' || roomMode === 'topics') && !activeRoom ? (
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
      {roomMode === 'discover' && !inConversation && me ? <DiscoverScreen api={api} apiBase={API} sessionToken={token} username={me.username} onChat={openChat} /> : null}
      {activeRoom ? (
        <>
          <View style={s.chatHeader}>
            <Pressable accessibilityRole="button" accessibilityLabel="Sohbet listesine dön" onPress={closeConversation} style={s.backButton}><Text style={s.link}>‹ Geri</Text></Pressable>
            <Text style={s.heading}>{activeRoom.name || activeRoom.title || 'Sohbet'}</Text>
            <Text style={s.small}>{roomMembers.length} kişi</Text>
          </View>
          <Pressable accessibilityRole="button" onPress={()=>{Keyboard.dismiss();setRoomSettings(v=>!v);}} style={s.roomItem}>
            <Text style={s.link}>{roomSettings?'Üye yönetimini kapat':'Üyeler ve sohbet yönetimi'}</Text>
          </Pressable>
          {roomSettings ? (
            <ScrollView style={{maxHeight:210}} keyboardShouldPersistTaps="always">
              {roomMembers.map(member=><View key={member.id} style={[s.searchRow,{justifyContent:'space-between'}]}>
                <Text style={s.body}>@{member.username}{member.username===activeRoom.createdBy?' · Kurucu':''}</Text>
                {activeRoom.createdBy===me?.username&&member.username!==me?.username?<Pressable disabled={roomBusy} onPress={()=>removeRoomMember(member)}><Text style={{color:'#b42318',fontWeight:'700'}}>Çıkar</Text></Pressable>:null}
              </View>)}
              {activeRoom.createdBy===me?.username?<><View style={s.searchRow}>
                <TextInput style={[s.input,{flex:1}]} placeholder="Kullanıcı adı ekle" value={memberNames} onChangeText={setMemberNames} autoCapitalize="none" />
                <Pressable disabled={roomBusy} style={s.smallButton} onPress={() => void addRoomMembers()}><Text style={s.buttonText}>Ekle</Text></Pressable>
              </View><Pressable disabled={roomBusy} style={s.roomItem} onPress={deleteRoom}><Text style={{color:'#b42318',fontWeight:'700'}}>{roomMode==='groups'?'Grubu sil':'Konuyu sil'}</Text></Pressable></>:null}
            </ScrollView>
          ) : null}
          <ScrollView style={s.chat} keyboardShouldPersistTaps="always" keyboardDismissMode="on-drag" contentContainerStyle={{paddingBottom:12}}>
            {roomMessages.map(item => {
              return <View key={item.id} style={[s.bubble,item.mine?s.mine:s.theirs]}>
                <MediaMessage item={item} uri={mediaUris[item.id]} downloading={downloadingIds[item.id]} downloadProgress={downloadProgress[item.id]} onDownload={()=>void loadNativeMedia(item,true)} onCancel={()=>{const owner=meRef.current?.id;if(owner)cancelledDownloads.current.add(owner+':'+item.id)}} />
              </View>;
            })}
          </ScrollView>
          {renderMediaActions()}
          <View style={s.sendRow}>
            <TextInput style={[s.input,s.composeInput]} placeholder="Mesaj yaz" value={roomDraft} onChangeText={value => { setRoomDraft(value); const room = roomRef.current; if (room) roomDrafts.current[room.id] = value; }} multiline />
            <Pressable style={s.smallButton} onPress={() => void sendRoomText()}><Text style={s.buttonText}>Gönder</Text></Pressable>
          </View>
        </>
      ) : peer ? (
        <>
          <View style={s.chatHeader}>
            <Pressable accessibilityRole="button" accessibilityLabel="Sohbet listesine dön" onPress={closeConversation} style={s.backButton}><Text style={s.link}>‹ Geri</Text></Pressable>
            <Text numberOfLines={1} style={[s.heading,s.peerTitle]}>@{peer.username}</Text>
            <View style={s.callActions}>
              <Pressable
                style={s.iconButton}
                accessibilityRole="button"
                accessibilityLabel="Sesli arama"
                disabled={Boolean(call) || voiceBusy}
                onPress={async () => { await voiceAction.current?.(false); startCall(peer.username, 'audio'); }}
              >
                <Svg width={30} height={30} viewBox="0 0 30 30" fill="none">
                  <Path d="M8.05 4.75 11.1 4.2c.72-.13 1.42.3 1.63 1l1.28 4.2c.18.6-.05 1.24-.56 1.58l-1.92 1.28a16.4 16.4 0 0 0 7.43 7.43l1.28-1.92c.34-.51.98-.74 1.58-.56l4.2 1.28c.7.21 1.13.91 1 1.63l-.55 3.05c-.13.72-.76 1.24-1.49 1.24C12.08 24.43 5.57 17.92 5.57 10.1c0-.73.52-1.36 1.24-1.49Z" stroke="#263746" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" />
                </Svg>
              </Pressable>
              <Pressable
                style={s.iconButton}
                accessibilityRole="button"
                accessibilityLabel="Görüntülü arama"
                disabled={Boolean(call) || voiceBusy}
                onPress={async () => { await voiceAction.current?.(false); startCall(peer.username, 'video'); }}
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
            keyboardShouldPersistTaps="always"
            keyboardDismissMode="on-drag"
            contentContainerStyle={{ paddingBottom: 12 }}
          >
            {messages.map(item => {
              return <View key={item.id} style={[s.bubble, item.mine ? s.mine : s.theirs]}>
                <MediaMessage item={item} uri={mediaUris[item.id]} downloading={downloadingIds[item.id]} downloadProgress={downloadProgress[item.id]} onDownload={()=>void loadNativeMedia(item,true)} onCancel={()=>{const owner=meRef.current?.id;if(owner)cancelledDownloads.current.add(owner+':'+item.id)}} />
              </View>;
            })}
          </ScrollView>
          {renderMediaActions()}
          <View style={s.sendRow}>
            <TextInput
              style={[s.input, s.composeInput]}
              placeholder="Mesaj yaz"
              value={draft}
              onChangeText={value => { setDraft(value); const currentPeer = peerRef.current; if (currentPeer) directDrafts.current[currentPeer.username] = value; }}
              multiline
            />
            <Pressable style={s.smallButton} onPress={send}>
              <Text style={s.buttonText}>Gönder</Text>
            </Pressable>
          </View>
        </>
      ) : roomMode === 'direct' ? (
        <ScrollView style={s.chat} keyboardShouldPersistTaps="always" keyboardDismissMode="on-drag">
          {recentPeers.map(name => (
            <Pressable key={name} style={s.roomItem} accessibilityRole="button" onPress={() => void openChat(name)}>
              <Text style={s.roomItemTitle}>@{name}</Text>
              <Text style={s.link}>Aç ›</Text>
            </Pressable>
          ))}
          {recentPeers.length === 0 && <Text style={s.body}>Sohbet başlatmak için kullanıcı adını yaz.</Text>}
        </ScrollView>
      ) : null}

      {!inConversation && roomMode !== 'discover' && <Text style={s.note}>
        Mesajlar cihazında saklanır. Teslim edilmemiş şifreli mesajlar alıcı teslim alana kadar sunucuda bekler.
      </Text>}
    </KeyboardAvoidingView>
  );
}

const s = StyleSheet.create({
  root:{flex:1,backgroundColor:'#FFFFFF',paddingHorizontal:20,paddingTop:Platform.OS==='ios'?60:38,paddingBottom:18},
  authShell:{flex:1,backgroundColor:'#F7F8FA'},
  authRoot:{flexGrow:1,paddingHorizontal:28,paddingTop:Platform.OS==='ios'?74:48,paddingBottom:26,justifyContent:'space-between'},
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
  mediaButton:{backgroundColor:'#38586B',borderRadius:12,minHeight:44,paddingHorizontal:10,justifyContent:'center'},
  mediaButtonText:{color:'#FFFFFF',fontWeight:'700',fontSize:13},
  pressed:{opacity:0.7},
  mediaActions:{flexShrink:0,flexDirection:'row',flexWrap:'wrap',gap:6,marginBottom:6},
  callActions:{flexDirection:'row',alignItems:'center',flexWrap:'wrap',gap:8},
  callPanel:{padding:12,backgroundColor:'#EEF4F6',gap:8,borderRadius:12},
  callVideo:{height:180,backgroundColor:'#122231',borderRadius:10,overflow:'hidden'},
  callPreview:{position:'absolute',right:8,bottom:8,width:64,height:90},
  iconButton:{width:58,height:58,borderRadius:18,backgroundColor:'#EEF2F4',alignItems:'center',justifyContent:'center'},
  chat:{flex:1,minHeight:0,backgroundColor:'#FFFFFF',padding:10},
  backButton:{minHeight:44,justifyContent:'center',paddingRight:8},
  peerTitle:{flex:1,flexShrink:1,marginHorizontal:6},
  composeInput:{flex:1,minHeight:44,maxHeight:104,marginBottom:0,paddingVertical:10},
  bubble:{maxWidth:'85%',padding:13,borderRadius:20,marginVertical:6},
  mine:{alignSelf:'flex-end',backgroundColor:'#EAF0F2',borderWidth:0},
  theirs:{alignSelf:'flex-start',backgroundColor:'#F5F7F9',borderWidth:0},
  messageText:{color:'#263746',fontSize:16,lineHeight:23},
  sendRow:{flexShrink:0,flexDirection:'row',gap:8,alignItems:'center',marginTop:4,paddingTop:8,borderTopWidth:1,borderTopColor:'#E4E9EE'},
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
