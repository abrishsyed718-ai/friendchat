const express=require('express');
const http=require('http');
const {Server}=require('socket.io');
const bcrypt=require('bcryptjs');
const crypto=require('crypto');
const fs=require('fs');
const path=require('path');

const DIR=process.pkg?path.dirname(process.execPath):__dirname;

try{
  fs.readFileSync(DIR+'/config.txt','utf8').split(/\r?\n/).forEach(l=>{
    const m=/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/.exec(l);
    if(m&&m[2]&&!(m[1] in process.env))process.env[m[1]]=m[2];
  });
}catch(e){}

process.env.YT_KEY='AIzaSyCOSA7fSwomGuODtxd-LRXGOr1mNnZ97-4';
const app=express();
const srv=http.createServer(app);
const io=new Server(srv,{perMessageDeflate:{threshold:2048},maxHttpBufferSize:16e6});

// Send the page compressed so it loads much faster
let page;
app.get(['/','/index.html'],(req,res,next)=>{
  try{
    if(!page){
      const raw=fs.readFileSync(path.join(__dirname,'public','index.html'));
      page={raw,gz:require('zlib').gzipSync(raw,{level:9})};
    }
  }catch(e){return next()}
  res.set({'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-cache','Vary':'Accept-Encoding'});
  if(req.acceptsEncodings('gzip')){res.set('Content-Encoding','gzip');return res.send(page.gz)}
  res.send(page.raw);
});
app.use(express.static(path.join(__dirname,'public'),{maxAge:'1h'}));

const rid=()=>crypto.randomBytes(8).toString('hex');

let pool;
const MD=DIR+'/media';
const mcache=new Map();

const putMedia=async(id,buf)=>{
  if(pool)await pool.query(
    'insert into media(id,data) values($1,$2)',[id,buf]
  );
  else{
    fs.mkdirSync(MD,{recursive:true});
    fs.writeFileSync(MD+'/'+id,buf);
  }
};

const getMedia=async id=>{
  if(mcache.has(id))return mcache.get(id);
  let b;
  if(pool){
    const r=await pool.query('select data from media where id=$1',[id]);
    b=r.rows[0]&&r.rows[0].data;
  }else if(fs.existsSync(MD+'/'+id)){
    b=fs.readFileSync(MD+'/'+id);
  }
  if(b){
    mcache.set(id,b);
    if(mcache.size>20)mcache.delete(mcache.keys().next().value);
  }
  return b;
};

const delMedia=async id=>{
  mcache.delete(id);
  try{
    if(pool)await pool.query('delete from media where id=$1',[id]);
    else fs.unlinkSync(MD+'/'+id);
  }catch(e){}
};

// GIPHY proxy
app.get('/api/gifs',async(req,res)=>{
  const k=process.env.GIPHY_KEY;
  if(!k)return res.json({error:'nokey'});
  try{
    const q=String(req.query.q||'').trim();
    const endpoint=q?'search':'trending';
    const url=`https://api.giphy.com/v1/gifs/${endpoint}?api_key=${encodeURIComponent(k)}&${q?'q='+encodeURIComponent(q)+'&':''}limit=24&rating=g`;
    const r=await fetch(url);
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

// Database
let db={users:{},servers:{},msgs:{},files:{}};
let saveFn=async()=>{};

async function load(){
  if(process.env.DB_HOST){
    pool=new (require('pg').Pool)({
      host:process.env.DB_HOST,
      port:Number(process.env.DB_PORT||5432),
      database:process.env.DB_NAME,
      user:process.env.DB_USER||process.env.PGUSER,
      password:process.env.DB_PASSWORD,
      ssl:{rejectUnauthorized:false}
    });

    await pool.query('create table if not exists kv(k text primary key,v jsonb)');
    await pool.query('create table if not exists media(id text primary key,data bytea)');

    // API keys can also live in the database: table kv, row 'keys'
    const keys=await pool.query("select v from kv where k='keys'");
    for(const n of ['YT_KEY','GIPHY_KEY']){
      const v=keys.rows[0]?.v?.[n];
      if(v&&!process.env[n])process.env[n]=String(v).trim();
    }

    const r=await pool.query("select v from kv where k='db'");
    if(r.rows[0])db=r.rows[0].v;

    saveFn=()=>pool.query(
      "insert into kv values('db',$1) on conflict(k) do update set v=$1",
      [JSON.stringify(db)]
    );
  }else{
    const F=DIR+'/data.json';
    if(fs.existsSync(F))db=JSON.parse(fs.readFileSync(F,'utf8'));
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
    u.bio=u.bio||'';
  });

  Object.values(db.servers).forEach(s=>{
    s.members=s.members||[];
    s.channels=s.channels||[];
    s.mods=s.mods||[];
  });
}

let tm;
const save=()=>{
  clearTimeout(tm);
  tm=setTimeout(()=>saveFn().catch(console.error),800);
};

// Images
app.get('/img/:k/:w',async(req,res)=>{
  const u=db.users[req.params.k];
  const im=u&&u[req.params.w=='b'?'banner':'avatar'];
  if(!im)return res.sendStatus(404);

  if(im.url)return res.redirect(im.url);

  res.set({
    'Content-Type':im.type,
    'Cache-Control':'no-cache',
    ETag:'"'+im.m+'"'
  });

  if(req.fresh)return res.sendStatus(304);

  try{
    const buf=await getMedia(im.m);
    if(!buf)return res.sendStatus(404);
    res.send(buf);
  }catch(e){
    res.sendStatus(500);
  }
});

// Attachment downloads
app.get('/attachment/:id',async(req,res)=>{
  try{
    const f=db.files[req.params.id];
    if(!f)return res.sendStatus(404);

    const buf=await getMedia(f.m);
    if(!buf)return res.sendStatus(404);

    const safe=String(f.name||'download').replace(/["\\\r\n]/g,'_');
    const inline=/^(image\/(png|jpeg|gif|webp)|video\/(mp4|webm|quicktime)|audio\/[\w.+-]+)$/.test(f.type);

    res.set({
      'Content-Type':f.type||'application/octet-stream',
      'Content-Length':buf.length,
      'Content-Disposition':(inline?'inline':'attachment')+'; filename="'+safe+'"',
      'X-Content-Type-Options':'nosniff',
      'Cache-Control':'private, max-age=31536000, immutable'
    });

    res.send(buf);
  }catch(e){
    console.error('Attachment error:',e);
    res.sendStatus(500);
  }
});

// Online users and calls
const on=new Map();
const calls={};

const isOn=k=>(on.get(k)||0)>0;

const pu=k=>{
  const u=db.users[k];
  if(!u)return null;
  return {
    name:u.name,
    key:k,
    on:isOn(k),
    a:!!u.avatar,
    b:!!u.banner,
    bio:u.bio||''
  };
};

// Find accounts by their CURRENT username only
const findByName=name=>{
  const n=String(name||'').trim().toLowerCase();
  return Object.keys(db.users).filter(k=>
    String(db.users[k].name||'').toLowerCase()===n
  );
};

const dmRoom=(a,b)=>'d:'+[a,b].sort().join('|');

function users(room){
  const p=String(room).split(':');

  if(p[0]=='c'){
    const sv=db.servers[p[1]];
    return sv&&sv.channels.some(c=>c.id==p[2])?sv.members:null;
  }

  if(p[0]=='d'){
    const [a,b]=(p[1]||'').split('|');
    return db.users[a]&&db.users[b]&&db.users[a].friends.includes(b)?[a,b]:null;
  }

  return null;
}

const aud=(room,k)=>{
  const u=users(room);
  return u&&u.includes(k)?u:null;
};

const callNames=room=>[...(calls[room]||[])]
  .map(id=>io.sockets.sockets.get(id))
  .filter(x=>x&&db.users[x.u])
  .map(x=>db.users[x.u].name);

function snap(k){
  const u=db.users[k];
  if(!u)return null;

  const voice={};

  Object.keys(calls).forEach(r=>{
    if(calls[r].size&&aud(r,k))voice[r]=callNames(r);
  });

  return {
    me:u.name,
    key:k,
    bio:u.bio||'',
    voice,
    a:!!u.avatar,
    b:!!u.banner,
    friends:u.friends.map(pu).filter(Boolean),
    inReq:u.inReq.map(pu).filter(Boolean),
    outReq:u.outReq.map(pu).filter(Boolean),
    servers:Object.values(db.servers)
      .filter(s=>s.members.includes(k))
      .map(s=>({
        id:s.id,
        name:s.name,
        owner:s.owner,
        invite:s.invite,
        mods:s.mods||[],
        channels:s.channels,
        members:s.members.map(pu).filter(Boolean)
      }))
  };
}

const push=k=>{
  if(db.users[k])io.to('u:'+k).emit('state',snap(k));
};

function related(k){
  const u=db.users[k];
  if(!u)return new Set();

  const set=new Set([k,...u.friends,...u.inReq,...u.outReq]);

  Object.values(db.servers).forEach(s=>{
    if(s.members.includes(k))s.members.forEach(m=>set.add(m));
  });

  return set;
}

const pushRel=k=>related(k).forEach(push);

function unlink(a,b){
  [[a,b],[b,a]].forEach(([x,y])=>{
    const U=db.users[x];
    if(!U)return;
    ['friends','inReq','outReq'].forEach(k=>{
      U[k]=(U[k]||[]).filter(i=>i!=y);
    });
  });
}

function befriend(a,b){
  unlink(a,b);
  db.users[a].friends.push(b);
  db.users[b].friends.push(a);
}

const can=(sv,k)=>!!sv&&(sv.owner==k||(sv.mods||[]).includes(k));

// Public profile details, including mutual friends and servers
function profileDetails(me,target){
  const a=db.users[me],b=db.users[target];
  if(!a||!b)return null;

  const mutualFriends=a.friends.filter(k=>
    b.friends.includes(k)&&db.users[k]
  ).map(k=>({
    key:k,
    name:db.users[k].name,
    on:isOn(k),
    a:!!db.users[k].avatar
  }));

  const mutualServers=Object.values(db.servers)
    .filter(s=>s.members.includes(me)&&s.members.includes(target))
    .map(s=>({id:s.id,name:s.name}));

  return {
    key:target,
    name:b.name,
    bio:b.bio||'',
    on:isOn(target),
    a:!!b.avatar,
    b:!!b.banner,
    mutualFriends,
    mutualServers
  };
}

// Persist call messages in DM history
function callMessage(room,text){
  if(!room.startsWith('d:'))return;

  const members=users(room);
  if(!members)return;

  const m={
    id:rid(),
    system:'call',
    user:'FriendChat',
    text,
    t:Date.now()
  };

  const L=db.msgs[room]=db.msgs[room]||[];
  L.push(m);
  if(L.length>300)L.shift();

  save();
  members.forEach(k=>io.to('u:'+k).emit('msg',{room,m}));
}

// ---- Push notifications ----
const https=require('https');
const pushText=new Map();
const ytCache=new Map();
const pushHost=e=>{
  try{
    const u=new URL(e);
    return u.protocol==='https:'&&/(^|\.)(fcm\.googleapis\.com|push\.apple\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/.test(u.hostname);
  }catch{return false}
};
const vapid=()=>{
  if(!db.vapid){
    db.vapid=crypto.generateKeyPairSync('ec',{namedCurve:'P-256'}).privateKey.export({format:'jwk'});
    save();
  }
  const j=db.vapid;
  const pub=Buffer.concat([Buffer.from([4]),Buffer.from(j.x,'base64url'),Buffer.from(j.y,'base64url')]).toString('base64url');
  return {jwk:j,pub};
};
function notify(k,text){
  const U=db.users[k];
  (U?.push||[]).forEach(endpoint=>{
    const {jwk,pub}=vapid();
    const enc=o=>Buffer.from(JSON.stringify(o)).toString('base64url');
    const data=enc({typ:'JWT',alg:'ES256'})+'.'+enc({aud:new URL(endpoint).origin,exp:Math.floor(Date.now()/1000)+3600,sub:'mailto:admin@example.com'});
    const sig=crypto.sign('sha256',Buffer.from(data),{key:crypto.createPrivateKey({key:jwk,format:'jwk'}),dsaEncoding:'ieee-p1363'}).toString('base64url');
    pushText.set(endpoint,text);
    const req=https.request(endpoint,{method:'POST',headers:{Authorization:'vapid t='+data+'.'+sig+', k='+pub,TTL:'86400',Urgency:'high','Content-Length':0}},res=>{
      res.resume();
      if(res.statusCode===404||res.statusCode===410){U.push=U.push.filter(x=>x!==endpoint);save()}
      else if(res.statusCode>=300)console.log('Push failed:',res.statusCode);
    });
    req.on('error',e=>console.log('Push error:',e.message));
    req.end();
  });
}
app.get('/push-key',(req,res)=>res.send(vapid().pub));
app.get('/push-msg',(req,res)=>res.send(pushText.get(String(req.query.e))||'You have a new message'));
app.get('/icon-192.png',(req,res)=>res.type('png').send(Buffer.from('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','base64')));
app.get('/icon-512.png',(req,res)=>res.type('png').send(Buffer.from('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','base64')));
// App icon: use public/logo.png when it is a square PNG (192px or bigger)
function appIcons(){
  try{
    const b=fs.readFileSync(path.join(__dirname,'public','logo.png'));
    const w=b.readUInt32BE(16),h=b.readUInt32BE(20);
    if(b.toString('ascii',1,4)==='PNG'&&w===h&&w>=192){
      return [{src:'/logo.png?v=4',sizes:w+'x'+h,type:'image/png',purpose:'any'}];
    }
    console.log('App icon: logo must be a square PNG, at least 192x192. Found '+w+'x'+h);
  }catch(e){console.log('App icon: public/logo.png not found')}
  return [192,512].map(n=>({src:'/icon-'+n+'.png',sizes:n+'x'+n,type:'image/png',purpose:'any'}));
}
app.get('/manifest.json',(req,res)=>res.json({name:'FriendChat',short_name:'FriendChat',id:'/',start_url:'/',scope:'/',icons:appIcons(),display:'standalone',background_color:'#313338',theme_color:'#1e1f22'}));
app.get('/sw.js',(req,res)=>res.type('application/javascript').send(`
self.addEventListener('fetch',()=>{});
self.addEventListener('push',e=>e.waitUntil((async()=>{
  const open=await clients.matchAll({type:'window'});
  if(open.some(c=>c.focused))return;
  let text='You have a new message';
  try{
    const sub=await self.registration.pushManager.getSubscription();
    text=await (await fetch('/push-msg?e='+encodeURIComponent(sub.endpoint))).text();
  }catch(x){}
  await self.registration.showNotification('FriendChat',{body:text,tag:'chat',renotify:true});
})()));
self.addEventListener('notificationclick',e=>{
  e.notification.close();
  e.waitUntil(clients.matchAll({type:'window'}).then(l=>l[0]?l[0].focus():clients.openWindow('/')));
});
`));

function newRecovery(U){
  const c=crypto.randomBytes(6).toString('hex').toUpperCase();
  U.rec=bcrypt.hashSync(c,10);
  return c.match(/.{4}/g).join('-');
}

io.on('connection',s=>{
  const enter=k=>{
    s.u=k;
    s.join('u:'+k);
    on.set(k,(on.get(k)||0)+1);
    pushRel(k);
  };

  const newUser=(name,password)=>({
    name,
    hash:bcrypt.hashSync(password,10),
    token:crypto.randomBytes(24).toString('hex'),
    friends:[],
    inReq:[],
    outReq:[],
    bio:''
  });

  // Register
  s.on('register',({u,p,email}={},cb)=>{
    u=String(u||'').trim();
    p=String(p||'');

    if(!/^\w{3,20}$/.test(u)||p.length<6){
      return cb?.({err:'Username: 3-20 letters/numbers. Password: 6+ characters.'});
    }

    email=String(email||'').trim().slice(0,100);
    if(email&&!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)){
      return cb?.({err:'That email does not look right.'});
    }

    if(findByName(u).length){
      return cb?.({err:'Username already taken.'});
    }

    // An old, changed username can be reused, so give it a fresh account ID
    let key=u.toLowerCase();
    while(db.users[key])key=u.toLowerCase()+'-'+crypto.randomBytes(3).toString('hex');

    const r=db.users[key]=newUser(u,p);
    if(email)r.email=email;
    const recovery=newRecovery(r);
    save();
    cb?.({token:r.token,recovery});
    enter(key);
  });

  // Login with the current username only
  s.on('login',({u,p}={},cb)=>{
    const k=findByName(u).find(x=>
      bcrypt.compareSync(String(p||''),db.users[x].hash)
    );

    const r=k&&db.users[k];

    if(!r){
      return cb?.({err:'Wrong username or password.'});
    }

    cb?.({token:r.token});
    enter(k);
  });

  // Resume session
  s.on('resume',(t,cb)=>{
    const k=Object.keys(db.users).find(x=>
      db.users[x].token===String(t||'')
    );

    if(!k)return cb?.({err:'expired'});

    cb?.({});
    enter(k);
  });

  // Change username
  s.on('change-username',(value,cb)=>{
    if(!s.u||!db.users[s.u]){
      return cb?.({err:'Please log in again.'});
    }

    const name=String(value||'').trim();

    if(!/^\w{3,20}$/.test(name)){
      return cb?.({err:'Username must be 3-20 letters or numbers.'});
    }

    const lower=name.toLowerCase();

    const taken=Object.entries(db.users).some(([key,u])=>
      key!==s.u&&String(u.name||'').toLowerCase()===lower
    );

    if(taken)return cb?.({err:'That username is already taken.'});

    db.users[s.u].name=name;
    save();
    pushRel(s.u);
    cb?.({ok:true,name});
  });

  // Update bio
  s.on('set-bio',(value,cb)=>{
    if(!s.u||!db.users[s.u]){
      return cb?.({err:'Please log in again.'});
    }

    const bio=String(value||'').trim().slice(0,190);
    db.users[s.u].bio=bio;

    save();
    pushRel(s.u);
    cb?.({ok:true,bio});
  });

  // Get profile details
  s.on('profile-details',(target,cb)=>{
    if(!s.u||!db.users[s.u]){
      return cb?.({err:'Please log in again.'});
    }

    target=String(target||'');
    const details=profileDetails(s.u,target);

    if(!details)return cb?.({err:'User not found.'});

    cb?.({ok:true,profile:details});
  });

  // Forgot password: recovery code (only its hash is saved)
  s.on('reset',({u,code,p}={},cb)=>{
    p=String(p||'');
    if(p.length<6)return cb?.({err:'Password: 6+ characters.'});
    code=String(code||'').replace(/[^0-9a-f]/gi,'').toUpperCase();
    const k=findByName(u).find(x=>db.users[x].rec&&bcrypt.compareSync(code,db.users[x].rec));
    if(!k)return cb?.({err:'Wrong username or recovery code.'});
    const U=db.users[k];
    U.hash=bcrypt.hashSync(p,10);
    U.token=crypto.randomBytes(24).toString('hex');
    const recovery=newRecovery(U);
    save();
    cb?.({ok:'Password changed.',recovery});
  });
  s.on('new-recovery',(p,cb)=>{
    const U=db.users[s.u];
    if(!U)return cb?.({err:'Please log in again.'});
    if(!bcrypt.compareSync(String(p||''),U.hash))return cb?.({err:'Wrong password.'});
    const recovery=newRecovery(U);
    save();
    cb?.({recovery});
  });

  // Mentions, soundboard and listening together
  s.on('members',(room,cb)=>{
    const a=s.u&&aud(room,s.u);
    cb?.(a?{me:db.users[s.u].name,names:a.map(k=>db.users[k].name)}:null);
  });
  let lastFx=0;
  s.on('fx',({room,type,name,url,tone,time}={})=>{
    const a=s.u&&aud(room,s.u);
    if(!a||Date.now()-lastFx<1000||!['sound','music'].includes(type))return;
    url=String(url||'');
    if(url&&!/^(\/attachment\/[a-f0-9]+$|https:\/\/api\.audius\.co\/)/.test(url))return;
    lastFx=Date.now();
    const x={room,type,url,tone:String(tone||''),time:Number(time)||0,name:String(name||'').slice(0,80),from:db.users[s.u].name};
    a.filter(k=>k!==s.u).forEach(k=>io.to('u:'+k).emit('fx',x));
  });

  // Profile music
  const songList=k=>(db.users[k]?.songs||[]).map(x=>({id:x.id,name:x.name,url:x.id.startsWith('yt:')?x.id:x.id.startsWith('au:')
    ?'https://api.audius.co/v1/tracks/'+encodeURIComponent(x.id.slice(3))+'/stream?app_name=FriendChat'
    :'/attachment/'+x.id}));
  s.on('song-online',({id,name}={},cb)=>{
    const U=db.users[s.u];
    if(!U)return cb?.({err:'Please log in again.'});
    id=String(id||'');
    if(!/^[\w-]{11}$/.test(id))return cb?.({err:'Bad song.'});
    if((U.songs||[]).length>=10)return cb?.({err:'Maximum 10 songs.'});
    U.songs=[...(U.songs||[]).filter(x=>x.id!=='yt:'+id),{id:'yt:'+id,name:String(name||'Song').slice(0,80)}];
    save();
    cb?.({ok:true});
  });

  // YouTube search (needs YT_KEY). Results are cached to save the daily limit
  s.on('ytsearch',(q,cb)=>{
    if(!s.u)return cb?.({err:'Please log in again.'});
    if(!process.env.YT_KEY)return cb?.({err:'YouTube search is not set up. Add YT_KEY on the server.'});
    q=String(q||'').trim().toLowerCase().slice(0,80);
    if(!q)return;
    if(ytCache.has(q))return cb?.({list:ytCache.get(q)});
    const url='https://www.googleapis.com/youtube/v3/search?'+new URLSearchParams({part:'snippet',type:'video',videoEmbeddable:'true',maxResults:'10',q,key:process.env.YT_KEY});
    https.get(url,res=>{
      let body='';
      res.on('data',d=>body+=d);
      res.on('end',()=>{
        try{
          if(res.statusCode!==200){let why='';try{const er=JSON.parse(body).error;why=er.errors?.[0]?.reason||er.message}catch(e){}throw Error(res.statusCode+' '+why)}
          const list=JSON.parse(body).items.map(x=>({id:x.id.videoId,title:x.snippet.title,by:x.snippet.channelTitle}));
          ytCache.set(q,list);
          if(ytCache.size>200)ytCache.delete(ytCache.keys().next().value);
          cb?.({list});
        }catch(e){console.log('YouTube search failed:',e.message);cb?.({err:'Search failed: '+e.message.slice(0,150)+' (server key ends in '+process.env.YT_KEY.slice(-4)+')'})}
      });
    }).on('error',()=>cb?.({err:'Search failed.'}));
  });

  // Custom emojis, shared by everyone on this site
  s.on('emojis',cb=>cb?.(s.u?db.emojis||{}:{}));
  s.on('emoji-add',({name,id}={},cb)=>{
    const f=db.files[String(id)];
    name=String(name||'').toLowerCase();
    if(!s.u||!f||f.owner!==s.u||!/^image\/(png|jpe?g|gif|webp)$/.test(f.type))return cb?.({err:'Choose a PNG, JPG, GIF or WebP image.'});
    if(!/^\w{2,20}$/.test(name))return cb?.({err:'Name: 2-20 letters, numbers or _.'});
    const E=db.emojis=db.emojis||{};
    if(Object.hasOwn(E,name))return cb?.({err:'That name is taken.'});
    if(Object.keys(E).length>=100)return cb?.({err:'Emoji list is full.'});
    E[name]='/attachment/'+id;
    save();
    io.emit('emojis-changed');
    cb?.({ok:true});
  });

  // Screen share pointer
  let lastPoint=0;
  s.on('point',({room,sid,ratio,x,y}={})=>{
    const a=s.u&&aud(room,s.u);
    if(!a||Date.now()-lastPoint<200)return;
    lastPoint=Date.now();
    const d={sid:String(sid||''),ratio:Number(ratio)||0,x:Number(x)||0,y:Number(y)||0,from:db.users[s.u].name};
    a.filter(k=>k!==s.u).forEach(k=>io.to('u:'+k).emit('point',d));
  });

  // Owner tools: announcement and ownership transfer
  s.on('announce',({sid,text}={},cb)=>{
    const sv=db.servers[sid];
    text=String(text||'').trim().slice(0,500);
    if(!sv||sv.owner!==s.u||!text||!sv.channels[0])return cb?.({err:'Could not send.'});
    const room='c:'+sid+':'+sv.channels[0].id,name=db.users[s.u].name;
    const m={id:crypto.randomBytes(8).toString('hex'),k:s.u,user:name,text:'📢 @everyone '+text,attachments:[],t:Date.now()};
    const L=db.msgs[room]=db.msgs[room]||[];
    L.push(m);
    if(L.length>300)L.shift();
    save();
    sv.members.forEach(k=>{io.to('u:'+k).emit('msg',{room,m});if(k!==s.u)notify(k,name+': '+m.text.slice(0,100))});
    cb?.({ok:'Announcement sent.'});
  });
  s.on('transfer',({sid,name}={},cb)=>{
    const sv=db.servers[sid];
    if(!sv||sv.owner!==s.u)return cb?.({err:'Only the owner can do this.'});
    const k=findByName(name).find(x=>x!==s.u&&sv.members.includes(x));
    if(!k)return cb?.({err:'That member was not found.'});
    sv.owner=k;
    save();
    sv.members.forEach(push);
    cb?.({ok:'Ownership given to '+db.users[k].name+'.'});
  });

  // Public servers: the owner chooses, others can search
  s.on('spublic',(sid,cb)=>{
    const sv=db.servers[sid];
    if(!sv||sv.owner!==s.u)return cb?.({err:'Only the server owner can change this.'});
    sv.public=!sv.public;
    save();
    cb?.({ok:sv.public?'This server is now PUBLIC. Anyone can find and join it.':'This server is now PRIVATE (invite code only).'});
  });
  s.on('discover',(q,cb)=>{
    if(!s.u)return cb?.([]);
    q=String(q||'').trim().toLowerCase();
    cb?.(Object.values(db.servers).filter(x=>x.public&&String(x.name).toLowerCase().includes(q)).slice(0,30)
      .map(x=>({name:x.name,count:x.members.length,invite:x.invite})));
  });
  s.on('my-owned',cb=>cb?.(Object.entries(db.servers).filter(([,x])=>x.owner===s.u).map(([id,x])=>({id,name:x.name,public:!!x.public}))));

  s.on('songs',(k,cb)=>cb?.(s.u?songList(String(k)):[]));
  s.on('song-add',(id,cb)=>{
    if(!s.u)return cb?.({err:'Please log in again.'});
    const f=db.files[String(id)],U=db.users[s.u];
    if(!f||f.owner!==s.u||!/^audio\//.test(f.type))return cb?.({err:'Choose an audio file.'});
    if((U.songs||[]).length>=10)return cb?.({err:'Maximum 10 songs.'});
    U.songs=[...(U.songs||[]),{id:String(id),name:String(f.name).replace(/\.\w+$/,'')}];
    save();
    cb?.({ok:true});
  });
  s.on('song-del',(id,cb)=>{
    if(!s.u)return;
    const U=db.users[s.u];
    U.songs=(U.songs||[]).filter(x=>x.id!==id);
    save();
    cb?.({ok:true});
  });

  // Friends
  s.on('fadd',(n,cb)=>{
    if(!s.u)return cb?.({err:'Please log in again.'});

    const k=findByName(n)[0];
    const me=db.users[s.u],o=db.users[k];

    if(!o||k==s.u)return cb?.({err:'User not found.'});
    if(me.friends.includes(k))return cb?.({err:'You are already friends.'});
    if(me.outReq.includes(k))return cb?.({err:'Request already sent.'});

    if(me.inReq.includes(k)){
      befriend(s.u,k);
      save();
      push(s.u);
      push(k);
      return cb?.({ok:'You are now friends with '+o.name+'!'});
    }

    me.outReq.push(k);
    o.inReq.push(s.u);

    save();
    push(s.u);
    push(k);
    cb?.({ok:'Friend request sent to '+o.name+'.'});
  });

  s.on('facc',k=>{
    if(s.u&&db.users[k]&&db.users[s.u].inReq.includes(k)){
      befriend(s.u,k);
      save();
      push(s.u);
      push(k);
    }
  });

  s.on('frm',k=>{
    if(s.u&&db.users[k]){
      unlink(s.u,k);
      save();
      push(s.u);
      push(k);
    }
  });

  // Create server
  s.on('screate',(name,cb)=>{
    if(!s.u)return cb?.({err:'Please log in again.'});

    name=String(name||'').trim().slice(0,30);
    if(!name)return cb?.({err:'Enter a name.'});

    const id=rid();

    db.servers[id]={
      id,
      name,
      owner:s.u,
      mods:[],
      invite:rid().toUpperCase(),
      members:[s.u],
      channels:[
        {id:'gen',name:'general',type:'text'},
        {id:'vc',name:'General',type:'voice'}
      ]
    };

    save();
    push(s.u);
    cb?.({id});
  });

  // Join server
  s.on('sjoin',(code,cb)=>{
    if(!s.u)return cb?.({err:'Please log in again.'});

    const sv=Object.values(db.servers).find(x=>
      x.invite==String(code||'').trim().toUpperCase()
    );

    if(!sv)return cb?.({err:'Invalid invite code.'});

    if(!sv.members.includes(s.u)){
      sv.members.push(s.u);
      save();
      sv.members.forEach(push);
    }

    cb?.({id:sv.id});
  });

  // Create channel
  s.on('chcreate',({sid,name,type}={})=>{
    const sv=db.servers[sid];
    if(!s.u||!sv||!can(sv,s.u))return;

    name=String(name||'').trim().toLowerCase()
      .replace(/[^\w-]+/g,'-').slice(0,24);

    if(!name)return;

    sv.channels.push({
      id:rid(),
      name,
      type:type=='voice'?'voice':'text'
    });

    save();
    sv.members.forEach(push);
  });

  // Upload files, including ZIP and EXE.
  // Active web content is blocked and attachments are never executed.
  s.on('upload-file',async({name,type,data}={},cb)=>{
    try{
      if(!s.u)return cb?.({err:'Please log in again.'});

      name=String(name||'file')
        .replace(/[\/\\\r\n"]/g,'_')
        .slice(0,120);

      type=String(type||'application/octet-stream').toLowerCase();

      if(!/^data:[^;,]+;base64,/.test(String(data||''))){
        return cb?.({err:'Invalid file.'});
      }

      if(/^(text\/html|application\/xhtml\+xml|image\/svg\+xml|application\/javascript|text\/javascript)/.test(type)){
        return cb?.({err:'This active file type is not allowed.'});
      }

      const match=/^data:[^;,]+;base64,([A-Za-z0-9+/=]*)$/.exec(data);
      if(!match)return cb?.({err:'Invalid upload data.'});

      const buf=Buffer.from(match[1],'base64');

      if(!buf.length||buf.length>8*1024*1024){
        return cb?.({err:'Maximum file size is 8 MB.'});
      }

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

      cb?.({
        id,
        name,
        type,
        size:buf.length,
        url:'/attachment/'+id
      });
    }catch(e){
      console.error('File upload error:',e);
      cb?.({err:'Upload failed. Please try again.'});
    }
  });

  // Message history
  s.on('hist',(room,cb)=>{
    cb?.(s.u&&aud(room,s.u)?(db.msgs[room]||[]):[]);
  });

  // Send message
  s.on('msg',({room,text,gif,attachments,reply,poll}={})=>{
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

    const pq=String(poll?.q||'').trim().slice(0,200);
    const po=Array.isArray(poll?.options)?poll.options.map(x=>String(x||'').trim().slice(0,80)).filter(Boolean).slice(0,10):[];
    const pl=pq&&po.length>1?{q:pq,options:po,votes:{}}:null;

    if(!text.trim()&&!gif&&!attachments.length&&!pl)return;

    const m={
      id:rid(),
      k:s.u,
      user:db.users[s.u].name,
      text,
      gif,
      attachments,
      t:Date.now()
    };
    if(pl)m.poll=pl;

    const L=db.msgs[room]=db.msgs[room]||[];
    const q=reply&&L.find(x=>x.id===reply&&!x.system);
    if(q)m.reply={id:q.id,user:q.user,text:String(q.text||(q.poll?'📊 '+q.poll.q:q.gif?'GIF':'Attachment')).slice(0,100)};
    L.push(m);
    if(L.length>300)L.shift();

    save();
    a.forEach(k=>io.to('u:'+k).emit('msg',{room,m}));
    a.filter(k=>k!==s.u).forEach(k=>notify(k,m.user+': '+String(m.text||(m.poll?'📊 '+m.poll.q:m.gif?'GIF':'Attachment')).slice(0,100)));
  });

  // Save this device for notifications
  s.on('push-sub',endpoint=>{
    if(!s.u||!pushHost(endpoint))return;
    Object.values(db.users).forEach(u=>{if(u.push)u.push=u.push.filter(x=>x!==endpoint)});
    const U=db.users[s.u];
    U.push=[...(U.push||[]),endpoint].slice(-5);
    save();
  });

  // Vote on a poll (tap the same option again to remove the vote)
  s.on('vote',({room,id,i}={})=>{
    if(!s.u)return;
    const a=aud(room,s.u);
    if(!a)return;
    const m=(db.msgs[room]||[]).find(x=>x.id===id&&x.poll);
    if(!m||!Number.isInteger(i)||i<0||i>=m.poll.options.length)return;
    if(m.poll.votes[s.u]===i)delete m.poll.votes[s.u];
    else m.poll.votes[s.u]=i;
    save();
    a.forEach(k=>io.to('u:'+k).emit('mpoll',{room,id,poll:m.poll}));
  });

  // Add or remove a reaction
  s.on('react',({room,id,emoji}={})=>{
    if(!s.u)return;
    const a=aud(room,s.u);
    if(!a||!['👍','❤️','😂','😮','😢','🔥'].includes(emoji))return;
    const m=(db.msgs[room]||[]).find(x=>x.id===id&&!x.system);
    if(!m)return;
    const R=m.reactions=m.reactions||{};
    const list=R[emoji]||[];
    R[emoji]=list.includes(s.u)?list.filter(k=>k!==s.u):[...list,s.u];
    if(!R[emoji].length)delete R[emoji];
    save();
    a.forEach(k=>io.to('u:'+k).emit('mreact',{room,id,reactions:R}));
  });

  // Profile picture and banner
  s.on('setimg',async({kind,url,data}={},cb)=>{
    try{
      if(!s.u)return cb?.({err:'Please log in again.'});

      const k=kind=='b'?'banner':'avatar';
      const U=db.users[s.u];
      const old=U[k];

      if(!url&&!data){
        delete U[k];
      }else if(url){
        if(!/^https:\/\/\S{3,500}$/.test(String(url))){
          return cb?.({err:'Link must start with https://'});
        }
        U[k]={url:String(url)};
      }else{
        data=String(data);

        const mm=/^data:image\/(png|jpeg|gif|webp);base64,/.exec(data.slice(0,40));
        if(!mm)return cb?.({err:'Only PNG, JPG, GIF or WebP images.'});

        const buf=Buffer.from(data.slice(mm[0].length),'base64');

        if(!buf.length||buf.length>10e6){
          return cb?.({err:'Image too big (max 10 MB).'});
        }

        const id=rid()+rid();
        await putMedia(id,buf);
        U[k]={m:id,type:'image/'+mm[1]};
      }

      if(old&&old.m&&(!U[k]||U[k].m!=old.m)){
        delMedia(old.m);
      }

      save();
      pushRel(s.u);
      cb?.({});
    }catch(e){
      console.error(e);
      cb?.({err:'Upload failed, try again.'});
    }
  });

  // Edit message
  s.on('medit',({room,id,text}={})=>{
    const L=db.msgs[room];
    const a=s.u&&L&&aud(room,s.u);
    if(!a)return;

    const m=L.find(x=>x.id==id);
    text=String(text||'').slice(0,2000);

    if(!m||m.k!=s.u||!text.trim())return;

    m.text=text;
    m.edited=1;
    save();

    a.forEach(k=>io.to('u:'+k).emit('mupd',{room,id,text}));
  });

  // Delete message
  s.on('mdel',({room,id}={})=>{
    const L=db.msgs[room];
    const a=s.u&&L&&aud(room,s.u);
    if(!a)return;

    const i=L.findIndex(x=>x.id==id);
    if(i<0)return;

    const sv=room[0]=='c'?db.servers[room.split(':')[1]]:null;

    if(L[i].k!=s.u&&!can(sv,s.u))return;

    L.splice(i,1);
    save();

    a.forEach(k=>io.to('u:'+k).emit('mdel',{room,id}));
  });

  // Typing indicator
  s.on('typing',room=>{
    const a=s.u&&aud(room,s.u);
    if(a){
      a.forEach(k=>{
        if(k!=s.u){
          io.to('u:'+k).emit('typing',{
            room,
            name:db.users[s.u].name
          });
        }
      });
    }
  });

  // Leave server
  s.on('sleave',sid=>{
    const sv=db.servers[sid];
    if(!s.u||!sv||sv.owner==s.u||!sv.members.includes(s.u))return;

    sv.members=sv.members.filter(x=>x!=s.u);
    sv.mods=(sv.mods||[]).filter(x=>x!=s.u);

    save();
    push(s.u);
    sv.members.forEach(push);
  });

  // Delete server
  s.on('sdel',sid=>{
    const sv=db.servers[sid];
    if(!s.u||!sv||sv.owner!=s.u)return;

    delete db.servers[sid];

    Object.keys(db.msgs).forEach(r=>{
      if(r.startsWith('c:'+sid+':'))delete db.msgs[r];
    });

    save();
    sv.members.forEach(push);
  });

  // Kick member
  s.on('kick',({sid,k}={})=>{
    const sv=db.servers[sid];

    if(!s.u||!sv||!can(sv,s.u)||k==sv.owner||k==s.u||!sv.members.includes(k))return;
    if((sv.mods||[]).includes(k)&&sv.owner!=s.u)return;

    sv.members=sv.members.filter(x=>x!=k);
    sv.mods=(sv.mods||[]).filter(x=>x!=k);

    save();
    push(k);
    sv.members.forEach(push);
  });

  // Moderator role
  s.on('mod',({sid,k,on:v}={})=>{
    const sv=db.servers[sid];

    if(!s.u||!sv||sv.owner!=s.u||k==s.u||!sv.members.includes(k))return;

    sv.mods=(sv.mods||[]).filter(x=>x!=k);
    if(v)sv.mods.push(k);

    save();
    sv.members.forEach(push);
  });

  // Delete channel
  s.on('chdel',({sid,ch}={})=>{
    const sv=db.servers[sid];
    if(!s.u||!sv||!can(sv,s.u))return;

    const c=sv.channels.find(x=>x.id==ch);

    if(!c||(c.type=='text'&&sv.channels.filter(x=>x.type=='text').length<2))return;

    sv.channels=sv.channels.filter(x=>x.id!=ch);
    delete db.msgs['c:'+sid+':'+ch];

    save();
    sv.members.forEach(push);
  });

  // Calls
  const cmem=room=>{
    (users(room)||[]).forEach(k=>io.to('u:'+k).emit('state',snap(k)));
  };

  const leave=()=>{
    const r=s.call;
    if(!r)return;

    s.call=null;

    const set=calls[r];

    if(set){
      set.delete(s.id);
      set.forEach(id=>io.to(id).emit('call-left',s.id));

      if(set.size===0){
        callMessage(r,'📞 Call ended');
        delete calls[r];
      }
    }

    cmem(r);
  };

  s.on('call-join',room=>{
    if(!s.u||!aud(room,s.u))return;

    leave();

    const set=calls[room]=calls[room]||new Set();
    const wasEmpty=set.size===0;

    s.emit('call-peers',[...set]
      .map(id=>io.sockets.sockets.get(id))
      .filter(Boolean)
      .map(x=>({id:x.id,user:db.users[x.u].name})));

    set.add(s.id);
    s.call=room;

    if(wasEmpty){
      callMessage(room,'📞 Call started');
    }

    const activeUsers=new Set(
      [...set]
        .map(id=>io.sockets.sockets.get(id)?.u)
        .filter(Boolean)
    );

    (aud(room,s.u)||[]).forEach(k=>{
      if(!activeUsers.has(k)){
        io.to('u:'+k).emit('call-incoming',{
          room,
          user:db.users[s.u].name
        });
      }
    });

    cmem(room);
  });

  s.on('call-leave',leave);

  s.on('signal',({to,data}={})=>{
    if(s.call&&calls[s.call]&&calls[s.call].has(to)){
      io.to(to).emit('signal',{
        from:s.id,
        user:db.users[s.u].name,
        data
      });
    }
  });

  // Disconnect
  s.on('disconnect',()=>{
    leave();

    if(s.u){
      const count=Math.max(0,(on.get(s.u)||1)-1);

      if(count)on.set(s.u,count);
      else on.delete(s.u);

      pushRel(s.u);
    }
  });
});

const PORT=process.env.PORT||3000;

load().then(()=>{
  srv.listen(PORT,()=>{
    console.log('FriendChat is running. Keep this window open.');
    console.log('Open http://localhost:'+PORT);

    if(process.pkg&&process.platform=='win32'){
      require('child_process').exec('start http://localhost:'+PORT);
    }
  });
}).catch(e=>{
  console.error('Startup failed:',e.message);
  process.exit(1);
});
