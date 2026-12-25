import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { Alert, PermissionsAndroid, Platform } from 'react-native';
import Constants from 'expo-constants';
import type { MediaStream, RTCPeerConnection } from 'react-native-webrtc';

type WebRTC = typeof import('react-native-webrtc');
type CallMedia = 'audio' | 'video';
type Description = { type: 'offer' | 'answer'; sdp: string };
type Candidate = { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null };
type CallEvents = {
  track: { streams: MediaStream[] };
  connectionstatechange: unknown;
  icecandidate: { candidate: { toJSON(): Candidate } | null };
};
type Signal =
  | { type: 'offer'; description: Description; media: CallMedia }
  | { type: 'answer'; description: Description }
  | { type: 'ice'; candidate: Candidate }
  | { type: 'hangup' | 'decline' | 'busy' | 'unavailable' };

type Call = {
  peer: string;
  media: CallMedia;
  phase: 'incoming' | 'calling' | 'connecting' | 'connected';
  muted?: boolean;
  cameraOff?: boolean;
  local?: MediaStream;
  remote?: MediaStream;
};

type ActiveCall = {
  call: Call;
  offer?: Description;
  connection?: RTCPeerConnection;
  localIce: Candidate[];
  remoteIce: Candidate[];
  sentDescription: boolean;
  timer?: ReturnType<typeof setTimeout>;
};

let rtcModule: WebRTC | undefined;
if (Platform.OS !== 'web' && Constants.executionEnvironment !== 'storeClient') {
  try { rtcModule = require('react-native-webrtc') as WebRTC; } catch {}
}
export const NativeCallVideo = rtcModule?.RTCView;

function transmit(socket: WebSocket | null, peer: string, signal: Signal) {
  if (socket?.readyState !== WebSocket.OPEN) throw new Error('Arama bağlantısı hazır değil.');
  socket.send(JSON.stringify({ type: 'call_signal', to: peer, signal }));
}

async function requestPermissions(media: CallMedia) {
  if (Platform.OS !== 'android') return;
  const permissions = [PermissionsAndroid.PERMISSIONS.RECORD_AUDIO];
  const result = await PermissionsAndroid.requestMultiple(
    media === 'video' ? [...permissions, PermissionsAndroid.PERMISSIONS.CAMERA] : permissions
  );
  if (Object.values(result).some(status => status !== PermissionsAndroid.RESULTS.GRANTED)) {
    throw new Error('Arama için mikrofon ve seçilen arama türüne uygun kamera izni gerekli.');
  }
}

export function useNativeCalls(socket: RefObject<WebSocket | null>) {
  const active = useRef<ActiveCall | null>(null);
  const [call, setCall] = useState<Call | null>(null);

  const update = useCallback((session: ActiveCall, patch: Partial<Call>) => {
    if (active.current !== session) return;
    session.call = { ...session.call, ...patch };
    setCall(session.call);
  }, []);

  const finish = useCallback((notification?: 'hangup' | 'decline') => {
    const session = active.current;
    if (!session) return;
    active.current = null;
    if (session.timer) clearTimeout(session.timer);
    if (notification) {
      try { transmit(socket.current, session.call.peer, { type: notification }); } catch {}
    }
    session.connection?.close();
    for (const track of session.call.local?.getTracks() ?? []) track.stop();
    setCall(null);
  }, [socket]);

  useEffect(() => () => finish('hangup'), [finish]);

  const fail = useCallback((session: ActiveCall, error: unknown) => {
    if (active.current !== session) return;
    finish('hangup');
    Alert.alert('Arama', error instanceof Error ? error.message : 'Bağlantı kurulamadı.');
  }, [finish]);

  const begin = useCallback((peer: string, media: CallMedia, offer?: Description) => {
    const session: ActiveCall = {
      call: { peer, media, phase: offer ? 'incoming' : 'calling' },
      offer, sentDescription: false, localIce: [], remoteIce: []
    };
    active.current = session;
    setCall(session.call);
    session.timer = setTimeout(() => fail(session, new Error('Arama zaman aşımına uğradı.')), 45000);
    return session;
  }, [fail]);

  const connect = useCallback(async (session: ActiveCall) => {
    if (!rtcModule) throw new Error('Aramalar Naber’in yerel iOS veya Android derlemesini gerektirir.');
    await requestPermissions(session.call.media);
    if (active.current !== session) return;
    const local = await rtcModule.mediaDevices.getUserMedia({
      audio: true,
      video: session.call.media === 'video' ? { facingMode: 'user' } : false
    });
    if (active.current !== session) {
      local.getTracks().forEach(track => track.stop());
      return;
    }
    update(session, { local });
    const pc = new rtcModule.RTCPeerConnection({
      iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }]
    });
    session.connection = pc;
    local.getTracks().forEach(track => pc.addTrack(track, local));
    // The native implementation provides these EventTarget methods, but its declarations omit them.
    const events = pc as RTCPeerConnection & {
      addEventListener<T extends keyof CallEvents>(name: T, listener: (event: CallEvents[T]) => void): void;
    };
    events.addEventListener('track', event => update(session, { remote: event.streams[0] }));
    events.addEventListener('connectionstatechange', () => {
      if (pc.connectionState === 'connected') {
        if (session.timer) clearTimeout(session.timer);
        update(session, { phase: 'connected' });
      } else if (pc.connectionState === 'failed') {
        fail(session, new Error('Arama bağlantısı kurulamadı.'));
      }
    });
    events.addEventListener('icecandidate', event => {
      if (active.current !== session || !event.candidate) return;
      const candidate = event.candidate.toJSON();
      if (!session.sentDescription) session.localIce.push(candidate);
      else {
        try { transmit(socket.current, session.call.peer, { type: 'ice', candidate }); }
        catch (error) { fail(session, error); }
      }
    });
    return pc;
  }, [fail, socket, update]);

  const setRemote = async (session: ActiveCall, pc: RTCPeerConnection, description: Description) => {
    await pc.setRemoteDescription(description);
    for (const candidate of session.remoteIce.splice(0)) await pc.addIceCandidate(candidate);
  };

  const negotiate = useCallback(async (session: ActiveCall) => {
    try {
      const pc = await connect(session);
      if (!pc) return;
      const offer = session.offer;
      if (offer) await setRemote(session, pc, offer);
      const description = offer ? await pc.createAnswer() : await pc.createOffer();
      if (active.current !== session) return;
      await pc.setLocalDescription(description);
      if (active.current !== session || !pc.localDescription) return;
      const sdp = pc.localDescription.sdp;
      transmit(socket.current, session.call.peer, offer
        ? { type: 'answer', description: { type: 'answer', sdp } }
        : { type: 'offer', description: { type: 'offer', sdp }, media: session.call.media });
      session.sentDescription = true;
      for (const candidate of session.localIce.splice(0)) {
        transmit(socket.current, session.call.peer, { type: 'ice', candidate });
      }
    } catch (error) { fail(session, error); }
  }, [connect, fail, socket]);

  const start = useCallback((peer: string, media: CallMedia) => {
    if (!rtcModule) { Alert.alert('Arama', 'Aramalar yerel Naber derlemesini gerektirir.'); return; }
    if (active.current) { Alert.alert('Arama', 'Zaten bir arama sürüyor.'); return; }
    if (socket.current?.readyState !== WebSocket.OPEN) { Alert.alert('Arama', 'Arama bağlantısı hazır değil.'); return; }
    void negotiate(begin(peer, media));
  }, [begin, negotiate, socket]);

  const accept = useCallback(() => {
    const session = active.current;
    if (!session || session.call.phase !== 'incoming') return;
    update(session, { phase: 'connecting' });
    void negotiate(session);
  }, [negotiate, update]);

  const handle = useCallback(async (packet: { from?: string; signal?: Signal }) => {
    const { from, signal } = packet;
    if (!from || !signal) return;
    const session = active.current;
    if (signal.type === 'offer') {
      if (session || !rtcModule) {
        try { transmit(socket.current, from, { type: session ? 'busy' : 'decline' }); } catch {}
      } else if (signal.description?.type === 'offer' && typeof signal.description.sdp === 'string') {
        begin(from, signal.media === 'video' ? 'video' : 'audio', signal.description);
      }
      return;
    }
    if (!session || session.call.peer !== from) return;
    try {
      const pc = session.connection;
      if (signal.type === 'answer' && pc && session.call.phase === 'calling' && signal.description?.type === 'answer') {
        update(session, { phase: 'connecting' });
        await setRemote(session, pc, signal.description);
      } else if (signal.type === 'ice' && typeof signal.candidate?.candidate === 'string') {
        if (pc?.remoteDescription) await pc.addIceCandidate(signal.candidate);
        else if (session.remoteIce.length < 100) session.remoteIce.push(signal.candidate);
      } else if (['hangup', 'decline', 'busy', 'unavailable'].includes(signal.type)) {
        finish();
        Alert.alert('Arama', signal.type === 'busy' ? 'Karşı taraf meşgul.'
          : signal.type === 'unavailable' ? 'Karşı taraf çevrimdışı.'
          : 'Arama sona erdi.');
      }
    } catch (error) { fail(session, error); }
  }, [begin, fail, finish, socket, update]);

  function toggle(kind: 'audio' | 'video') {
    const session = active.current;
    if (!session?.call.local) return;
    const tracks = kind === 'audio' ? session.call.local.getAudioTracks() : session.call.local.getVideoTracks();
    if (!tracks.length) return;
    const enabled = !tracks[0].enabled;
    tracks.forEach(track => { track.enabled = enabled; });
    update(session, kind === 'audio' ? { muted: !enabled } : { cameraOff: !enabled });
  }

  return { call, start, accept, handle, finish, toggle };
}
