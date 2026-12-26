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

const app=express();
const srv=http.createServer(app);
const io=new Server(srv,{maxHttpBufferSize:16e6});

app.use(express.static(path.join(__dirname,'public')));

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
    const inline=/^(image\/(png|jpeg|gif|webp)|video\/(mp4|webm|quicktime))$/.test(f.type);

    res.set({
      'Content-Type':f.type||'application/octet-stream',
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
app.get('/manifest.json',(req,res)=>res.json({name:'FriendChat',short_name:'FriendChat',start_url:'/',display:'standalone',background_color:'#313338',theme_color:'#1e1f22'}));
app.get('/sw.js',(req,res)=>res.type('application/javascript').send(`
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
  s.on('register',({u,p}={},cb)=>{
    u=String(u||'').trim();
    p=String(p||'');

    if(!/^\w{3,20}$/.test(u)||p.length<6){
      return cb?.({err:'Username: 3-20 letters/numbers. Password: 6+ characters.'});
    }

    if(findByName(u).length){
      return cb?.({err:'Username already taken.'});
    }

    // An old, changed username can be reused, so give it a fresh account ID
    let key=u.toLowerCase();
    while(db.users[key])key=u.toLowerCase()+'-'+crypto.randomBytes(3).toString('hex');

    const r=db.users[key]=newUser(u,p);
    save();
    cb?.({token:r.token});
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
