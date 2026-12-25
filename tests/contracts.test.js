import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const server = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
const client = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

test('API requires recipient and sender encrypted message copies', () => {
  assert.match(server, /senderCiphertext:\s*z\.string\(\)\.min\(20\)/);
  assert.match(server, /sender_ciphertext\s+TEXT/);
  assert.match(server, /sender_ciphertext\)\s+VALUES/);
});

test('message history returns sender ciphertext to the sender', () => {
  assert.match(server, /CASE WHEN m\.sender_id=\$1 THEN m\.sender_ciphertext ELSE m\.ciphertext END AS ciphertext/);
  assert.match(server, /CASE WHEN latest\.sender_id=\$1 THEN latest\.sender_ciphertext ELSE latest\.ciphertext END AS ciphertext/);
});

test('web text and media send paths include sender encrypted copies', () => {
  assert.match(client, /senderCiphertext:b64\(selfEncrypted\)/);
  assert.doesNotMatch(client, /\.\.\.\(selfEncrypted\?\{senderCiphertext:/);
  assert.match(client, /selfEncrypted=sodium\.crypto_box_seal/);
  assert.match(client, /senderCiphertext:b64\(sodium\.crypto_box_seal\(plain,unb64\(sender\.publicKey\)\)\)/);
});


test('large media is encrypted client-side and stored outside message rows', () => {
  assert.match(server, /CREATE TABLE IF NOT EXISTS media_attachments/);
  assert.match(server, /100 \* 1024 \* 1024/);
  assert.match(server, /25 \* 1024 \* 1024/);
  assert.match(server, /presignMediaUrl\('PUT'/);
  assert.match(client, /crypto_secretbox_easy/);
  assert.match(client, /\/media\/init/);
  assert.match(client, /loadEncryptedMedia/);
});

test('web client validates its private key before encrypted media sends', () => {
  assert.match(client, /privateKey\.length!==sodium\.crypto_box_SECRETKEYBYTES/);
  assert.match(client, /Kurtarma anahtarıyla hesabınızı kurtarın/);
});

test('pending delivery is acknowledged only by the intended recipient', () => {
  assert.match(server, /WHERE id=\$1 AND recipient_id=\$2/);
  assert.match(client, /\/messages\/['\+]\s*\+\s*p\.id\s*\+\s*['\+]\/ack/);
});

test('React Native clients acknowledge delivery through the supported API route', async () => {
  const { readFileSync } = await import('node:fs');
  const rootMobile = readFileSync(new URL('../index.tsx', import.meta.url), 'utf8');
  const expoMobile = readFileSync(new URL('../mobile/app/index.tsx', import.meta.url), 'utf8');
  for (const source of [rootMobile, expoMobile]) {
    assert.match(source, /\/api\/messages\/\$\{packet\.id\}\/ack/);
    assert.match(source, /undefined, 'POST'/);
    assert.doesNotMatch(source, /\/api\/messages\/\$\{packet\.id\}`, undefined, 'DELETE'/);
  }
});

test('websocket signaling requires a valid authenticated session', () => {
  assert.match(server, /SELECT user_id FROM sessions WHERE token_hash=\$1 AND expires_at>now\(\)/);
  assert.match(server, /\['offer','answer','ice','hangup','decline','busy'\]/);
});

test('group and topic media use shared object storage with per-member access control', () => {
  assert.ok(server.includes('CREATE TABLE IF NOT EXISTS media_attachment_recipients'));
  assert.ok(server.includes('groupId: z.string().uuid().optional()'));
  assert.ok(server.includes('topicId: z.string().uuid().optional()'));
  assert.ok(server.includes('FROM media_attachment_recipients mar WHERE mar.media_id=ma.id AND mar.user_id=$2'));
  assert.ok(client.includes('const initTarget=topicId?{topicId}:groupId?{groupId}:{to:recipient}'));
  assert.ok(client.includes("'/groups/'+groupId+'/messages'"));
  assert.ok(client.includes("'/topics/'+topicId+'/messages'"));
});

test('web client can transcode oversized video before enforcing the 100 MB cap', () => {
  assert.match(client, /const compressOversizeVideo=async\(file\)=>/);
  assert.match(client, /new MediaRecorder\(stream/);
  assert.match(client, /file=await compressOversizeVideo\(file\)/);
});

test('Expo mobile app selects, encrypts, uploads, downloads and decrypts media', () => {
  const mobile = readFileSync(new URL('../mobile/app/index.tsx', import.meta.url), 'utf8');
  const packageJson = JSON.parse(readFileSync(new URL('../mobile/package.json', import.meta.url), 'utf8'));
  assert.match(mobile, /launchImageLibraryAsync/);
  assert.match(mobile, /crypto_secretbox_easy\(sourceBytes/);
  assert.match(mobile, /FileSystem\.uploadAsync/);
  assert.match(mobile, /FileSystem\.downloadAsync/);
  assert.match(mobile, /crypto_secretbox_open_easy\(encrypted/);
  assert.ok(packageJson.dependencies['expo-image-picker']);
  assert.ok(packageJson.dependencies['expo-video']);
  assert.ok(packageJson.dependencies['react-native-compressor']);
  assert.match(mobile, /VideoCompressor\.compress/);
});


test('private media relay checks access and completion, then streams encrypted bytes', () => {
  assert.match(server, /app\.get\('\/api\/media\/:id\/content', auth/);
  assert.match(server, /findReadableMedia\(uuidSchema\.parse\(req\.params\.id\),req\.user\.id\)/);
  assert.match(server, /ma\.completed_at IS NOT NULL/);
  assert.match(server, /pipeline\(Readable\.fromWeb\(response\.body\),res\)/);
  assert.match(server, /private, no-store/);
  assert.match(server, /Number\(check\.headers\.get\('content-length'\)\) !== expectedBytes/);
});
test('web and iOS request the same authenticated download relay without exposing media keys in previews', () => {
  const mobile = readFileSync(new URL('../mobile/app/index.tsx', import.meta.url), 'utf8');
  assert.ok(client.includes("meta.downloadPath===expectedPath"));
  assert.ok(client.includes("span.textContent=mediaPreview(item.preview)"));
  assert.ok(mobile.includes("metadata.downloadPath === expectedPath"));
  assert.ok(mobile.includes("Authorization: 'Bearer ' + sessionToken"));
});

test('group and topic owner changes share a transactional lock with message recipient validation', () => {
  assert.match(server, /SELECT created_by FROM \$\{tables\.room\} WHERE id=\$1 FOR UPDATE/);
  assert.match(server, /requireRoomOwner\(req\.user\.id,creator\)/);
  assert.match(server, /current\.rowCount\+added\.length>100/);
  assert.match(server, /userId===creator/);
  assert.match(server, /saveRoomCiphertexts\('groups'/);
  assert.match(server, /saveRoomCiphertexts\('topics'/);
  const mobile = readFileSync(new URL('../mobile/app/index.tsx', import.meta.url), 'utf8');
  assert.ok(mobile.includes('activeRoom.createdBy===me?.username'));
  assert.ok(mobile.includes("style:'destructive'"));
  assert.ok(mobile.includes('addRoomMembers'));
  assert.ok(mobile.includes('removeRoomMember'));
  assert.ok(mobile.includes('deleteRoom'));
});

test('native location is explicitly user-confirmed, foreground-only, and sealed into chat', () => {
 const mobile=readFileSync(new URL('../mobile/app/index.tsx',import.meta.url),'utf8');
 const config=JSON.parse(readFileSync(new URL('../mobile/app.json',import.meta.url),'utf8'));
 assert.match(mobile,/Alert\.alert\('Konum paylaş'/);
 assert.match(mobile,/Location\.requestForegroundPermissionsAsync/);
 assert.match(mobile,/Location\.getCurrentPositionAsync/);
 const location=mobile.slice(mobile.indexOf('const sendLocation'),mobile.indexOf('const chooseMediaQuality'));
 assert.match(location,/crypto_box_seal/);
 assert.doesNotMatch(location,/requestBackgroundPermissionsAsync|watchPositionAsync/);
 const plugin=config.expo.plugins.find(x=>Array.isArray(x)&&x[0]==='expo-location');
 assert.equal(plugin[1].isIosBackgroundLocationEnabled,false);
 assert.equal(plugin[1].isAndroidBackgroundLocationEnabled,false);
});
test('discover has a native three-column grid and public-only explicit publication', () => {
 const mobile=readFileSync(new URL('../mobile/app/index.tsx',import.meta.url),'utf8');
 const discover=readFileSync(new URL('../mobile/lib/discover.tsx',import.meta.url),'utf8');
 assert.match(mobile,/roomMode==='discover'/);
 assert.match(discover,/numColumns=\{3\}/);
 assert.match(discover,/Herkese açık paylaşım/);
 assert.match(discover,/purpose:'discover'/);
 assert.match(server,/ma\.is_public=true AND ma\.completed_at IS NOT NULL AND ma\.media_type=p\.media_type/);
 assert.match(server,/app\.get\('\/api\/discover\/posts\/:id\/media',auth/);
 assert.match(mobile,/Standart.*HD/);
});

test('large documents use bounded geometry and a unique per-part nonce', async () => {
 const {PART_BYTES,DOCUMENT_MAX_BYTES,PART_FORMAT,partCount,partLength,partNonce,checkManifest}=await import('../mobile/lib/media-parts.mjs');
 assert.equal(partCount(DOCUMENT_MAX_BYTES),512);
 assert.equal(partLength(PART_BYTES+1,1),1);
 assert.throws(()=>partCount(DOCUMENT_MAX_BYTES+1));
 assert.throws(()=>partLength(PART_BYTES,1));
 const prefix=new Uint8Array(16);
 assert.equal(new Set(Array.from({length:512},(_,i)=>Buffer.from(partNonce(prefix,i)).toString('hex'))).size,512);
 assert.throws(()=>partNonce(prefix,512));
 assert.throws(()=>checkManifest({format:PART_FORMAT,type:'document',size:PART_BYTES+1,partCount:1,partBytes:PART_BYTES},{format:PART_FORMAT,mediaType:'document',sizeBytes:String(PART_BYTES+1),partCount:2,partBytes:PART_BYTES}));
});
test('native and web chunk clients stream from disk instead of buffering whole large files', () => {
 const mobile=readFileSync(new URL('../mobile/app/index.tsx',import.meta.url),'utf8');
 assert.match(mobile,/input\.readBytes\(expected\)/);
 assert.match(mobile,/handle\.writeBytes\(clear\)/);
 assert.match(client,/file\.slice\(index\*PART_BYTES,index\*PART_BYTES\+expected\)/);
 assert.match(client,/await writer\.write\(clear\)/);
 assert.match(client,/await writer\.close\(\)/);
 assert.match(server,/SELECT \* FROM media_attachments WHERE id=\$1 AND sender_id=\$2 FOR UPDATE/);
 assert.match(server,/Parça değiştirilemez/);
 assert.match(server,/part_count IS NULL/);
});
