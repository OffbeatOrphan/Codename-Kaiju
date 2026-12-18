// A4 synthetic-only runtime tests. This script MUST ONLY run after the verified
// A4 network namespace gate and with A4_APP_ROOT pointing to copied dist files.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';

const ROOT = process.env.A4_APP_ROOT;
if (!ROOT || !process.env.A4_RESULTS || !fs.existsSync(path.join(path.dirname(ROOT), 'app-import.started'))) {
  throw new Error('FAIL CLOSED: A4 gate sentinel or disposable root missing');
}
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
assert.match(ROOT, /codename-kaiju-a4-[^/]+\/positive\/work$/);
const require = createRequire(path.join(ROOT, 'package.json'));
const express = require('express');
const cors = require('cors');
const sdk = require('stremio-addon-sdk');
const src = name => import(pathToFileURL(path.join(ROOT, 'dist', name)).href);
const report = { schema_version: 1, gate: 'A4-ISO-000 PASS', environment: 'disposable netns/no non-loopback interface/no credentials', cases: [] };
let failures = 0;
const record = (id, status, measurements, notes) => {
  report.cases.push({ id, status, measurements, notes });
  if (status !== 'pass') failures++;
  console.log('A4 CASE', id, status, JSON.stringify(measurements));
};
async function serve(app) {
  const server = http.createServer(app);
  await new Promise((resolve, reject) => { server.once('error',reject); server.listen(0, '127.0.0.1',resolve); });
  return { port: server.address().port, close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }) };
}
async function request(port, url, opts = {}) {
  const r = await fetch('http://127.0.0.1:'+port+url, { ...opts, signal: AbortSignal.timeout(7000) });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch {}
  return { status:r.status, headers:r.headers, json, textLength:text.length };
}
const jsonReq = (method, value, token) => ({
  method,
  headers:{'Content-Type':'application/json', ...(token?{Authorization:'Bearer '+token}:{})},
  body:JSON.stringify(value)
});
const auth = await src('auth/auth.js');
const authMw = await src('auth/authMiddleware.js');
const { createAuthRoutes } = await src('routes/auth.js');
const { config, updateSettings } = await src('config/index.js');
const { configData, CONFIG_FILE } = await src('config/schema.js');
let jwt, manifestKey;

try {
  const app = express();
  app.use(express.json({ limit:'5mb' }), cors());
  app.use('/api', createAuthRoutes({
    hasAnyUsers: auth.hasAnyUsers, createUser:auth.createUser,
    authenticateUser:auth.authenticateUser, generateToken:auth.generateToken,
    verifyToken:auth.verifyToken, getUserById:auth.getUserById,
    getLatestVersions: () => ({ chrome:'synthetic' })
  }));
  app.use('/api', authMw.requireAuth);
  app.get('/api/private-fixture', (req,res) => res.json({ username:req.user.username }));
  const s=await serve(app);
  try {
    const status=await request(s.port,'/api/auth/status');
    assert.equal(status.json?.status,'setup_required');
    assert.equal((await request(s.port,'/api/private-fixture')).status,401);
    assert.equal((await request(s.port,'/api/private-fixture',{headers:{Authorization:'Bearer junk'}})).status,401);
    assert.equal((await request(s.port,'/api/auth/setup',jsonReq('POST',{username:'synthetic-user',password:'abcd123456'}))).status,200);
    assert.equal((await request(s.port,'/api/auth/setup',jsonReq('POST',{username:'again',password:'abcd123456'}))).status,403);
    assert.equal((await request(s.port,'/api/auth/login',jsonReq('POST',{username:'synthetic-user',password:'wrong'}))).status,401);
    const login=await request(s.port,'/api/auth/login',jsonReq('POST',{username:'synthetic-user',password:'abcd123456'}));
    assert.equal(login.status,200);
    jwt=login.json.token;
    assert.equal(typeof jwt,'string');
    assert.equal((await request(s.port,'/api/private-fixture',{headers:{Authorization:'Bearer '+jwt}})).status,200);
    assert.equal((await request(s.port,'/api/private-fixture?token='+encodeURIComponent(jwt))).status,401);
    assert.equal((await request(s.port,'/api/auth/status',{headers:{Authorization:'Bearer '+jwt}})).json?.status,'authenticated');
    const user=auth.getUserById(auth.verifyToken(jwt).userId);
    manifestKey=user.manifests[0].id;
    assert.equal(typeof manifestKey,'string');
    record('A4-HTTP-001','pass',{setup:200,missingJWT:401,invalidJWT:401,duplicateSetup:403,wrongPassword:401,bearer:200,queryToken:401},'Actual original auth router, JWT implementation and middleware; all credentials synthetic');
  } finally { await s.close(); }
} catch (e) { record('A4-HTTP-001','fail',{error:String(e)},'Original auth path did not meet synthetic assertions'); }

try {
  assert.ok(manifestKey,'auth fixture required');
  const { addonBuilder, getRouter } = sdk;
  const builder=new addonBuilder({
    id:'org.codenamekaiju.a4.fixture', version:'0.0.1', name:'A4 Synthetic',
    description:'Disposable Stremio fixture', resources:['stream'], types:['movie'],
    catalogs:[], idPrefixes:['tt']
  });
  builder.defineStreamHandler(async () => ({ streams:[] }));
  const addon=builder.getInterface();
  const router=express.Router({mergeParams:false});
  router.get('/manifest.json',(_req,res)=>res.json({...addon.manifest, a4CustomManifest:true}));
  router.use(getRouter(addon));
  const app=express();
  app.use(cors());
  app.use('/stremio/:manifestKey',authMw.validateManifestKey,router);
  app.use('/:manifestKey',authMw.validateManifestKey,router);
  const s=await serve(app);
  try {
    const values={};
    for(const prefix of ['/stremio/'+manifestKey,'/'+manifestKey]) {
      const manifest=await request(s.port,prefix+'/manifest.json');
      const stream=await request(s.port,prefix+'/stream/movie/tt1234567.json');
      const extra=await request(s.port,prefix+'/stream/movie/tt1234567/quality=4k.json');
      assert.equal(manifest.status,200);
      assert.equal(manifest.json?.a4CustomManifest,true);
      assert.equal(stream.status,200);
      assert.deepEqual(stream.json?.streams,[]);
      assert.equal(extra.status,200);
      assert.equal(manifest.headers.get('access-control-allow-origin'),'*');
      values[prefix.startsWith('/stremio/')?'prefixed':'legacy']={manifest:manifest.status,stream:stream.status,extra:extra.status};
    }
    const bad=await request(s.port,'/stremio/invalid-manifest-key/manifest.json');
    assert.equal(bad.status,404);
    record('A4-SDK-002','pass',{...values,invalidKey:404},'Actual pinned SDK getRouter under app-equivalent custom-manifest/mount ordering; synthetic stream handler (not real addon)');
  } finally { await s.close(); }
} catch(e) { record('A4-SDK-002','fail',{error:String(e)},'SDK routing fixture failed, or manifest key setup unavailable'); }

try {
  const { createSettingsRoutes } = await src('routes/settings.js');
  const app=express();
  app.use(express.json({limit:'5mb'}));
  app.use('/api',authMw.requireAuth);
  app.use('/api',createSettingsRoutes({
    config,updateSettings,
    fetchLatestVersions:async()=>{},
    getLatestVersions:()=>({chrome:'synthetic',sabnzbd:'synthetic'})
  }));
  const s=await serve(app);
  try {
    // A page's setting (the reduced settings shape: the Results settings and the Ambush only).
    const one=await request(s.port,'/api/settings',jsonReq('PUT',{entryStyle:'compact'},jwt));
    assert.equal(one.status,200);
    assert.equal(one.json?.entryStyle,'compact');
    assert.equal(configData.entryStyle,'compact');
    assert.equal(JSON.parse(fs.readFileSync(CONFIG_FILE,'utf8')).entryStyle,'compact');
    const two=await request(s.port,'/api/settings',jsonReq('PUT',{entryStyle:'releaseName'},jwt));
    assert.equal(two.status,200);
    const disk=JSON.parse(fs.readFileSync(CONFIG_FILE,'utf8'));
    assert.equal(disk.entryStyle,'releaseName');
    const bad=await request(s.port,'/api/settings',{
      method:'PUT',headers:{Authorization:'Bearer '+jwt,'Content-Type':'application/json'},body:'{broken-json'
    });
    assert.equal(bad.status,400);
    const oversized=await request(s.port,'/api/settings',jsonReq('PUT',{extra:'A'.repeat(5*1024*1024+100)},jwt));
    assert.equal(oversized.status,413);
    assert.equal(JSON.parse(fs.readFileSync(CONFIG_FILE,'utf8')).entryStyle,'releaseName');
    const metrics={save:one.status,replacement:two.status,memory:configData.entryStyle,disk:disk.entryStyle,invalidJSON:bad.status,oversize:oversized.status};
    record('A4-AUTOSAVE-004','pass',metrics,'Real settings route plus synchronous persistence; UI debounce and reordering of in-flight UI responses NOT exercised');
  } finally {await s.close();}
} catch(e) {record('A4-AUTOSAVE-004','fail',{error:String(e)},'Settings backend behavior not confirmed; UI timer/concurrency remain unverified');}

// The Usenet page's Save and test: its handshake against a disposable NNTP greeting and
// AUTHINFO server (loopback only). No external NNTP or real account is contacted.
try {
  const net=await import('node:net');
  const {createUsenetProviderRoutes}=await src('routes/usenetProvider.js');
  const {testUsenetLogin}=await src('health/usenetLoginTest.js');
  const commands=[];
  const fake=net.createServer(socket=>{
    socket.write('200 A4 synthetic NNTP ready\r\n');
    let pending='';
    socket.on('data',buf=>{
      pending+=buf.toString();
      while(pending.includes('\r\n')){
        const pos=pending.indexOf('\r\n');
        const cmd=pending.slice(0,pos);pending=pending.slice(pos+2);
        commands.push(cmd.startsWith('AUTHINFO PASS')?'AUTHINFO PASS [redacted]':cmd);
        if(cmd==='AUTHINFO USER synthetic-user')socket.write('381 password required\r\n');
        else if(cmd==='AUTHINFO PASS synthetic-pass')socket.write('281 authenticated\r\n');
        else socket.write('481 authentication rejected\r\n');
      }
    });
  });
  await new Promise(resolve=>fake.listen(0,'127.0.0.1',resolve));
  const port=fake.address().port;
  const app=express();app.use(express.json());app.use('/api',authMw.requireAuth);
  const saved=[];
  app.use('/api/usenet',createUsenetProviderRoutes({
    getProviders:()=>[],addProvider:x=>{saved.push(x.host);return x;},updateProvider:(_,x)=>x,
    testLogin:testUsenetLogin,onProviderSaved:async()=>'',
    getVerifyTlsCertificates:()=>true,setVerifyTlsCertificates:()=>{}
  }));
  const s=await serve(app);
  try {
    const endpoint='/api/usenet/provider';
    const missing=await request(s.port,endpoint,jsonReq('POST',{host:'',port:0},jwt));
    assert.equal(missing.status,400);
    assert.deepEqual(commands,[]);
    const ok=await request(s.port,endpoint,jsonReq('POST',{
      host:'127.0.0.1',port,useTLS:false,username:'synthetic-user',password:'synthetic-pass',connections:20
    },jwt));
    assert.equal(ok.status,200);
    assert.equal(ok.json?.ok,true);
    assert.deepEqual(saved,['127.0.0.1']);
    const login=commands.filter(c=>c!=='QUIT'); // the goodbye may come after the answer
    assert.deepEqual(login,['AUTHINFO USER synthetic-user','AUTHINFO PASS [redacted]']);
    record('A4-NNTP-HANDSHAKE-008','pass',{missing:400,authenticated:200,commands:login.length},
      'The Usenet page\'s Save and test; local fake 200/381/281 handshake, no STAT or article availability check');
  }finally{await s.close();await new Promise(resolve=>fake.close(resolve));}
}catch(e){record('A4-NNTP-HANDSHAKE-008','fail',{error:String(e)},'Save and test synthetic loopback test');}

// Article-level original STAT checker: two entirely synthetic NNTP servers
// demonstrate pipelining, missing articles and backup provider recovery.
try {
  const net=await import('node:net');
  const {checkArticlesMultiProvider}=await src('health/articleChecker.js');
  const seen={pool:[],backup:[]};
  const servers=[];
  async function fakeNntp(role){
    const server=net.createServer(socket=>{
      socket.write('200 A4 local article fixture\r\n');
      let buffer='';
      socket.on('data',data=>{
        buffer+=data.toString();
        while(buffer.includes('\r\n')){
          const k=buffer.indexOf('\r\n'),cmd=buffer.slice(0,k);
          buffer=buffer.slice(k+2);
          if(!cmd.startsWith('STAT <')){socket.write('500 unknown command\r\n');continue;}
          seen[role].push(cmd);
          const exists=role==='pool'?cmd.includes('a4-one'):cmd.includes('a4-two');
          socket.write(exists?'223 1 article found\r\n':'430 no such article\r\n');
        }
      });
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    servers.push(server);return server.address().port;
  }
  const poolPort=await fakeNntp('pool'),backupPort=await fakeNntp('backup');
  const providers=[
    {id:'a4-pool',name:'synthetic-pool',type:'pool',enabled:true,host:'127.0.0.1',port:poolPort,useTLS:false,username:'',password:''},
    {id:'a4-backup',name:'synthetic-backup',type:'backup',enabled:true,host:'127.0.0.1',port:backupPort,useTLS:false,username:'',password:''}
  ];
  try {
    const result=await checkArticlesMultiProvider(providers,['a4-one','a4-two']);
    assert.equal(result.totalExists,2);
    assert.equal(result.totalMissing,0);
    assert.deepEqual(seen.pool,['STAT <a4-one>','STAT <a4-two>']);
    assert.deepEqual(seen.backup,['STAT <a4-two>']);
    assert.equal(result.providersUsed.length,2);
    await assert.rejects(()=>checkArticlesMultiProvider([],['a4-one']),/No enabled providers/);
    record('A4-STAT-FALLBACK-009','pass',
      {poolCommands:seen.pool.length,backupCommands:seen.backup.length,exists:result.totalExists,missing:result.totalMissing},
      'Original articleChecker STAT pipeline and backup-provider fallback against two fake NNTP servers');
  }finally{await Promise.all(servers.map(server=>new Promise(resolve=>server.close(resolve))));}
}catch(e){record('A4-STAT-FALLBACK-009','fail',{error:String(e)},'Original article checker synthetic fallback fixture');}

// Original archive classification/grouping: fabricated NZB segment structures only.
try {
  const group=await src('health/archiveGrouper.js');
  const cls=await src('health/fileClassifier.js');
  const mk=(i)=>({subject:'[1/3] - "A4.Movie.part00'+i+'.rar" yEnc (1/1)',
    segments:[{messageId:'a4-archive-'+i,bytes:128,number:1}]});
  const files=[mk(3),mk(1),mk(2)];
  const groups=group.groupArchiveParts(files);
  assert.equal(groups.length,1);
  assert.deepEqual(groups[0].map(f=>cls.extractFilename(f.subject)),
    ['A4.Movie.part001.rar','A4.Movie.part002.rar','A4.Movie.part003.rar']);
  assert.equal(group.findFirstArchivePart(files).subject,mk(1).subject);
  const samples=group.selectMultiPartSamples(files,3);
  assert.deepEqual(samples,['a4-archive-1','a4-archive-2','a4-archive-3']);
  const collected=group.collectAllArchiveSegments(files);
  assert.deepEqual(collected.map(x=>x.messageId),samples);
  assert.equal(cls.isCompressedArchive(mk(1).subject),true);
  assert.equal(cls.isVideoFile('"Movie.mkv" yEnc (1/1)'),true);
  assert.equal(cls.isVideoFile('"Movie.sample.mkv" yEnc (1/1)'),false);
  record('A4-ARCHIVE-GROUP-010','pass',
    {groups:groups.length,parts:groups[0].length,samples:samples.length,orderedSegments:collected.length},
    'Original archive grouping, first-part discovery, sample selection, file classifier; not archive decompression/yEnc decode');
}catch(e){record('A4-ARCHIVE-GROUP-010','fail',{error:String(e)},'Original archive fixture failed');}

// Original BODY transfer and yEnc decode, synthetic article with exact bytes.
// One fake socket returns 222 with dot-terminated body and one returns 430.
try {
  const net=await import('node:net');
  const {downloadSegment}=await src('archive/nntpSegmentDownloader.js');
  const magic=await src('archive/formatDetector.js');
  const servers=[];
  async function fakeBody(mode){
    const server=net.createServer(socket=>{
      let pending='';
      socket.on('data',b=>{
        pending+=b.toString();
        if(pending.includes('\r\n')){
          if(mode==='found')socket.write('222 1 <a4-body> body follows\r\n=ybegin line=128 size=3 name=a4.bin\r\nklm\r\n=yend size=3\r\n.\r\n');
          else socket.write('430 missing\r\n');
          pending='';
        }
      });
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));servers.push(server);
    return server.address().port;
  }
  const okPort=await fakeBody('found'),badPort=await fakeBody('missing');
  const ok=net.connect({host:'127.0.0.1',port:okPort});
  const bad=net.connect({host:'127.0.0.1',port:badPort});
  try {
    const bytes=await downloadSegment(ok,'a4-body');
    assert.deepEqual(bytes,Buffer.from('ABC'));
    await assert.rejects(()=>downloadSegment(bad,'missing'),/Article not found/);
    assert.equal(magic.isRAR4(Buffer.from([0x52,0x61,0x72,0x21,0x1a,0x07,0])),true);
    assert.equal(magic.isRAR5(Buffer.from([0x52,0x61,0x72,0x21,0x1a,0x07,1,0])),true);
    assert.equal(magic.isZip(Buffer.from([0x50,0x4b,3,4])),true);
    assert.equal(magic.is7Zip(Buffer.from([0x37,0x7a,0xbc,0xaf,0x27,0x1c])),true);
    record('A4-YENC-011','pass',{bodyBytes:bytes.length,decoded:'ABC',missing:430,detectors:4},
      'Original BODY message handler and yEnc decoder plus archive signatures; no full archive extraction');
  }finally{
    ok.destroy();bad.destroy();
    await Promise.all(servers.map(s=>new Promise(resolve=>s.close(resolve))));
  }
}catch(e){record('A4-YENC-011','fail',{error:String(e)},'Original yEnc BODY fixture failed');}

// Original /v media proxy, pointed at the Backend (AltMount). Fake upstream returns exact 200/206/416 and
// 404 on loopback. Tests forwarding, 416 recovery and same-origin fallback.
try {
  assert.ok(manifestKey,'auth fixture required');
  const {createPlayStreamRoutes}=await src('routes/play.js');
  const body=Buffer.from('0123456789','ascii');
  const upstreamRanges=[];
  const fake=await serve((req,res)=>{
    const range=req.headers.range;
    upstreamRanges.push(range||'(none)');
    if(req.url.includes('MissingMedia')){
      res.writeHead(404);res.end();return;
    }
    if(!range){res.writeHead(200,{'Content-Type':'video/mp4','Content-Length':body.length,'Accept-Ranges':'bytes'});res.end(body);return;}
    const match=/^bytes=(\d+)-(\d*)$/.exec(range);
    const start=match?Number(match[1]):Infinity;
    const end=match&&match[2]?Math.min(Number(match[2]),body.length-1):body.length-1;
    if(start>=body.length || end<start){res.writeHead(416,{'Content-Range':'bytes */10'});res.end();return;}
    const payload=body.subarray(start,end+1);
    res.writeHead(206,{'Content-Type':'video/mp4','Content-Length':payload.length,
      'Content-Range':'bytes '+start+'-'+end+'/10','Accept-Ranges':'bytes'});
    res.end(payload);
  });
  configData.altmountUrl='http://127.0.0.1:'+fake.port;
  configData.altmountApiKey='synthetic-key';
  const deps={
    config,handleStream:async(_req,res)=>res.end(),isStreamCached:()=>false,
    getLatestVersions:()=>({chrome:'synthetic'})
  };
  const app=express();
  app.use('/stremio/:manifestKey/play',authMw.validateManifestKey,createPlayStreamRoutes(deps));
  const s=await serve(app);
  try{
    const endpoint='/stremio/'+manifestKey+'/play/v?path='+encodeURIComponent('/content/movies/A4Media');
    const full=await fetch('http://127.0.0.1:'+s.port+endpoint);
    assert.equal(full.status,200);assert.equal(await full.text(),'0123456789');
    const partial=await fetch('http://127.0.0.1:'+s.port+endpoint,{headers:{Range:'bytes=2-5'}});
    assert.equal(partial.status,206);
    assert.equal(partial.headers.get('content-range'),'bytes 2-5/10');
    assert.equal(await partial.text(),'2345');
    const recovered=await fetch('http://127.0.0.1:'+s.port+endpoint,{headers:{Range:'bytes=100-'}});
    assert.equal(recovered.status,200);assert.equal(await recovered.text(),'0123456789');
    assert.deepEqual(upstreamRanges.slice(0,4),['(none)','bytes=2-5','bytes=100-','(none)']);
    const missing='/stremio/'+manifestKey+'/play/v?path='+encodeURIComponent('/content/movies/MissingMedia');
    const gone=await fetch('http://127.0.0.1:'+s.port+missing);
    assert.equal(gone.status,404);
    const fb='/stremio/'+manifestKey+'/play/stream/play-entry';
    const fallback=await fetch('http://127.0.0.1:'+s.port+missing+'&_fb='+encodeURIComponent(fb),
      {redirect:'manual'});
    assert.equal(fallback.status,302);
    const location=new URL(fallback.headers.get('location'));
    assert.equal(location.hostname,'127.0.0.1');
    assert.equal(location.pathname,fb);
    assert.equal(location.searchParams.get('_norange'),'1');
    record('A4-PROXY-FALLBACK-014','pass',
      {upstream404:404,redirect:302,noRange:location.searchParams.get('_norange'),sameOrigin:true},
      'Original video proxy 404 marks stale path and redirects to same-origin fallback with range reset');
    record('A4-RANGE-PROXY-012','pass',
      {full:200,partial:206,recovered416:200,missing:404,upstreamRequests:upstreamRanges.length},
      'Original /v proxy, byte-for-byte 200/206 and 416 recovery, upstream 404 without fallback; no actual 4K playback');
  }finally{await s.close();await fake.close();}
}catch(e){record('A4-RANGE-PROXY-012','fail',{error:String(e)},'Original WebDAV proxy Range fixture failed');}

// Original cache recovery markers, exercised with only disposable keys.
try {
  const cache=await src('play/streamCache.js');
  const video='/content/movies/A4BrokenVideo.mkv';
  assert.equal(cache.isVideoPathBroken(video),false);
  cache.markVideoPathBroken(video);
  assert.equal(cache.isVideoPathBroken(video),true);
  cache.clearVideoPathBroken(video);
  assert.equal(cache.isVideoPathBroken(video),false);
  record('A4-CACHE-015','pass',{brokenPathMarkClear:true},
    'Original broken-video-path cache marker state, no persisted stream/cache parity claimed');
}catch(e){record('A4-CACHE-015','fail',{error:String(e)},'Original cache marker fixture failed');}

// Real health-check pipeline with cached fabricated NZB XML and a local STAT
// responder. Runs both 3-sample and 7-sample verification policies.
try {
  const net=await import('node:net');
  const {cacheNzbContent}=await src('health/nzbContentCache.js');
  const {performHealthCheck}=await src('health/healthCheckPipeline.js');
  const url='http://127.0.0.1/fixture-a4-health.nzb';
  const segments=Array.from({length:7},(_,i)=>
    '<segment bytes="200" number="'+(i+1)+'">a4-health-'+(i+1)+'</segment>').join('');
  const xml='<?xml version="1.0"?><nzb><file subject="A4.Fixture.Video.mkv"><segments>'+segments+'</segments></file></nzb>';
  cacheNzbContent(url,xml); // no external NZB fetch/circuit validation
  let missing=false;
  const seen=[];
  const server=net.createServer(socket=>{
    socket.write('200 synthetic health server\r\n');
    let buffer='';
    socket.on('data',chunk=>{
      buffer+=chunk.toString();
      while(buffer.includes('\r\n')){
        const i=buffer.indexOf('\r\n');const command=buffer.slice(0,i);buffer=buffer.slice(i+2);
        if(!command.startsWith('STAT <'))continue;
        seen.push(command);
        socket.write(missing&&command.includes('a4-health-7')?'430 missing\r\n':'223 found\r\n');
      }
    });
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const provider={id:'a4-health-provider',name:'A4 Health',type:'pool',enabled:true,
    host:'127.0.0.1',port:server.address().port,useTLS:false,username:'',password:''};
  try {
    const three=await performHealthCheck(url,[provider],'A4 synthetic',{archiveInspection:false,sampleCount:3});
    assert.equal(three.status,'verified');assert.equal(three.playable,true);
    assert.equal(seen.length,3);
    const seven=await performHealthCheck(url,[provider],'A4 synthetic',{archiveInspection:false,sampleCount:7});
    assert.equal(seven.status,'verified');assert.equal(seven.playable,true);
    assert.equal(seen.length,10);
    missing=true;
    const blocked=await performHealthCheck(url,[provider],'A4 synthetic',{archiveInspection:false,sampleCount:3});
    assert.equal(blocked.status,'blocked');assert.equal(blocked.playable,false);
    record('A4-HEALTH-SAMPLING-016','pass',
      {threeSamples:3,sevenSamples:7,blockedStatus:blocked.status},
      'Original health-check pipeline, synthetic cached NZB + 3/7 STAT policies; does not assert UI Smart/Fixed full orchestration');
  }finally{await new Promise(resolve=>server.close(resolve));}
}catch(e){record('A4-HEALTH-SAMPLING-016','fail',{error:String(e)},'Original end-to-end synthetic NZB health pipeline fixture failed');}

// The provider's save: the Usenet page's router with in-memory synthetic repository callbacks.
// No NNTP credentials or external indexer traffic.
try {
  const {createUsenetProviderRoutes}=await src('routes/usenetProvider.js');
  let providers=[],n=0,told=0;
  const app=express();app.use(express.json());app.use('/api',authMw.requireAuth);
  app.use('/api/usenet',createUsenetProviderRoutes({
    getProviders:()=>providers,
    addProvider:p=>{const v={...p,id:'fixture-'+(++n)};providers.push(v);return v;},
    updateProvider:(id,v)=>{const i=providers.findIndex(x=>x.id===id);if(i<0)throw Error('not found');return providers[i]={...providers[i],...v};},
    testLogin:async()=>({ok:true,message:'Connected'}),onProviderSaved:async()=>{told++;return '';},
    getVerifyTlsCertificates:()=>true,setVerifyTlsCertificates:()=>{}
  }));
  const s=await serve(app);
  const base='/api/usenet/provider';
  const save=body=>request(s.port,base,jsonReq('POST',body,jwt));
  try {
    assert.equal((await request(s.port,base)).status,401);
    assert.equal((await request(s.port,base,jsonReq('POST',{host:'127.0.0.1',port:563,connections:20}))).status,401);
    assert.equal((await save({port:563,connections:20})).status,400);
    assert.deepEqual([providers.length,told],[0,0]);
    const a=await save({host:'127.0.0.1',port:563,username:'dummy',password:'dummy-password',connections:20});
    assert.equal(a.status,200);assert.equal(a.json.provider.useTLS,true);
    const {id,...kept}=providers[0];
    assert.deepEqual(kept,{name:'127.0.0.1',host:'127.0.0.1',port:563,useTLS:true,username:'dummy',password:'dummy-password',connections:20,enabled:true,type:'pool'});
    const alone=await save({host:'127.0.0.1',port:119,useTLS:false,username:'dummy',connections:20});
    assert.equal(alone.status,400,'another port needs the password again');assert.equal(providers[0].port,563);
    assert.equal((await save({host:'127.0.0.1',port:563,username:'dummy',connections:30})).status,200);
    assert.deepEqual([providers[0].connections,providers[0].password],[30,'dummy-password'],'another setting keeps it');
    const b=await save({host:'127.0.0.1',port:119,useTLS:false,username:'dummy',password:'dummy-password',connections:20});
    assert.equal(b.status,200);
    assert.deepEqual([providers.length,providers[0].id,providers[0].port,providers[0].useTLS,providers[0].password],[1,id,119,false,'dummy-password']);
    const shown=await request(s.port,base,{headers:{Authorization:'Bearer '+jwt}});
    assert.deepEqual([shown.json.provider.port,shown.json.provider.hasPassword],[119,true]);
    for(const r of [a,b,shown])assert.ok(!JSON.stringify(r.json).includes('dummy-password'),'no answer says the password');
    assert.equal(told,3);
    record('A4-PROVIDER-005','pass',{anonymous:401,incomplete:400,created:1,changedInPlace:1},'The Usenet page\'s provider router; synthetic in-memory callbacks');
  }finally{await s.close();}
}catch(e){record('A4-PROVIDER-005','fail',{error:String(e)},'Synthetic provider save fixture did not satisfy the route contract');}


try {
  // Original indexer router (POST and GET; the rest was removed) with in-memory dependencies.
  // No proxyFetch or caps call is allowed to reach an external host.
  const { createIndexerRoutes } = await src('routes/indexers.js');
  let indexers=[];
  const calls={add:0,network:0};
  const deps={
    getIndexers:()=>indexers,
    addIndexer:i=>{calls.add++;if(indexers.some(x=>x.name===i.name))throw Error('duplicate');const v={...i,enabled:true};indexers.push(v);return v;},
    fetchIndexerCaps:async()=>{calls.network++;throw Error('network fixture forbidden');},
    proxyFetch:async()=>{calls.network++;throw Error('network fixture forbidden');}
  };
  const app=express();app.use(express.json({limit:'2mb'}));
  app.use('/api/indexers',authMw.requireAuth,createIndexerRoutes(deps));
  const s=await serve(app);
  try {
    const req=(method,p,body)=>request(s.port,'/api/indexers'+p,body===undefined?
      {method,headers:{Authorization:'Bearer '+jwt}}:jsonReq(method,body,jwt));
    assert.equal((await request(s.port,'/api/indexers')).status,401);
    assert.equal((await req('POST','/',{name:'Incomplete'})).status,400);
    const a=await req('POST','/',{name:'A4-A',url:'http://127.0.0.1:9998',apiKey:'synthetic-a'});
    assert.equal(a.status,201);assert.equal(a.json.url,'http://127.0.0.1:9998/api');
    assert.equal((await req('POST','/',{name:'A4-A',url:'http://127.0.0.1:9998/api',apiKey:'synthetic-a'})).status,400);
    assert.equal((await req('POST','/',{name:'BadTimeout',url:'http://127.0.0.1:9997',apiKey:'test',timeout:46})).status,400);
    assert.deepEqual((await req('GET','/')).json.map(x=>x.name),['A4-A']);
    assert.equal(calls.network,0);
    record('A4-INDEXER-CRUD-006','pass',{...calls,remaining:indexers.length,normalizedURL:a.json.url,authWithoutJWT:401},
      'Original compiled indexer router; all injected storage synthetic and no search/network calls');
  } finally {await s.close();}
} catch(e) {record('A4-INDEXER-CRUD-006','fail',{error:String(e)},'Original indexer router fixture failed');}

fs.writeFileSync(process.env.A4_RESULTS,JSON.stringify(report,null,2)+'\n',{mode:0o600});
console.log('A4 SYNTHETIC SUMMARY',JSON.stringify({passed:report.cases.filter(x=>x.status==='pass').length,failed:failures}));
process.exit(failures ? 1 : 0);
