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
/** A fake Yamata Reactor on a private socket of its own, made the app's Backend: `handle` answers each call. */
async function reactorOnSocket(handle) {
  const { createKaijuBackend, setKaijuBackendForTests } = await src('backends/index.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a4-reactor-')), socketPath = path.join(dir, 'control.sock');
  const server = http.createServer(handle);
  await new Promise(resolve => server.listen(socketPath, resolve));
  setKaijuBackendForTests(createKaijuBackend({ socketPath }));
  return { async close() {
    setKaijuBackendForTests(null);
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  } };
}
const auth = await src('auth/auth.js');
const authMw = await src('auth/authMiddleware.js');
const { anyWebsite } = await src('anyWebsite.js');
const { createAuthRoutes } = await src('routes/auth.js');
const { config, updateSettings } = await src('config/index.js');
const { configData, CONFIG_FILE } = await src('config/schema.js');
let jwt, manifestKey;

try {
  const app = express();
  app.use(express.json({ limit:'5mb' }), anyWebsite);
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
  const { addonRouter } = await src('addon/addonRouter.js');
  const router=addonRouter({
    manifest: () => ({ id:'org.codenamekaiju.a4.fixture', name:'A4 Synthetic', a4CustomManifest:true }),
    streams: async () => ({ streams:[] }),
  });
  const app=express();
  app.use('/stremio/:manifestKey',anyWebsite,authMw.validateManifestKey,router);
  app.use('/:manifestKey',anyWebsite,authMw.validateManifestKey,router);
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
    record('A4-SDK-002','pass',{...values,invalidKey:404},'Actual add-on router (addonRouter) under app-equivalent mount ordering; synthetic stream list (not real addon)');
  } finally { await s.close(); }
} catch(e) { record('A4-SDK-002','fail',{error:String(e)},'Add-on routing fixture failed, or manifest key setup unavailable'); }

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

// The Usenet page's Save and test: the Yamata Reactor tries the login, asked over its private socket. A fake Reactor
// answers, so no NNTP server or real account is contacted.
try {
  const {createUsenetProviderRoutes}=await src('routes/usenetProvider.js');
  const {testUsenetLogin}=await src('health/usenetLoginTest.js');
  const asked=[];
  const fake=await reactorOnSocket(async(req,res)=>{
    const chunks=[];for await(const c of req)chunks.push(c);
    const json=(status,x)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(x));};
    if(req.method!=='POST'||req.url!=='/v1/login-test')return json(404,{error:'no such call'});
    const login=JSON.parse(Buffer.concat(chunks).toString());asked.push(login);
    if(login.password==='synthetic-pass')return json(200,{ok:true});
    json(200,{ok:false,code:481,message:'The server rejected the login: 481 '+login.password+'.'});
  });
  const app=express();app.use(express.json());app.use('/api',authMw.requireAuth);
  const saved=[];
  app.use('/api/usenet',createUsenetProviderRoutes({
    getProviders:()=>[],addProvider:x=>{saved.push(x.host);return x;},updateProvider:(_,x)=>x,
    testLogin:testUsenetLogin,onProviderSaved:async()=>'',
    getVerifyTlsCertificates:()=>true,setVerifyTlsCertificates:()=>{}
  }));
  const s=await serve(app);
  try {
    const save=body=>request(s.port,'/api/usenet/provider',jsonReq('POST',body,jwt));
    const login={host:'127.0.0.1',port:119,useTLS:false,username:'synthetic-user',connections:20};
    const missing=await save({host:'',port:0});
    assert.equal(missing.status,400);
    assert.deepEqual(asked,[]);
    const wrong=await save({...login,password:'synthetic-wrong'});
    assert.equal(wrong.status,422);
    assert.ok(!JSON.stringify(wrong.json).includes('synthetic-wrong'),'the answer does not repeat the password');
    assert.deepEqual(saved,[],'a login that fails saves nothing');
    const ok=await save({...login,password:'synthetic-pass'});
    assert.equal(ok.status,200);
    assert.equal(ok.json?.ok,true);
    assert.deepEqual(saved,['127.0.0.1']);
    assert.deepEqual(asked.at(-1),{host:'127.0.0.1',port:119,tls:false,verifyTls:true,username:'synthetic-user',password:'synthetic-pass'});
    record('A4-LOGIN-TEST-008','pass',{missing:400,rejected:422,authenticated:200,asked:asked.length},
      'The Usenet page\'s Save and test over the Reactor\'s private socket; the login itself is the Reactor\'s, faked here');
  }finally{await s.close();await fake.close();}
}catch(e){record('A4-LOGIN-TEST-008','fail',{error:String(e)},'Save and test synthetic socket test');}

// The /v video route, pointed at the Yamata Reactor's private socket. A fake Reactor on that socket answers exact
// 200/206/416 and 404. Tests forwarding, 416 recovery and same-origin fallback.
try {
  assert.ok(manifestKey,'auth fixture required');
  const {createPlayStreamRoutes}=await src('routes/play.js');
  const body=Buffer.from('0123456789','ascii');
  const upstreamRanges=[];
  const biomes=new Set();
  const fake=await reactorOnSocket((req,res)=>{
    const url=new URL(req.url,'http://localhost');
    if(!url.pathname.startsWith('/v1/stream/')){res.writeHead(404);res.end();return;} // its notices: none here
    biomes.add(url.searchParams.get('biome'));
    const range=req.headers.range;
    upstreamRanges.push(range||'(none)');
    if(url.pathname==='/v1/stream/f-a4-missing'){
      res.writeHead(404,{'Content-Type':'application/json'});
      res.end(JSON.stringify({error:'no file of this id',reason:'unknown_file',isBadSource:false}));return;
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
  const deps={
    config,handleStream:async(_req,res)=>res.end(),
    getLatestVersions:()=>({chrome:'synthetic'})
  };
  const app=express();
  app.use('/stremio/:manifestKey/play',authMw.validateManifestKey,createPlayStreamRoutes(deps));
  const s=await serve(app);
  try{
    const endpoint='/stremio/'+manifestKey+'/play/v?path='+encodeURIComponent('f-a4-media');
    const full=await fetch('http://127.0.0.1:'+s.port+endpoint);
    assert.equal(full.status,200);assert.equal(await full.text(),'0123456789');
    const partial=await fetch('http://127.0.0.1:'+s.port+endpoint,{headers:{Range:'bytes=2-5'}});
    assert.equal(partial.status,206);
    assert.equal(partial.headers.get('content-range'),'bytes 2-5/10');
    assert.equal(await partial.text(),'2345');
    const recovered=await fetch('http://127.0.0.1:'+s.port+endpoint,{headers:{Range:'bytes=100-'}});
    assert.equal(recovered.status,200);assert.equal(await recovered.text(),'0123456789');
    assert.deepEqual(upstreamRanges.slice(0,4),['(none)','bytes=2-5','bytes=100-','(none)']);
    const missing='/stremio/'+manifestKey+'/play/v?path='+encodeURIComponent('f-a4-missing');
    const gone=await fetch('http://127.0.0.1:'+s.port+missing);
    assert.equal(gone.status,404);
    assert.deepEqual([...biomes],[manifestKey],'the Reactor is told whose player asks');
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
      'The video route: a 404 marks stale path and redirects to same-origin fallback with range reset');
    record('A4-RANGE-PROXY-012','pass',
      {full:200,partial:206,recovered416:200,missing:404,upstreamRequests:upstreamRanges.length},
      'The /v route over the Reactor\'s socket, byte-for-byte 200/206 and 416 recovery, a 404 of the Reactor without fallback; no actual 4K playback');
  }finally{await s.close();await fake.close();}
}catch(e){record('A4-RANGE-PROXY-012','fail',{error:String(e)},'The video route\'s Range fixture failed');}

// Original cache recovery markers, exercised with only disposable keys.
try {
  const cache=await src('play/streamCache.js');
  const video='f-a4-broken';
  assert.equal(cache.isVideoPathBroken(video),false);
  cache.markVideoPathBroken(video);
  assert.equal(cache.isVideoPathBroken(video),true);
  cache.clearVideoPathBroken(video);
  assert.equal(cache.isVideoPathBroken(video),false);
  record('A4-CACHE-015','pass',{brokenPathMarkClear:true},
    'Original broken-video-path cache marker state, no persisted stream/cache parity claimed');
}catch(e){record('A4-CACHE-015','fail',{error:String(e)},'Original cache marker fixture failed');}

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
  // No indexer fetch or caps call is allowed to reach an external host.
  const { createIndexerRoutes } = await src('routes/indexers.js');
  let indexers=[];
  const calls={add:0,network:0};
  const deps={
    getIndexers:()=>indexers,
    addIndexer:i=>{calls.add++;if(indexers.some(x=>x.name===i.name))throw Error('duplicate');const v={...i,enabled:true};indexers.push(v);return v;},
    fetchIndexerCaps:async()=>{calls.network++;throw Error('network fixture forbidden');},
    fetchFromIndexer:async()=>{calls.network++;throw Error('network fixture forbidden');}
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
    const b=await req('POST','/',{name:'LegacyTimeout',url:'http://127.0.0.1:9997',apiKey:'test',timeoutEnabled:false,timeout:46});
    assert.equal(b.status,201);assert.equal('timeout' in b.json,false);assert.equal('timeoutEnabled' in b.json,false);
    const list=(await req('GET','/')).json;
    assert.deepEqual(list.map(x=>x.name),['A4-A','LegacyTimeout']);
    assert.equal('timeout' in list[1],false);assert.equal('timeoutEnabled' in list[1],false);
    assert.equal(calls.network,0);
    record('A4-INDEXER-CRUD-006','pass',{...calls,remaining:indexers.length,normalizedURL:a.json.url,authWithoutJWT:401},
      'Original compiled indexer router; all injected storage synthetic and no search/network calls');
  } finally {await s.close();}
} catch(e) {record('A4-INDEXER-CRUD-006','fail',{error:String(e)},'Original indexer router fixture failed');}

fs.writeFileSync(process.env.A4_RESULTS,JSON.stringify(report,null,2)+'\n',{mode:0o600});
console.log('A4 SYNTHETIC SUMMARY',JSON.stringify({passed:report.cases.filter(x=>x.status==='pass').length,failed:failures}));
process.exit(failures ? 1 : 0);
