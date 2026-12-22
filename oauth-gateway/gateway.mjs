import express from 'express';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { authorizationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/authorize.js';
import { tokenHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/token.js';
import { clientRegistrationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/register.js';
import { revocationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/revoke.js';
import { PeterOAuth, SCOPES } from './provider.mjs';

// The upstream profile is the source of truth. This extra allow-list is deliberately
// narrower than an operator credential and fails closed on unknown tools.
export const ALLOWED = new Set([
  'capacidades_ingesta','buscar_fuente','listar_fuentes_vencidas','resumen_fuentes',
  'registrar_fuente','buscar_recinto','registrar_recinto','preparar_admision',
  'admitir_candidato','consultar_recibo_admision','subir_imagen',
  'guardar_candidato','buscar_duplicados_global','listar_zonas','buscar_eventos_publicos','marcar_revisada',
  'subir_imagen_fragmentada','guardar_imagen'
]);
const REQUIRED=['capacidades_ingesta','preparar_admision','admitir_candidato','consultar_recibo_admision'];
const IMAGE_TOOLS=new Set(['subir_imagen','subir_imagen_fragmentada','guardar_imagen']);
const noStore = {'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
const err = (res,status,error)=>res.status(status).set(noStore).json({error});
const rpcError = (res,id,message)=>res.status(200).set(noStore).json({jsonrpc:'2.0',id:id??null,error:{code:-32602,message}});
const maxBytes=11_000_000;
const validRpc=p=>p&&typeof p==='object'&&!Array.isArray(p)&&p.jsonrpc==='2.0'&&typeof p.method==='string'&&
  (p.id===undefined||typeof p.id==='string'&&p.id.length<=256||typeof p.id==='number')&&
  (!p.params||typeof p.params==='object'&&!Array.isArray(p.params));

function configCheck({issuer,resource,upstreamUrl,redirectUri}) {
  const i=new URL(issuer),r=new URL(resource),u=new URL(upstreamUrl),d=new URL(redirectUri);
  if(i.protocol!=='https:'||i.search||i.hash||i.username||i.password||issuer.endsWith('/')||
      r.href!==issuer+'/mcp'||d.protocol!=='https:'||d.origin!=='https://chatgpt.com'||
      !/^\/connector_platform_oauth_redirect$|^\/connector\/oauth\/[A-Za-z0-9_-]+$/.test(d.pathname)||d.search||d.hash||d.username||d.password)
    throw Error('Invalid public OAuth configuration');
  if(u.protocol!=='http:'||u.hostname!=='127.0.0.1'||!u.port||u.pathname!=='/mcp'||u.search||u.hash||u.username||u.password)
    throw Error('Upstream must be the local MCP listener');
}
export function createGateway(config) {
  configCheck(config);
  const {issuer,resource,upstreamUrl,redirectUri,tokenFile,dbPath,activationHashFile,now}=config;
  const prefix=new URL(issuer).pathname;
  const origin=new URL(issuer).origin;
  const resourceMeta=origin+'/.well-known/oauth-protected-resource'+new URL(resource).pathname;
  const authMeta=origin+'/.well-known/oauth-authorization-server'+prefix;
  const provider=new PeterOAuth({dbPath,issuer,resource,redirectUri,activationHashFile,now});
  const app=express(); app.disable('x-powered-by');
  app.set('trust proxy',false); // do not trust unverified forwarding headers
  app.use((req,res,next)=>{res.set(noStore);next()});
  const upstreamToken=readFileSync(tokenFile,'utf8').trim();
  if(!/^[a-f0-9]{64}$/.test(upstreamToken))throw Error('Invalid upstream credential');
  async function forward(body,protocolVersion) {
    const headers={'authorization':'Bearer '+upstreamToken,'content-type':'application/json','accept':'application/json, text/event-stream'};
    if(typeof protocolVersion==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(protocolVersion))headers['MCP-Protocol-Version']=protocolVersion;
    return fetch(upstreamUrl,{method:'POST',headers,body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(60000)});
  }
  async function readRpc(response) {
    if(!response.ok||!response.headers.get('content-type')?.includes('application/json'))throw Error('Unexpected upstream response');
    return await response.json();
  }
  let verifiedUntil=0, probeInProgress;
  async function verifyUpstream(force=false) {
    if(!force&&verifiedUntil>Date.now())return;
    if(probeInProgress)return probeInProgress;
    probeInProgress=(async()=>{
      verifiedUntil=0;
      const list=await readRpc(await forward({jsonrpc:'2.0',id:'profile-list',method:'tools/list',params:{}}));
      const names=list?.result?.tools?.map(t=>t.name);
      if(!Array.isArray(names)||list.result.nextCursor||REQUIRED.some(n=>!names.includes(n))||names.some(n=>!ALLOWED.has(n)))throw Error('Upstream tools do not match limited ingestion');
      const cap=await readRpc(await forward({jsonrpc:'2.0',id:'profile-check',method:'tools/call',params:{name:'capacidades_ingesta',arguments:{}}}));
      const c=cap?.result?.structuredContent?.result; // production contract verified by the Twin setup script
      if(cap?.result?.isError||c?.agente!=='sources-peter'||c?.perfil!=='ingesta_eventos'||c?.alcance!=='recintos_publicos'||c?.duplicados!=='preparar_admision')
        throw Error('Upstream identity is not sources-peter/ingesta_eventos');
      verifiedUntil=Date.now()+60_000; // only capability and tool metadata; no catalogue scans
    })();
    try{await probeInProgress}finally{probeInProgress=undefined}
  }
  // Resource-specific well-known routes. These paths do not collide with the old MCP.
  app.get(new URL(resourceMeta).pathname,(_req,res)=>res.json({resource,authorization_servers:[issuer],scopes_supported:SCOPES,bearer_methods_supported:['header'],resource_name:'AMALia Events · Peter'}));
  app.get(new URL(authMeta).pathname,(_req,res)=>res.json({
    issuer,authorization_response_iss_parameter_supported:true,
    authorization_endpoint:issuer+'/authorize',token_endpoint:issuer+'/token',
    registration_endpoint:issuer+'/register',revocation_endpoint:issuer+'/revoke',
    token_endpoint_auth_methods_supported:['none'],revocation_endpoint_auth_methods_supported:['none'],
    response_types_supported:['code'],grant_types_supported:['authorization_code','refresh_token'],
    code_challenge_methods_supported:['S256'],scopes_supported:SCOPES
  }));
  // RFC 9207 issuer is appended on SDK authorization error redirects too.
  app.use(prefix+'/authorize',(req,res,next)=>{
    const original=res.redirect.bind(res);
    res.redirect=(...args)=>{
      const status=args.length===2?args[0]:302;
      const dest=args.length===2?args[1]:args[0];
      try{
        const out=new URL(dest);
        const base=new URL(redirectUri);
        if(out.origin!==base.origin||out.pathname!==base.pathname||out.username||out.password||out.hash)
          return err(res,400,'invalid_redirect');
        out.searchParams.set('iss',issuer);return original(status,out.href);
      }catch{return err(res,400,'invalid_redirect')}
    };
    next();
  },authorizationHandler({provider}));
  app.use(prefix+'/register',clientRegistrationHandler({clientsStore:provider.clientsStore}));
  app.use(prefix+'/token',tokenHandler({provider}));
  app.use(prefix+'/revoke',revocationHandler({provider}));
  // A random hidden authorization-flow handle plus single-use secret protects consent.
  // Limit attempts globally as the gateway is a single-principal sidecar, even behind proxy.
  let attemptWindow=0,attemptCount=0;
  app.post(prefix+'/consent',express.urlencoded({extended:false,limit:'4kb',inflate:false}),async(req,res)=>{
    const current=Date.now();
    if(current-attemptWindow>=60000){attemptWindow=current;attemptCount=0}
    if(++attemptCount>10)return err(res,429,'too_many_attempts');
    // The authorization page uses Referrer-Policy: no-referrer; browser form
    // submissions can therefore serialize Origin as "null". This exception
    // is consent-only: no cookies or ambient credentials are used. The
    // unguessable expiring flow and one-use activation secret remain mandatory
    // for a grant, and the callback/resource/PKCE are still bound server-side.
    // Do not allow this origin on MCP, and do not emit CORS headers here.
    if(req.headers.origin&&req.headers.origin!==origin&&req.headers.origin!=='null')return err(res,403,'origin_forbidden');
    try{
      if(req.body?.decision==='allow')await verifyUpstream(); // no grant if upstream identity unverified
      const dest=provider.consent(req.body?.flow,req.body?.activation,req.body?.decision);
      res.set('Referrer-Policy','no-referrer').redirect(303,dest);
    }catch{return err(res,400,'activation_not_confirmed')}
  });
  app.get(prefix+'/health',async(_req,res)=>{
    try{await verifyUpstream();res.json({ok:true,service:'amalia-events-oauth-gateway',profile:'ingesta_eventos'});}
    catch{err(res,503,'upstream_profile_unconfirmed')}
  });
  // ChatGPT sends its Origin on MCP calls. Accept only the exact official
  // origin; this does not authenticate a caller, so Bearer verification remains
  // mandatory on all actual MCP requests. Never forward Origin upstream.
  const allowedMcpOrigin='https://chatgpt.com';
  app.options(prefix+'/mcp',(req,res)=>{
    if(req.headers.origin!==allowedMcpOrigin)return err(res,403,'origin_forbidden');
    res.set({'Access-Control-Allow-Origin':allowedMcpOrigin,'Vary':'Origin',
      'Access-Control-Allow-Methods':'POST, OPTIONS',
      'Access-Control-Allow-Headers':'Authorization, Content-Type, MCP-Protocol-Version',
      'Access-Control-Max-Age':'300'}).status(204).end();
  });
  const auth=async(req,res,next)=>{
    const requestOrigin=req.headers.origin;
    if(requestOrigin&&requestOrigin!==allowedMcpOrigin)return err(res,403,'origin_forbidden');
    if(requestOrigin===allowedMcpOrigin)res.set({'Access-Control-Allow-Origin':allowedMcpOrigin,
      'Vary':'Origin','Access-Control-Expose-Headers':'WWW-Authenticate, MCP-Protocol-Version'});
    const header=req.headers.authorization;
    const token=typeof header==='string'?/^Bearer ([A-Za-z0-9_-]{43})$/.exec(header)?.[1]:undefined;
    try{await provider.verifyAccessToken(token);next()}
    catch{res.set('WWW-Authenticate',`Bearer resource_metadata="${resourceMeta}", scope="events:ingest"`);return err(res,401,'invalid_token')}
  };
  app.all(prefix+'/mcp',auth,(req,res,next)=>{
    if(req.method!=='POST'){res.set('Allow','POST');return err(res,405,'method_not_allowed')}
    next();
  },express.json({limit:maxBytes,inflate:false}),async(req,res)=>{
    const p=req.body;
    if(!validRpc(p))return rpcError(res,null,'invalid_request');
    if(!['initialize','notifications/initialized','ping','tools/list','tools/call'].includes(p.method))
      return rpcError(res,p.id,'method_not_allowed');
    if(p.method==='tools/call'&&!ALLOWED.has(p.params?.name))return rpcError(res,p.id,'tool_not_allowed');
    if(p.method==='tools/list'&&p.params?.cursor)return rpcError(res,p.id,'pagination_not_supported');
    if(Buffer.byteLength(JSON.stringify(p))>65536&&!(p.method==='tools/call'&&IMAGE_TOOLS.has(p.params?.name)))return err(res,413,'request_too_large');
    try{
      await verifyUpstream();
      const ret=await forward(p,req.header('MCP-Protocol-Version'));
      if(ret.status===202||ret.status===204)return res.status(ret.status).end();
      // This gateway is compatible with the existing stateless JSON-response MCP.
      // Refuse unknown/SSE conditions instead of relaying unfiltered tool metadata.
      const body=await readRpc(ret);
      if(p.method==='tools/list'){
        if(!Array.isArray(body?.result?.tools)||body.result.nextCursor||body.result.tools.some(t=>!ALLOWED.has(t.name))){
          verifiedUntil=0;return err(res,503,'upstream_profile_unconfirmed')
        }
      }
      return res.status(200).json(body);
    }catch{return err(res,502,'upstream_unavailable')}
  });
  app.use((_req,res)=>err(res,404,'not_found'));
  app.use((error,_req,res,_next)=>{if(!res.headersSent)err(res,error?.status===413?413:400,'request_failed')});
  return {app,provider,verifyUpstream};
}
export function configFromEnv(env=process.env) {
  const config={issuer:env.OAUTH_ISSUER,resource:env.OAUTH_RESOURCE,upstreamUrl:env.OAUTH_UPSTREAM,redirectUri:env.OAUTH_REDIRECT_URI,tokenFile:env.OAUTH_UPSTREAM_TOKEN_FILE,dbPath:env.OAUTH_DB,activationHashFile:env.OAUTH_ACTIVATION_HASH_FILE};
  if(Object.values(config).some(x=>!x))throw Error('OAuth configuration incomplete');
  return config;
}
if(import.meta.url===pathToFileURL(process.argv[1]??'').href) {
  process.umask(0o077);
  try{
    const {app}=createGateway(configFromEnv());
    const port=Number(process.env.PORT??3121);
    if(!Number.isInteger(port)||port<1024||port>65535)throw Error('Invalid port');
    const server=app.listen(port,'127.0.0.1',()=>console.log('AMALia OAuth gateway ready (loopback only)'));
    server.requestTimeout=90000;server.headersTimeout=10000;
  }catch{console.error('OAuth gateway configuration invalid');process.exitCode=1}
}
