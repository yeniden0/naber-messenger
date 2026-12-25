import EmbeddedPostgres from 'embedded-postgres';
import sodium from 'libsodium-wrappers';
import assert from 'node:assert/strict';
import https from 'node:https';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {spawn,execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
process.chdir(fileURLToPath(new URL('..',import.meta.url)));
const certDir=mkdtempSync('/tmp/naber-qa-certs-');
execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-keyout',certDir+'/key.pem','-out',certDir+'/cert.pem','-subj','/CN=127.0.0.1','-addext','subjectAltName=IP:127.0.0.1'],{stdio:'ignore'});
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
const pg=new EmbeddedPostgres({databaseDir:mkdtempSync('/tmp/naber-qa-db-'),user:'postgres',password:'qa-local-only',port:55439,persistent:false,autoRehydrateSymlinks:true,postgresFlags:['-h','127.0.0.1','-c','unix_socket_directories='],onLog:console.log,onError:console.error});
const blobs=new Map();
const storage=https.createServer({key:readFileSync(certDir+'/key.pem'),cert:readFileSync(certDir+'/cert.pem')},async(req,res)=>{
 const path=new URL(req.url,'https://127.0.0.1').pathname;
 if(req.method==='PUT'){const chunks=[];for await(const chunk of req)chunks.push(chunk);blobs.set(path,Buffer.concat(chunks));res.end();return;}
 if(req.method==='DELETE'){blobs.delete(path);res.end();return;}
 const value=blobs.get(path);if(!value){res.statusCode=404;res.end();return;}
 if(req.headers.range&&req.method==='GET'){
  const range=/^bytes=(\d+)-(\d+)$/.exec(req.headers.range);
  if(!range){res.statusCode=416;res.end();return;}
  const low=Number(range[1]),high=Math.min(Number(range[2]),value.length-1);
  if(low>high){res.statusCode=416;res.setHeader('content-range','bytes */'+value.length);res.end();return;}
  res.statusCode=206;res.setHeader('content-range','bytes '+low+'-'+high+'/'+value.length);res.setHeader('accept-ranges','bytes');
  res.setHeader('content-length',high-low+1);res.end(value.subarray(low,high+1));return;
 }
 res.setHeader('content-length',value.length);res.end(req.method==='HEAD'?undefined:value);
});
let child;
const root='http://127.0.0.1:55440';
const req=async(path,token,body,method=body===undefined?'GET':'POST',status=200)=>{
 const response=await fetch(root+path,{method,headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body!==undefined?{'Content-Type':Buffer.isBuffer(body)?'application/octet-stream':'application/json'}:{})},body:body===undefined?undefined:Buffer.isBuffer(body)?body:JSON.stringify(body)});
 const data=response.headers.get('content-type')?.includes('json')?await response.json():Buffer.from(await response.arrayBuffer());
 assert.equal(response.status,status,path+' '+JSON.stringify(Buffer.isBuffer(data)?{size:data.length}:data));
 return data;
};
try{
 await sodium.ready;await pg.initialise();await pg.start();await pg.createDatabase('naber_qa');
 storage.listen(55441,'127.0.0.1');await once(storage,'listening');
 child=spawn(process.execPath,['server.js'],{env:{...process.env,PORT:'55440',DATABASE_URL:'postgres://postgres:qa-local-only@127.0.0.1:55439/naber_qa',PGSSL:'disable',S3_ENDPOINT:'https://127.0.0.1:55441',S3_BUCKET:'fake-qa',S3_ACCESS_KEY_ID:'fake-qa',S3_SECRET_ACCESS_KEY:'fake-qa',NODE_EXTRA_CA_CERTS:certDir+'/cert.pem'},stdio:['ignore','inherit','inherit']});
 let ready=false;for(let n=0;n<100;n++){try{if((await fetch(root+'/api/health')).ok){ready=true;break}}catch{}await new Promise(r=>setTimeout(r,100))}
 assert.ok(ready,'local server health');
 const accounts=[];
 for(const username of ['qa_owner','qa_recipient','qa_other']){
  const kp=sodium.crypto_box_keypair(),b64=x=>sodium.to_base64(x,sodium.base64_variants.URLSAFE_NO_PADDING);
  const account=await req('/api/register',null,{username,password:'test-secret-only',publicKey:b64(kp.publicKey),recoveryKey:b64(randomBytes(32)),recoveryVault:'x'.repeat(60),passwordVault:'x'.repeat(60)},'POST',201);accounts.push({...account,kp});
 }
 const [a,b,c]=accounts;
 let privateId;
 const coords='📍 Konumum: https://maps.google.com/?q=0.123456,-0.123456';
 const sealed=x=>sodium.to_base64(sodium.crypto_box_seal(sodium.from_string(coords),x.kp.publicKey),sodium.base64_variants.URLSAFE_NO_PADDING);
 const location=await req('/api/messages',a.token,{to:b.user.username,ciphertext:sealed(b),senderCiphertext:sealed(a)},'POST',201);
 const inbox=await req('/api/messages/pending',b.token);
 const packet=inbox.messages.find(x=>x.id===location.id);assert.ok(packet);
 const decoded=sodium.crypto_box_seal_open(sodium.from_base64(packet.ciphertext,sodium.base64_variants.URLSAFE_NO_PADDING),b.kp.publicKey,b.kp.privateKey);
 assert.equal(sodium.to_string(decoded),coords);
 assert.equal((await req('/api/messages/pending',c.token)).messages.some(x=>x.id===location.id),false);
 console.log('PASS synthetic location sealed message and intended-recipient-only delivery');

 for(const [kind,mime] of [['image','image/jpeg'],['video','video/mp4'],['audio','audio/m4a'],['document','application/octet-stream']]){
  // Synthetic bytes verify encryption, persistence and authorization, not media decoding.
  const raw=randomBytes(4096),key=sodium.randombytes_buf(32),nonce=sodium.randombytes_buf(24),encrypted=Buffer.from(sodium.crypto_secretbox_easy(raw,nonce,key));
  const init=await req('/api/media/init',a.token,{to:b.user.username,fileName:'qa-'+kind,mimeType:mime,mediaType:kind,sizeBytes:raw.length},'POST',201);
  privateId=init.id;await req('/api/media/'+init.id+'/content',b.token,encrypted,'PUT',404);
  await req('/api'+init.uploadPath,a.token,encrypted,'PUT');
  await req('/api/media/'+init.id+'/content',b.token,undefined,'GET',404);
  await req('/api/media/'+init.id+'/complete',a.token,{});
  const meta=await req('/api/media/'+init.id,b.token);
  await req(meta.downloadPath,c.token,undefined,'GET',404);
  const downloaded=await req(meta.downloadPath,b.token);
  assert.deepEqual(Buffer.from(sodium.crypto_secretbox_open_easy(downloaded,nonce,key)),raw);
  await req('/api'+init.uploadPath,a.token,encrypted,'PUT',404);
  console.log('PASS encrypted '+kind+' upload, download, byte integrity, denied outsider');
 }
 // Public discovery must be opt-in and kept separate from private attachments.
 await req('/api/discover/posts',a.token,{caption:'private must not publish',mediaId:privateId,mediaType:'image'},'POST',400);
 const postBytes=randomBytes(4096);
 const publicUpload=await req('/api/media/init',a.token,{purpose:'discover',fileName:'qa-public.mp4',mimeType:'video/mp4',mediaType:'video',sizeBytes:postBytes.length},'POST',201);
 await req('/api'+publicUpload.uploadPath,a.token,postBytes,'PUT');
 await req('/api/media/'+publicUpload.id+'/complete',a.token,{});
 const post=await req('/api/discover/posts',a.token,{caption:'QA deneme keşfet',mediaId:publicUpload.id,mediaType:'video'},'POST',201);
 const search=await req('/api/discover/posts?q=deneme&author=qa_owner',b.token);
 assert.equal(search.posts[0].id,post.id);assert.equal(search.posts.length,1);
 assert.equal(search.posts[0].storedObjectKey,undefined);
 assert.equal((await req('/api/discover/posts?q=not-found',b.token)).posts.length,0);
 assert.equal((await req('/api/discover/posts?id='+post.id,b.token)).posts.length,1);
 const path=search.posts[0].mediaPath;
 await req(path,null,undefined,'GET',401);
 assert.deepEqual(await req(path,c.token),postBytes);
 const partial=await fetch(root+path,{headers:{Authorization:'Bearer '+b.token,Range:'bytes=5-15'}});
 assert.equal(partial.status,206);assert.deepEqual(Buffer.from(await partial.arrayBuffer()),postBytes.subarray(5,16));
 console.log('PASS public discovery publish/search/author/deep-link/range; private attachment cannot publish');
 for(const mode of ['groups','topics']){
  const room=await req('/api/'+mode,a.token,{...(mode==='groups'?{name:'QA group'}:{title:'QA topic'}),members:[b.user.username]},'POST',201);
  const path='/api/'+mode+'/'+room.id;
  const membership=await req(path+'/members',a.token);assert.equal(membership.members.length,2);assert.equal(membership.createdBy,a.user.username);
  await req(path+'/members',b.token,{members:[c.user.username]},'POST',403);
  const before={ [a.user.id]:'a'.repeat(30),[b.user.id]:'b'.repeat(30)};
  await req(path+'/messages',a.token,{ciphertexts:before},'POST',201);
  const added=await req(path+'/members',a.token,{members:[c.user.username]},'POST',201);assert.equal(added.members.length,3);
  assert.equal((await req(path+'/messages',c.token)).messages.length,0);
  await req(path+'/messages',a.token,{ciphertexts:before},'POST',409);
  await req(path+'/messages',a.token,{ciphertexts:{...before,[c.user.id]:'c'.repeat(30)}},'POST',201);
  assert.equal((await req(path+'/messages',c.token)).messages.length,1);
  await req(path+'/members/'+a.user.id,a.token,undefined,'DELETE',400);
  await req(path+'/members/'+c.user.id,b.token,undefined,'DELETE',403);
  await req(path+'/members/'+c.user.id,a.token,undefined,'DELETE');
  await req(path+'/messages',c.token,undefined,'GET',404);
  await req(path,b.token,undefined,'DELETE',403);
  await req(path,a.token,undefined,'DELETE');
  await req(path+'/members',a.token,undefined,'GET',404);
  assert.equal((await req('/api/users/'+b.user.username,a.token)).username,b.user.username);
  console.log('PASS '+mode+' add/remove/delete scope, membership authorization, historical ciphertext and stale-recipient rejection');
 }
}catch(error){console.error(error);process.exitCode=1;}finally{
 if(child&&child.exitCode===null){child.kill();await once(child,'exit').catch(()=>{})}
 storage.close();await pg.stop().catch(()=>{});rmSync(certDir,{recursive:true,force:true});
}
