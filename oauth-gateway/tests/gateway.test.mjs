import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync,writeFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash,randomBytes } from 'node:crypto';
import { createGateway } from '../gateway.mjs';
import { hash, PeterOAuth } from '../provider.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const publicIssuer='https://rebeldia-core.ddns.net/amalia-events-oauth';
const resource=publicIssuer+'/mcp';
const prefix='/amalia-events-oauth';
const callback='https://chatgpt.com/connector_platform_oauth_redirect';
const names=['capacidades_ingesta','buscar_fuente','registrar_fuente','buscar_recinto','registrar_recinto','preparar_admision','admitir_candidato','consultar_recibo_admision','subir_imagen','guardar_candidato'];
async function listen(server){await new Promise(r=>server.listen(0,'127.0.0.1',r));return 'http://127.0.0.1:'+server.address().port}
async function fixture(t,{wrongIdentity=false,broad=false}={}){
  const dir=mkdtempSync(join(tmpdir(),'amalia-t394-'));
  const upstreamToken=randomBytes(32).toString('hex'),activation=randomBytes(32).toString('hex');
  const tokenFile=join(dir,'upstream'),activationHashFile=join(dir,'activation.hash');
  writeFileSync(tokenFile,upstreamToken,{mode:0o400});writeFileSync(activationHashFile,hash(activation),{mode:0o400});
  const received=[];let tick=2000000000;
  const upstream=createServer(async(req,res)=>{
    assert.equal(req.url,'/mcp');
    if(req.headers.authorization!=='Bearer '+upstreamToken){res.writeHead(401).end();return}
    const p=JSON.parse(await Array.fromAsync(req).then(x=>Buffer.concat(x).toString()));
    received.push(p);
    let result={};
    if(p.method==='tools/list')result={tools:[...names,...(broad?['retirar_evento']:[])].map(name=>({name,inputSchema:{type:'object'}}))};
    else if(p.method==='tools/call'&&p.params.name==='capacidades_ingesta')result={structuredContent:{result:{agente:wrongIdentity?'sources-twin':'sources-peter',perfil:'ingesta_eventos',alcance:'recintos_publicos',duplicados:'preparar_admision'}}};
    else if(p.method==='initialize')result={protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'fake-amalia',version:'0'}};
    else if(p.method==='notifications/initialized'){res.writeHead(202).end();return}
    else if(p.method==='tools/call')result={structuredContent:{result:{synthetic:true}}};
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id:p.id,result}));
  });
  const upstreamBase=await listen(upstream);
  const {app,provider}=createGateway({issuer:publicIssuer,resource,redirectUri:callback,upstreamUrl:upstreamBase+'/mcp',dbPath:join(dir,'oauth.db'),tokenFile,activationHashFile,now:()=>tick});
  const server=createServer(app),base=await listen(server);
  t.after(async()=>{server.closeAllConnections();upstream.closeAllConnections();await Promise.all([new Promise(r=>server.close(r)),new Promise(r=>upstream.close(r))]);provider.db.close();rmSync(dir,{recursive:true,force:true})});
  const req=(path,opts={})=>fetch(base+path,{redirect:'manual',...opts});
  const form=(path,body,headers={})=>req(path,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded',...headers},body:new URLSearchParams(body)});
  const json=(path,body,headers={})=>req(path,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)});
  async function register(redirect=callback){
    return json(prefix+'/register',{redirect_uris:[redirect],token_endpoint_auth_method:'none',grant_types:['authorization_code','refresh_token'],response_types:['code'],client_name:'Synthetic test'});
  }
  async function begin(client,override={}){
    const verifier=randomBytes(32).toString('base64url');
    const challenge=createHash('sha256').update(verifier).digest('base64url');
    const url=prefix+'/authorize?'+new URLSearchParams({client_id:client,redirect_uri:callback,response_type:'code',code_challenge:challenge,code_challenge_method:'S256',scope:'events:ingest offline_access',state:'synthetic_state',resource,...override});
    const r=await req(url);
    const html=await r.text();
    return {r,html,flow:/name="flow" value="([^"]+)"/.exec(html)?.[1],verifier}
  }
  async function approve(flow,options={},headers={}) {
    return form(prefix+'/consent',{flow,activation,decision:'allow',...options},headers);
  }
  async function exchange(client,code,verifier,override={}) {
    return form(prefix+'/token',{grant_type:'authorization_code',client_id:client,code,code_verifier:verifier,redirect_uri:callback,resource,...override})
  }
  async function refresh(client,rt,override={}){
    return form(prefix+'/token',{grant_type:'refresh_token',client_id:client,refresh_token:rt,resource,...override})
  }
  const mcp=(token,method,params={})=>json(prefix+'/mcp',{jsonrpc:'2.0',id:1,method,params},token?{authorization:'Bearer '+token}:{});
  async function authorize(){
    const reg=await register();assert.equal(reg.status,201);const client=(await reg.json()).client_id;
    const start=await begin(client); assert.equal(start.r.status,200);assert.ok(start.flow);
    const consent=await approve(start.flow);assert.equal(consent.status,303);
    const redirect=new URL(consent.headers.get('location'));assert.equal(redirect.searchParams.get('iss'),publicIssuer);
    assert.equal(redirect.searchParams.get('state'),'synthetic_state');
    const code=redirect.searchParams.get('code');assert.ok(code);
    const ex=await exchange(client,code,start.verifier);assert.equal(ex.status,200);
    return {client,code,verifier:start.verifier,tokens:await ex.json()};
  }
  return {base,req,register,begin,approve,exchange,refresh,mcp,form,authorize,received,provider,providerConfig:{issuer:publicIssuer,resource,redirectUri:callback,dbPath:join(dir,'oauth.db'),activationHashFile,now:()=>tick},setTime:n=>tick=n};
}
test('metadata, DCR, consent, PKCE, replay, audience and limited MCP',async t=>{
  const f=await fixture(t);
  const unauth=await f.mcp(null,'tools/list');assert.equal(unauth.status,401);assert.match(unauth.headers.get('www-authenticate'),/oauth-protected-resource\/amalia-events-oauth\/mcp/);
  const rm=await (await f.req('/.well-known/oauth-protected-resource'+prefix+'/mcp')).json();assert.deepEqual(rm.authorization_servers,[publicIssuer]);assert.equal(rm.resource,resource);
  const as=await (await f.req('/.well-known/oauth-authorization-server'+prefix)).json();assert.equal(as.issuer,publicIssuer);assert.deepEqual(as.code_challenge_methods_supported,['S256']);assert.equal(as.authorization_response_iss_parameter_supported,true);
  assert.equal((await f.register('https://evil.example/redirect')).status,400);
  const reg=await f.register();assert.equal(reg.status,201);const client=(await reg.json()).client_id;
  const wrongAudience=await f.begin(client,{resource:'https://other.example/mcp'});assert.equal(wrongAudience.r.status,302);assert.equal(new URL(wrongAudience.r.headers.get('location')).searchParams.get('iss'),publicIssuer);
  const wrongScope=await f.begin(client,{scope:'events:delete'});assert.equal(wrongScope.r.status,302);
  const start=await f.begin(client);assert.equal(start.r.status,200);assert.ok(start.flow);
  assert.equal((await f.approve(start.flow,{activation:'bad'})).status,400);
  const ok=await f.approve(start.flow);assert.equal(ok.status,303);
  const redirect=new URL(ok.headers.get('location'));const code=redirect.searchParams.get('code');
  assert.equal(redirect.searchParams.get('iss'),publicIssuer);assert.equal(redirect.searchParams.get('state'),'synthetic_state');
  const badPkce=await f.exchange(client,code,randomBytes(32).toString('base64url'));assert.equal(badPkce.status,400);
  assert.equal((await f.exchange(client,code,start.verifier,{resource:'https://other.example/mcp'})).status,400);
  const good=await f.exchange(client,code,start.verifier);assert.equal(good.status,200);const tok=await good.json();assert.ok(tok.access_token);assert.ok(tok.refresh_token);
  assert.equal((await f.exchange(client,code,start.verifier)).status,400);
  const init=await f.mcp(tok.access_token,'initialize',{});assert.equal(init.status,200);assert.equal((await init.json()).result.serverInfo.name,'fake-amalia');
  const list=await f.mcp(tok.access_token,'tools/list');assert.equal(list.status,200);assert.equal((await list.json()).result.tools.length,names.length);
  const denied=await f.mcp(tok.access_token,'tools/call',{name:'retirar_evento',arguments:{}});assert.equal((await denied.json()).error.message,'tool_not_allowed');
  assert.equal(f.received.some(r=>r.params?.name==='retirar_evento'),false);
  // Only a synthetic candidate/preparation is executed in this mock, never Firestore.
  const allowed=await f.mcp(tok.access_token,'tools/call',{name:'preparar_admision',arguments:{test:true}});assert.equal((await allowed.json()).result.structuredContent.result.synthetic,true);
  const another=await f.begin(client);assert.equal((await f.approve(another.flow)).status,400); // activation is single use
  assert.equal(f.provider.get('SELECT count(*) AS n FROM grants').n,1);
});
test('refresh rotation, cross-client binding, expiration, revocation and reuse detection',async t=>{
  const f=await fixture(t);const {client,tokens}=await f.authorize();
  const second=await f.register();const another=(await second.json()).client_id;
  assert.equal((await f.refresh(another,tokens.refresh_token)).status,400);
  assert.equal((await f.refresh(client,tokens.refresh_token,{resource:'https://other.example/mcp'})).status,400);
  assert.equal((await f.refresh(client,tokens.refresh_token,{scope:'events:delete'})).status,400);
  f.setTime(2000003601);
  assert.equal((await f.mcp(tokens.access_token,'tools/list')).status,401);
  const renewed=await f.refresh(client,tokens.refresh_token);assert.equal(renewed.status,200);const newTokens=await renewed.json();
  assert.equal((await f.mcp(newTokens.access_token,'tools/list')).status,200);
  assert.equal((await f.refresh(client,tokens.refresh_token)).status,400);
  assert.equal((await f.mcp(newTokens.access_token,'tools/list')).status,401);
});
test('explicit revocation and user denial',async t=>{
  const f=await fixture(t);const {client,tokens}=await f.authorize();
  const r=await f.form(prefix+'/revoke',{client_id:client,token:tokens.refresh_token});assert.equal(r.status,200);
  assert.equal((await f.mcp(tokens.access_token,'tools/list')).status,401);
  assert.equal((await f.refresh(client,tokens.refresh_token)).status,400);
  const begin=await f.begin(client);const denied=await f.approve(begin.flow,{decision:'deny',activation:''});
  const target=new URL(denied.headers.get('location'));assert.equal(target.searchParams.get('error'),'access_denied');assert.equal(target.searchParams.get('iss'),publicIssuer);
});
for(const config of [{wrongIdentity:true},{broad:true}])test('fail closed when profile is incorrect: '+JSON.stringify(config),async t=>{
  const f=await fixture(t,config);const reg=await f.register();const id=(await reg.json()).client_id;
  const begin=await f.begin(id);assert.equal((await f.approve(begin.flow)).status,400);
  assert.equal((await f.req(prefix+'/health')).status,503);
  assert.equal(f.provider.get('SELECT count(*) AS n FROM grants').n,0);
  assert.equal(f.received.some(x=>x.method==='tools/call'&&x.params?.name!=='capacidades_ingesta'),false);
});

test('real SDK streamable HTTP client against mock catalogue',async t=>{
  const f=await fixture(t);const {tokens}=await f.authorize();
  const client=new Client({name:'synthetic-peter',version:'1'});
  const transport=new StreamableHTTPClientTransport(new URL(f.base+prefix+'/mcp'),{requestInit:{headers:{Authorization:'Bearer '+tokens.access_token}}});
  await client.connect(transport);
  t.after(()=>client.close());
  const list=await client.listTools();assert.ok(list.tools.some(x=>x.name==='admitir_candidato'));
  const r=await client.callTool({name:'preparar_admision',arguments:{synthetic:true}});assert.equal(r.structuredContent.result.synthetic,true);
  assert.equal(f.received.some(x=>x.params?.name==='admitir_candidato'),false);
});
test('persistent opaque hashed credentials and grant expiration',async t=>{
  const f=await fixture(t);const {client,tokens}=await f.authorize();
  const other=new PeterOAuth(f.providerConfig);
  try{
    assert.equal((await other.verifyAccessToken(tokens.access_token)).clientId,client);
    assert.equal(other.get('SELECT h FROM tokens WHERE h=?',tokens.access_token),undefined);
    assert.ok(other.get('SELECT h FROM tokens WHERE h=?',hash(tokens.access_token)));
    f.setTime(2000000000+91*86400);
    await assert.rejects(()=>other.verifyAccessToken(tokens.access_token));
    await assert.rejects(()=>other.exchangeRefreshToken({client_id:client},tokens.refresh_token,undefined,new URL(resource)));
  }finally{other.db.close()}
});

test('ChatGPT Origin allowed only with OAuth; other origins denied',async t=>{
  const f=await fixture(t);const {tokens}=await f.authorize();
  const request=(origin,token)=>f.req(prefix+'/mcp',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list',params:{}})});
  assert.equal((await request('https://chatgpt.com',null)).status,401);
  const allowed=await request('https://chatgpt.com',tokens.access_token);assert.equal(allowed.status,200);assert.equal(allowed.headers.get('access-control-allow-origin'),'https://chatgpt.com');
  assert.equal((await request('https://evil.example',tokens.access_token)).status,403);
  assert.equal((await request('null',tokens.access_token)).status,403);
  const preflight=await f.req(prefix+'/mcp',{method:'OPTIONS',headers:{Origin:'https://chatgpt.com','Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'authorization,content-type'}});assert.equal(preflight.status,204);assert.equal(preflight.headers.get('access-control-allow-origin'),'https://chatgpt.com');
  assert.equal((await f.req(prefix+'/mcp',{method:'OPTIONS',headers:{Origin:'https://evil.example'}})).status,403);
});

test('opaque browser Origin on consent retains all authorization checks',async t=>{
  const f=await fixture(t);const reg=await f.register();const client=(await reg.json()).client_id;
  const start=await f.begin(client);assert.equal(start.r.status,200);assert.ok(start.flow);
  assert.equal(start.r.headers.get('content-security-policy'),`default-src 'none'; form-action 'self' ${callback}; base-uri 'none'; frame-ancestors 'none'; style-src 'unsafe-inline'`);
  assert.equal(start.r.headers.get('referrer-policy'),'no-referrer');
  const post=(origin,flow,activation)=>f.form(prefix+'/consent',{flow,activation,decision:'allow'},{Origin:origin});
  assert.equal((await post('null','invalid','bad')).status,400);
  const attempt=await f.form(prefix+'/consent',{flow:start.flow,activation:'bad',decision:'allow'},{Origin:'null'});
  assert.equal(attempt.status,400);assert.equal(f.provider.get('SELECT count(*) AS n FROM grants').n,0);
  // A correct flow/secret still cannot be used from an explicitly foreign origin.
  assert.equal((await f.approve(start.flow,{}, {Origin:'https://evil.example'})).status,403);
  const approved=await f.approve(start.flow,{}, {Origin:'null'});assert.equal(approved.status,303);
  assert.equal(approved.headers.get('access-control-allow-origin'),null);
  const target=new URL(approved.headers.get('location'));assert.equal(target.searchParams.get('iss'),publicIssuer);
  const code=target.searchParams.get('code');assert.ok(code);
  assert.equal((await f.approve(start.flow,{}, {Origin:'null'})).status,400);
  const another=await f.begin(client);
  assert.equal((await f.approve(another.flow,{}, {Origin:'null'})).status,400);
  assert.equal((await f.exchange(client,code,randomBytes(32).toString('base64url'))).status,400);
  const ex=await f.exchange(client,code,start.verifier);assert.equal(ex.status,200);const tok=await ex.json();
  assert.equal((await f.mcp(tok.access_token,'tools/list')).status,200);
});
