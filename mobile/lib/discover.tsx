import React, {useCallback,useEffect,useRef,useState} from 'react';
import {Alert,FlatList,Image,Keyboard,Pressable,ScrollView,Share,StyleSheet,Text,TextInput,View} from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import * as FileSystem from 'expo-file-system/legacy';
import * as VideoThumbnails from 'expo-video-thumbnails';
import {VideoView,useVideoPlayer} from 'expo-video';
import {Image as ImageCompressor,Video as VideoCompressor} from 'react-native-compressor';

type Api=(path:string,body?:unknown,method?:string,authToken?:string)=>Promise<any>;
type Post={id:string;author:string;caption:string;mediaType:'image'|'video';mediaData:string;mediaPath?:string;liked:boolean;boosted:boolean;likeCount:number;boostCount:number;commentCount:number;comments?:Comment[]};
type Comment={id:string;author:string;body:string};
type Media={uri:string;headers?:Record<string,string>};
type Props={api:Api;apiBase:string;sessionToken:string;username:string;onChat:(name:string)=>Promise<void>};
export function discoverSource(post:Post,base:string,token:string):Media {
  const expected='/api/discover/posts/'+encodeURIComponent(post.id)+'/media';
  if(post.mediaPath===expected)return {uri:base+expected,headers:{Authorization:'Bearer '+token}};
  // Older API: use only the media address without credentials.
  return {uri:/^https:\/\//i.test(post.mediaData)||/^data:(image|video)\/[a-z0-9.+-]+;base64,/i.test(post.mediaData)?post.mediaData:''};
}
function Tile({post,base,token,onPress}:{post:Post;base:string;token:string;onPress:()=>void}){
 const [thumb,setThumb]=useState('');
 const media=discoverSource(post,base,token);
 useEffect(()=>{
  if(post.mediaType!=='video'||!media.uri||media.uri.startsWith('data:'))return;
  let alive=true;
  void VideoThumbnails.getThumbnailAsync(media.uri,{time:0,headers:media.headers}).then(result=>{if(alive)setThumb(result.uri)}).catch(()=>{});
  return()=>{alive=false};
 },[post.id,media.uri,token]);
 return <Pressable accessibilityRole="button" accessibilityLabel={'@'+post.author+' '+(post.mediaType==='video'?'video':'fotoğraf')} style={styles.tile} onPress={onPress}>
  {post.mediaType==='image'?<Image source={media} style={styles.tileImage} resizeMode="cover"/>:thumb?<Image source={{uri:thumb}} style={styles.tileImage} resizeMode="cover"/>:<View style={styles.placeholder}><Text style={styles.play}>▶</Text></View>}
  {post.mediaType==='video'&&<Text style={styles.videoTag}>▶</Text>}
 </Pressable>;
}
function PostVideo({source}:{source:Media}){
 const player=useVideoPlayer(source,video=>{video.loop=false;});
 return <VideoView player={player} nativeControls contentFit="contain" style={styles.detailMedia}/>;
}
export function DiscoverScreen({api,apiBase,sessionToken,username,onChat}:Props){
 const [posts,setPosts]=useState<Post[]>([]),[query,setQuery]=useState(''),[profile,setProfile]=useState(''),[selected,setSelected]=useState<Post|null>(null);
 const [loading,setLoading]=useState(false),[error,setError]=useState(''),[caption,setCaption]=useState(''),[comment,setComment]=useState(''),[busy,setBusy]=useState(false),[more,setMore]=useState(true);
 const requestSeq=useRef(0),posting=useRef(false),mutation=useRef(false),offset=useRef(0);
 const alive=useRef(true);
 useEffect(()=>{alive.current=true;return()=>{alive.current=false;++requestSeq.current}},[]);
 const refresh=useCallback(async(append=false)=>{
  const seq=++requestSeq.current;setLoading(true);setError('');
  const nextOffset=append?offset.current:0;
  const path='/api/discover/posts?q='+encodeURIComponent(query.trim())+(profile?'&author='+encodeURIComponent(profile):'')+'&offset='+nextOffset;
  try{
   const data=await api(path,undefined,'GET',sessionToken);
   if(!alive.current||seq!==requestSeq.current)return;
   const rows:Post[]=(data.posts||[]).filter((p:Post)=>!profile||p.author===profile);
   offset.current=nextOffset+(data.posts||[]).length;
   setMore((data.posts||[]).length===100);
   setPosts(previous=>append?[...new Map([...previous,...rows].map(p=>[p.id,p])).values()]:rows);
  }catch(e:any){if(alive.current&&seq===requestSeq.current)setError(e.message||'Keşfet yüklenemedi.');}
  finally{if(alive.current&&seq===requestSeq.current)setLoading(false);}
 },[api,query,profile,sessionToken]);
 useEffect(()=>{const timer=setTimeout(()=>void refresh(),250);return()=>{clearTimeout(timer);++requestSeq.current}},[refresh]);
 const open=(p:Post)=>{Keyboard.dismiss();setComment('');setSelected(p)};
 const change=(next:Post)=>{setSelected(previous=>previous?.id===next.id?next:previous);setPosts(previous=>previous.map(p=>p.id===next.id?next:p));};
 const act=async(kind:'like'|'boost')=>{
  if(!selected||mutation.current)return;const item=selected;mutation.current=true;setBusy(true);
  try{
   const response=await api('/api/discover/posts/'+item.id+'/'+kind,{},'POST',sessionToken);
   if(alive.current)change(kind==='like'?{...item,liked:response.active,likeCount:response.count}:{...item,boosted:response.active,boostCount:response.count});
  }catch(e:any){if(alive.current)Alert.alert('İşlem başarısız',e.message);}
  finally{mutation.current=false;if(alive.current)setBusy(false);}
 };
 const addComment=async()=>{
  if(!selected||!comment.trim()||mutation.current)return;const item=selected,body=comment.trim();mutation.current=true;setBusy(true);
  try{const response=await api('/api/discover/posts/'+item.id+'/comments',{body},'POST',sessionToken);if(alive.current){change({...item,comments:[...(item.comments||[]),response],commentCount:item.commentCount+1});setComment('');Keyboard.dismiss();}}
  catch(e:any){if(alive.current)Alert.alert('Yorum gönderilemedi',e.message);}
  finally{mutation.current=false;if(alive.current)setBusy(false);}
 };
 const publish=async(kind:'image'|'video')=>{
  if(posting.current)return;posting.current=true;setBusy(true);
  let mediaId:string|undefined,publishRequested=false;
  try{
   const permission=await ImagePicker.requestMediaLibraryPermissionsAsync();
   if(!permission.granted)throw Error('Galeri izni verilmedi.');
   const choice=await ImagePicker.launchImageLibraryAsync({mediaTypes:kind==='image'?['images']:['videos'],quality:1,exif:false});
   if(choice.canceled||!choice.assets.length||!alive.current)return;
   const asset=choice.assets[0];
   const confirmed=await new Promise<boolean>(resolve=>Alert.alert('Herkese açık paylaşım','Bu içerik özel sohbet değildir. Keşfet’te diğer Naber kullanıcıları görebilir.',[{text:'Vazgeç',style:'cancel',onPress:()=>resolve(false)},{text:'Yayınla',onPress:()=>resolve(true)}],{cancelable:true,onDismiss:()=>resolve(false)}));
   if(!confirmed||!alive.current)return;
   const uri=kind==='image'?await ImageCompressor.compress(asset.uri,{compressionMethod:'auto',maxWidth:2560,maxHeight:2560,quality:0.85}):await VideoCompressor.compress(asset.uri,{compressionMethod:'auto',preserveMetadata:false});
   const info=await FileSystem.getInfoAsync(uri),size=info.exists?info.size:0,max=kind==='image'?25:100;
   if(!size||size>max*1024*1024)throw Error('Dosya '+max+' MB sınırını aşıyor.');
   if(!alive.current)return;
   const initialized=await api('/api/media/init',{purpose:'discover',fileName:(asset.fileName||'naber').replace(/\.[^.]+$/,'')+(kind==='image'?'.jpg':'.mp4'),mimeType:kind==='image'?'image/jpeg':'video/mp4',mediaType:kind,sizeBytes:size},'POST',sessionToken);
   mediaId=initialized.id;
   const expected='/media/'+mediaId+'/content';
   if(initialized.uploadPath!==expected)throw Error('Geçersiz yükleme adresi.');
   const upload=await FileSystem.uploadAsync(apiBase+'/api'+expected,uri,{httpMethod:'PUT',uploadType:FileSystem.FileSystemUploadType.BINARY_CONTENT,headers:{Authorization:'Bearer '+sessionToken,'Content-Type':'application/octet-stream'}});
   if(upload.status<200||upload.status>=300)throw Error('Dosya yüklenemedi ('+upload.status+').');
   if(!alive.current)return;
   await api('/api/media/'+mediaId+'/complete',{},'POST',sessionToken);
   publishRequested=true;
   await api('/api/discover/posts',{caption:caption.trim(),mediaId,mediaType:kind},'POST',sessionToken);
   if(alive.current){setCaption('');setQuery('');setProfile('');void refresh();Alert.alert('Naber','Paylaşım Keşfet’te yayınlandı.');}
  }catch(e:any){if(alive.current)Alert.alert('Paylaşım yapılamadı',e.message);}
  finally{if(mediaId&&!publishRequested)await api('/api/media/'+mediaId,undefined,'DELETE',sessionToken).catch(()=>{});posting.current=false;if(alive.current)setBusy(false);}
 };
 if(selected){
  const media=discoverSource(selected,apiBase,sessionToken);
  return <ScrollView style={styles.screen} keyboardShouldPersistTaps="handled" contentContainerStyle={{paddingBottom:16}}>
   <Pressable onPress={()=>{Keyboard.dismiss();setSelected(null)}}><Text style={styles.link}>‹ Keşfet</Text></Pressable>
   <Pressable accessibilityRole="button" onPress={()=>{setProfile(selected.author);setQuery('');setSelected(null);setPosts([]);}}><Text style={styles.author}>@{selected.author} ›</Text></Pressable>
   {selected.mediaType==='video'?<PostVideo key={selected.id} source={media}/>:<Image source={media} style={styles.detailMedia} resizeMode="contain"/>}
   {selected.caption?<Text style={styles.caption}>{selected.caption}</Text>:null}
   <View style={styles.actions}>
    <Pressable disabled={busy} onPress={()=>void act('like')}><Text style={styles.link}>{selected.liked?'♥':'♡'} {selected.likeCount} Beğen</Text></Pressable>
    <Pressable disabled={busy} onPress={()=>void act('boost')}><Text style={styles.link}>{selected.boosted?'◉':'◎'} {selected.boostCount} Hityap</Text></Pressable>
    <Pressable onPress={()=>void Share.share({message:'Naber Keşfet: @'+selected.author+' '+apiBase+'/?discover='+encodeURIComponent(selected.id)})}><Text style={styles.link}>Gönder</Text></Pressable>
   </View>
   <Text style={styles.author}>Yorumlar · {selected.commentCount}</Text>
   {(selected.comments||[]).map(c=><Text key={c.id} style={styles.caption}>@{c.author}: {c.body}</Text>)}
   <View style={styles.actions}><TextInput maxLength={1000} placeholder="Yorum yaz" value={comment} onChangeText={setComment} style={[styles.input,{flex:1}]}/><Pressable disabled={busy} onPress={()=>void addComment()}><Text style={styles.link}>Gönder</Text></Pressable></View>
  </ScrollView>;
 }
 const visible=posts.filter(p=>!query.trim()||[p.author,p.caption].some(v=>String(v||'').toLocaleLowerCase('tr').includes(query.trim().replace(/^@/,'').toLocaleLowerCase('tr'))));
 return <View style={styles.screen}>
  {profile?<View style={styles.actions}><Pressable onPress={()=>{setProfile('');setPosts([])}}><Text style={styles.link}>‹ Keşfet</Text></Pressable><Text style={styles.author}>@{profile}</Text>{profile!==username?<Pressable onPress={()=>void onChat(profile)}><Text style={styles.link}>Mesaj yaz</Text></Pressable>:null}</View>:null}
  <TextInput accessibilityLabel="Keşfet arama" placeholder="Ara: kişi, fotoğraf, video" value={query} onChangeText={setQuery} style={styles.input}/>
  {!profile?<><View style={styles.actions}><TextInput placeholder="Paylaşım açıklaması" value={caption} onChangeText={setCaption} maxLength={2000} style={[styles.input,{flex:1}]}/></View><View style={styles.actions}><Pressable disabled={busy} style={styles.button} onPress={()=>void publish('image')}><Text style={styles.buttonText}>＋ Fotoğraf paylaş</Text></Pressable><Pressable disabled={busy} style={styles.button} onPress={()=>void publish('video')}><Text style={styles.buttonText}>＋ Video paylaş</Text></Pressable></View></>:null}
  {error?<Pressable onPress={()=>void refresh()}><Text style={styles.caption}>{error} · Yeniden dene</Text></Pressable>:null}
  <FlatList key={profile||'discover'} data={visible} numColumns={3} keyExtractor={p=>p.id} renderItem={({item})=><Tile post={item} base={apiBase} token={sessionToken} onPress={()=>open(item)}/>} refreshing={loading} onRefresh={()=>void refresh()} onEndReachedThreshold={0.3} onEndReached={()=>{if(!loading&&more&&posts.length)void refresh(true)}} ListEmptyComponent={<Text style={styles.caption}>{loading?'Yükleniyor…':'Paylaşım bulunamadı.'}</Text>} keyboardShouldPersistTaps="handled"/>
 </View>;
}
const styles=StyleSheet.create({
 screen:{flex:1,minHeight:0},tile:{width:'33.3333%',aspectRatio:0.85,padding:1,position:'relative'},tileImage:{height:'100%',width:'100%',backgroundColor:'#eaf0f4'},
 placeholder:{flex:1,backgroundColor:'#263746',alignItems:'center',justifyContent:'center'},play:{fontSize:25,color:'#fff'},videoTag:{position:'absolute',top:5,right:5,color:'#fff',backgroundColor:'#0008',padding:3,borderRadius:3},
 input:{borderWidth:1,borderColor:'#d7e0e5',borderRadius:12,minHeight:44,paddingHorizontal:12,marginVertical:5,color:'#263746'},detailMedia:{width:'100%',height:300,backgroundColor:'#101820',borderRadius:8},
 actions:{flexDirection:'row',alignItems:'center',gap:10,flexWrap:'wrap',marginVertical:8},link:{fontWeight:'700',color:'#31566a',paddingVertical:8},author:{fontWeight:'800',fontSize:18,color:'#263746',marginVertical:10},caption:{fontSize:15,color:'#263746',paddingVertical:5},
 button:{backgroundColor:'#38576a',borderRadius:10,padding:11,flex:1},buttonText:{color:'#fff',fontWeight:'700',textAlign:'center'}
});
