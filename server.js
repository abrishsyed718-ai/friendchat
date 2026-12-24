const express=require('express'),http=require('http'),{Server}=require('socket.io'),bcrypt=require('bcryptjs'),crypto=require('crypto'),fs=require('fs');
const DIR=process.pkg?require('path').dirname(process.execPath):__dirname;
try{fs.readFileSync(DIR+'/config.txt','utf8').split(/\r?\n/).forEach(l=>{const m=/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/.exec(l);if(m&&m[2]&&!(m[1] in process.env))process.env[m[1]]=m[2]})}catch(e){}
const app=express(),srv=http.createServer(app),io=new Server(srv,{maxHttpBufferSize:16e6});
app.use(express.static(__dirname+'/public'));
const rid=()=>crypto.randomBytes(4).toString('hex');

// ---- GIPHY GIFs (key stays on the server) ----

// ---- GIPHY GIFs (key stays on the server) ----
app.get('/api/gifs',async(req,res)=>{
  const k=process.env.GIPHY_KEY;
  if(!k)return res.json({error:'nokey'});
  try{
    const q=String(req.query.q||'').trim();
    const endpoint=q?'search':'trending';
    const u=`https://api.giphy.com/v1/gifs/${endpoint}?api_key=${encodeURIComponent(k)}&${q?'q='+encodeURIComponent(q)+'&':''}limit=24&rating=g`;
    const r=await fetch(u);
    if(!r.ok)return res.json({error:'giphy'});
    const data=await r.json();
    res.json({
      results:(data.data||[]).map(g=>({
        p:g.images.fixed_width_small.url,
        u:g.images.fixed_width.url
      }))
    });
  }catch(e){
    console.error('GIPHY error:',e);
    res.json({error:'failed'});
  }
});


// ---- Profile pictures / banners: bytes live outside the main data (media table or media/ folder) ----
let pool;const MD=DIR+'/media',mcache=new Map();
const putMedia=async(id,buf)=>{if(pool)await pool.query('insert into media(id,data) values($1,$2)',[id,buf]);else{fs.mkdirSync(MD,{recursive:true});fs.writeFileSync(MD+'/'+id,buf)}};
const getMedia=async id=>{if(mcache.has(id))return mcache.get(id);let b;
  if(pool){const r=await pool.query('select data from media where id=$1',[id]);b=r.rows[0]&&r.rows[0].data}
  else if(fs.existsSync(MD+'/'+id))b=fs.readFileSync(MD+'/'+id);
  if(b){mcache.set(id,b);if(mcache.size>20)mcache.delete(mcache.keys().next().value)}return b};
const delMedia=async id=>{mcache.delete(id);try{if(pool)await pool.query('delete from media where id=$1',[id]);else fs.unlinkSync(MD+'/'+id)}catch(e){}};
app.get('/img/:k/:w',async(req,res)=>{
  const u=db.users[req.params.k],im=u&&u[req.params.w=='b'?'banner':'avatar'];
  if(!im)return res.sendStatus(404);
  if(im.url)return res.redirect(im.url);
  res.set({'Content-Type':im.type,'Cache-Control':'no-cache',ETag:'"'+im.m+'"'});
  if(req.fresh)return res.sendStatus(304);
  try{const buf=await getMedia(im.m);if(!buf)return res.sendStatus(404);res.send(buf)}catch(e){res.sendStatus(500)}
});

// ---- Storage: one JSON document (Postgres if DATABASE_URL, else data.json) ----

let db={users:{},servers:{},msgs:{},files:{}},saveFn=async()=>{};
// ---- Chat attachment downloads ----
app.get('/attachment/:id',async(req,res)=>{
  try{
    const f=db.files[req.params.id];
    if(!f)return res.sendStatus(404);

    const buf=await getMedia(f.m);
    if(!buf)return res.sendStatus(404);

    const safe=f.name.replace(/["\\\r\n]/g,'_');
    const inline=/^(image\/(png|jpeg|gif|webp)|video\/(mp4|webm|quicktime))$/.test(f.type);

    res.set({
      'Content-Type':f.type,
      'Content-Length':buf.length,
      'Content-Disposition':(inline?'inline':'attachment')+'; filename="'+safe+'"',
      'X-Content-Type-Options':'nosniff',
      'Cache-Control':'private, max-age=3600'
    });

    res.send(buf);
  }catch(e){
    console.error('Attachment error:',e);
    res.sendStatus(500);
  }
});
async function load(){
  if(process.env.DB_HOST){
    pool=new (require('pg').Pool)({
      host:process.env.DB_HOST,
      port:Number(process.env.DB_PORT||5432),
      database:process.env.DB_NAME,
      user:process.env.DB_USER || process.env.PGUSER,
      password:process.env.DB_PASSWORD,
      ssl:{rejectUnauthorized:false}
    });

    await pool.query('create table if not exists kv(k text primary key,v jsonb)');
    await pool.query('create table if not exists media(id text primary key,data bytea)');

    const r=await pool.query("select v from kv where k='db'");
    if(r.rows[0])db=r.rows[0].v;

    saveFn=()=>pool.query(
      "insert into kv values('db',$1) on conflict(k) do update set v=$1",
      [JSON.stringify(db)]
    );
  }else{
    const F=DIR+'/data.json';
    if(fs.existsSync(F))db=JSON.parse(fs.readFileSync(F));
    saveFn=async()=>fs.writeFileSync(F,JSON.stringify(db));
  }

  db.users=db.users||{};
  db.servers=db.servers||{};
  db.msgs=db.msgs||{};
  db.files=db.files||{};
  Object.values(db.users).forEach(u=>{
    u.friends=u.friends||[];
    u.inReq=u.inReq||[];
    u.outReq=u.outReq||[];
  });
}

let tm;const save=()=>{clearTimeout(tm);tm=setTimeout(()=>saveFn().catch(console.error),800)};

// ---- helpers ----
const on=new Map(),calls={};
const isOn=l=>(on.get(l)||0)>0;
const pu=n=>({name:db.users[n].name,key:n,on:isOn(n),a:!!db.users[n].avatar,b:!!db.users[n].banner});
const dmRoom=(a,b)=>'d:'+[a,b].sort().join('|');
function users(room){const p=String(room).split(':');
  if(p[0]=='c'){const s=db.servers[p[1]];return s&&s.channels.some(c=>c.id==p[2])?s.members:null}
  if(p[0]=='d'){const[a,b]=(p[1]||'').split('|');return db.users[a]&&db.users[b]&&db.users[a].friends.includes(b)?[a,b]:null}
  return null}
const aud=(room,l)=>{const u=users(room);return u&&u.includes(l)?u:null};
const callNames=room=>[...(calls[room]||[])].map(id=>io.sockets.sockets.get(id)).filter(Boolean).map(x=>db.users[x.u].name);
function snap(l){const u=db.users[l],voice={};
  Object.keys(calls).forEach(r=>{if(calls[r].size&&aud(r,l))voice[r]=callNames(r)});
  return{me:u.name,key:l,voice,a:!!u.avatar,b:!!u.banner,friends:u.friends.map(pu),inReq:u.inReq.map(pu),outReq:u.outReq.map(pu),
    servers:Object.values(db.servers).filter(s=>s.members.includes(l)).map(s=>({id:s.id,name:s.name,owner:s.owner,invite:s.invite,mods:s.mods||[],channels:s.channels,members:s.members.map(pu)}))}}
const push=l=>{if(db.users[l])io.to('u:'+l).emit('state',snap(l))};
function related(l){const u=db.users[l],set=new Set([l,...u.friends,...u.inReq,...u.outReq]);
  Object.values(db.servers).forEach(s=>s.members.includes(l)&&s.members.forEach(m=>set.add(m)));return set}
const pushRel=l=>related(l).forEach(push);
function unlink(a,b){[[a,b],[b,a]].forEach(([x,y])=>{const U=db.users[x];['friends','inReq','outReq'].forEach(k=>U[k]=U[k].filter(i=>i!=y))})}
function befriend(a,b){unlink(a,b);db.users[a].friends.push(b);db.users[b].friends.push(a)}

const can=(sv,l)=>!!sv&&(sv.owner==l||(sv.mods||[]).includes(l));
io.on('connection',s=>{
  const enter=l=>{s.u=l;s.join('u:'+l);on.set(l,(on.get(l)||0)+1);pushRel(l)};
  const newUser=(u,p)=>({name:u,hash:bcrypt.hashSync(p,10),token:crypto.randomBytes(24).toString('hex'),friends:[],inReq:[],outReq:[]});
  s.on('register',({u,p}={},cb)=>{
    u=String(u||'').trim();p=String(p||'');
    if(!/^\w{3,20}$/.test(u)||p.length<6)return cb({err:'Username: 3-20 letters/numbers. Password: 6+ characters.'});
    if(db.users[u.toLowerCase()])return cb({err:'Username already taken.'});
    const r=db.users[u.toLowerCase()]=newUser(u,p);save();cb({token:r.token});enter(u.toLowerCase());
  });
  s.on('login',({u,p}={},cb)=>{
    const k=String(u||'').trim().toLowerCase(),r=db.users[k];
    if(!r||!bcrypt.compareSync(String(p||''),r.hash))return cb({err:'Wrong username or password.'});
    cb({token:r.token});enter(k);
  });
  s.on('resume',(t,cb)=>{
    const k=Object.keys(db.users).find(x=>db.users[x].token===String(t||''));
    if(!k)return cb({err:'expired'});cb({});enter(k);
  });
  // friends
  s.on('fadd',(n,cb)=>{
    if(!s.u)return;const k=String(n||'').trim().toLowerCase(),me=db.users[s.u],o=db.users[k];
    if(!o||k==s.u)return cb({err:'User not found.'});
    if(me.friends.includes(k))return cb({err:'You are already friends.'});
    if(me.outReq.includes(k))return cb({err:'Request already sent.'});
    if(me.inReq.includes(k)){befriend(s.u,k);save();push(s.u);push(k);return cb({ok:'You are now friends with '+o.name+'!'})}
    me.outReq.push(k);o.inReq.push(s.u);save();push(s.u);push(k);cb({ok:'Friend request sent to '+o.name+'.'});
  });
  s.on('facc',k=>{if(s.u&&db.users[s.u].inReq.includes(k)){befriend(s.u,k);save();push(s.u);push(k)}});
  s.on('frm',k=>{if(s.u&&db.users[k]){unlink(s.u,k);save();push(s.u);push(k)}});
  // servers & channels
  s.on('screate',(name,cb)=>{
    if(!s.u)return;name=String(name||'').trim().slice(0,30);if(!name)return cb({err:'Enter a name.'});
    const id=rid();db.servers[id]={id,name,owner:s.u,mods:[],invite:rid().toUpperCase(),members:[s.u],channels:[{id:'gen',name:'general',type:'text'},{id:'vc',name:'General',type:'voice'}]};
    save();push(s.u);cb({id});
  });
  s.on('sjoin',(code,cb)=>{
    if(!s.u)return;const sv=Object.values(db.servers).find(x=>x.invite==String(code||'').trim().toUpperCase());
    if(!sv)return cb({err:'Invalid invite code.'});
    if(!sv.members.includes(s.u)){sv.members.push(s.u);save();sv.members.forEach(push)}cb({id:sv.id});
  });
  s.on('chcreate',({sid,name,type}={})=>{
    const sv=db.servers[sid];if(!s.u||!sv||!can(sv,s.u))return;
    name=String(name||'').trim().toLowerCase().replace(/[^\w-]+/g,'-').slice(0,24);if(!name)return;
    sv.channels.push({id:rid(),name,type:type=='voice'?'voice':'text'});save();sv.members.forEach(push);
  });
// ---- Chat file uploads ----
s.on('upload-file',async({name,type,data}={},cb)=>{
  try{
    if(!s.u)return cb({err:'Please log in again.'});

    name=String(name||'file').replace(/[\/\\\r\n"]/g,'_').slice(0,120);
    type=String(type||'application/octet-stream').toLowerCase();

    if(!/^data:[^;,]+;base64,/.test(String(data||'')))
      return cb({err:'Invalid file.'});

    if(/^(text\/html|image\/svg\+xml|application\/javascript)/.test(type))
      return cb({err:'This file type is not allowed.'});

    const match=/^data:[^;,]+;base64,([A-Za-z0-9+/=]*)$/.exec(data);
    if(!match)return cb({err:'Invalid upload data.'});

    const buf=Buffer.from(match[1],'base64');

    if(!buf.length||buf.length>8*1024*1024)
      return cb({err:'Maximum file size is 8 MB.'});

    const id=rid()+rid()+rid();
    await putMedia(id,buf);

    db.files[id]={
      m:id,
      owner:s.u,
      name,
      type,
      size:buf.length
    };

    save();

    cb({
      id,
      name,
      type,
      size:buf.length,
      url:'/attachment/'+id
    });
  }catch(e){
    console.error('File upload error:',e);
    cb({err:'Upload failed. Please try again.'});
  }
});
  // messages
  s.on('hist',(room,cb)=>cb(s.u&&aud(room,s.u)?(db.msgs[room]||[]):[]));
  s.on('msg',({room,text,gif,attachments}={})=>{
  if(!s.u)return;
  const a=aud(room,s.u);
  if(!a)return;

  text=String(text||'').slice(0,2000);
  gif=/^https:\/\//.test(gif||'')?String(gif).slice(0,500):null;

  attachments=Array.isArray(attachments)
    ?attachments.slice(0,10).filter(x=>{
      const f=x&&db.files[String(x.id)];
      return f&&f.owner==s.u;
    }).map(x=>{
      const f=db.files[x.id];
      return {
        id:x.id,
        name:f.name,
        type:f.type,
        size:f.size,
        url:'/attachment/'+x.id
      };
    })
    :[];

  if(!text.trim()&&!gif&&!attachments.length)return;

  const m={
    id:rid(),
    k:s.u,
    user:db.users[s.u].name,
    text,
    gif,
    attachments,
    t:Date.now()
  };

  const L=db.msgs[room]=db.msgs[room]||[];
  L.push(m);
  if(L.length>300)L.shift();

  save();

  a.forEach(l=>io.to('u:'+l).emit('msg',{room,m}));
});
   
  // profile pictures and banners (GIFs allowed): https link or small upload
  s.on('setimg',async({kind,url,data}={},cb)=>{
    try{
      if(!s.u)return;const k=kind=='b'?'banner':'avatar',U=db.users[s.u],old=U[k];
      if(!url&&!data){delete U[k]}
      else if(url){if(!/^https:\/\/\S{3,500}$/.test(String(url)))return cb({err:'Link must start with https://'});U[k]={url:String(url)}}
      else{data=String(data);const mm=/^data:image\/(png|jpeg|gif|webp);base64,/.exec(data.slice(0,40));
        if(!mm)return cb({err:'Only PNG, JPG, GIF or WebP images.'});
        const buf=Buffer.from(data.slice(mm[0].length),'base64');
        if(!buf.length||buf.length>10e6)return cb({err:'Image too big (max 10 MB).'});
        const id=rid()+rid();await putMedia(id,buf);U[k]={m:id,type:'image/'+mm[1]}}
      if(old&&old.m&&(!U[k]||U[k].m!=old.m))delMedia(old.m);
      save();pushRel(s.u);cb({});
    }catch(e){console.error(e);cb({err:'Upload failed, try again.'})}
  });
  // edit / delete messages
  s.on('medit',({room,id,text}={})=>{
    const L=db.msgs[room],a=s.u&&L&&aud(room,s.u);if(!a)return;
    const m=L.find(x=>x.id==id);text=String(text||'').slice(0,2000);
    if(!m||m.k!=s.u||!text.trim())return;m.text=text;m.edited=1;save();
    a.forEach(l=>io.to('u:'+l).emit('mupd',{room,id,text}));
  });
  s.on('mdel',({room,id}={})=>{
    const L=db.msgs[room],a=s.u&&L&&aud(room,s.u);if(!a)return;
    const i=L.findIndex(x=>x.id==id);if(i<0)return;
    const sv=room[0]=='c'?db.servers[room.split(':')[1]]:null;
    if(L[i].k!=s.u&&!can(sv,s.u))return;
    L.splice(i,1);save();a.forEach(l=>io.to('u:'+l).emit('mdel',{room,id}));
  });
  s.on('typing',room=>{const a=s.u&&aud(room,s.u);if(a)a.forEach(l=>l!=s.u&&io.to('u:'+l).emit('typing',{room,name:db.users[s.u].name}))});
  // leave / delete server, roles, kick, delete channel
  s.on('sleave',sid=>{const sv=db.servers[sid];if(!s.u||!sv||sv.owner==s.u||!sv.members.includes(s.u))return;
    sv.members=sv.members.filter(x=>x!=s.u);sv.mods=(sv.mods||[]).filter(x=>x!=s.u);save();push(s.u);sv.members.forEach(push)});
  s.on('sdel',sid=>{const sv=db.servers[sid];if(!s.u||!sv||sv.owner!=s.u)return;
    delete db.servers[sid];Object.keys(db.msgs).forEach(r=>r.startsWith('c:'+sid+':')&&delete db.msgs[r]);save();sv.members.forEach(push)});
  s.on('kick',({sid,k}={})=>{const sv=db.servers[sid];
    if(!s.u||!sv||!can(sv,s.u)||k==sv.owner||k==s.u||!sv.members.includes(k))return;
    if((sv.mods||[]).includes(k)&&sv.owner!=s.u)return;
    sv.members=sv.members.filter(x=>x!=k);sv.mods=(sv.mods||[]).filter(x=>x!=k);save();push(k);sv.members.forEach(push)});
  s.on('mod',({sid,k,on:v}={})=>{const sv=db.servers[sid];
    if(!s.u||!sv||sv.owner!=s.u||k==s.u||!sv.members.includes(k))return;
    sv.mods=(sv.mods||[]).filter(x=>x!=k);if(v)sv.mods.push(k);save();sv.members.forEach(push)});
  s.on('chdel',({sid,ch}={})=>{const sv=db.servers[sid];if(!s.u||!sv||!can(sv,s.u))return;
    const c=sv.channels.find(x=>x.id==ch);if(!c||(c.type=='text'&&sv.channels.filter(x=>x.type=='text').length<2))return;
    sv.channels=sv.channels.filter(x=>x.id!=ch);delete db.msgs['c:'+sid+':'+ch];save();sv.members.forEach(push)});
  // calls (voice channels and DM calls)
  const cmem=room=>(users(room)||[]).forEach(l=>io.to('u:'+l).emit('state',snap(l)));
  const leave=()=>{const r=s.call;if(!r)return;s.call=null;const set=calls[r];if(set){set.delete(s.id);set.forEach(id=>io.to(id).emit('call-left',s.id))}cmem(r)};
  s.on('call-join',room=>{
    if(!s.u||!aud(room,s.u))return;
    leave();

    const set=calls[room]=calls[room]||new Set();

    s.emit('call-peers',[...set]
      .map(id=>io.sockets.sockets.get(id))
      .filter(Boolean)
      .map(x=>({id:x.id,user:db.users[x.u].name})));

    set.add(s.id);
    s.call=room;

    const activeUsers=new Set(
      [...set].map(id=>io.sockets.sockets.get(id)?.u).filter(Boolean)
    );

    (aud(room,s.u)||[]).forEach(l=>{
      if(!activeUsers.has(l)){
        io.to('u:'+l).emit('call-incoming',{
          room,
          user:db.users[s.u].name
        });
      }
    });

    cmem(room);
  });
  s.on('call-leave',leave);
  s.on('signal',({to,data}={})=>{if(s.call&&calls[s.call]&&calls[s.call].has(to))io.to(to).emit('signal',{from:s.id,user:db.users[s.u].name,data})});
  s.on('disconnect',()=>{leave();if(s.u){on.set(s.u,on.get(s.u)-1);pushRel(s.u)}});
});
const PORT=process.env.PORT||3000;
load().then(()=>srv.listen(PORT,()=>{console.log('FriendChat is running. Keep this window open. Open http://localhost:'+PORT);if(process.pkg&&process.platform=='win32')require('child_process').exec('start http://localhost:'+PORT)})).catch(e=>{console.error('Startup failed:',e.message);process.exit(1)});
