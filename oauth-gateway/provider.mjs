import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { InvalidGrantError, InvalidScopeError, InvalidRequestError, InvalidClientMetadataError } from '@modelcontextprotocol/sdk/server/auth/errors.js';

export const SCOPES = ['events:ingest', 'offline_access'];
const REQUIRED = SCOPES[0];
export const hash = value => createHash('sha256').update(value).digest('hex');
const random = () => randomBytes(32).toString('base64url');
const seconds = () => Math.floor(Date.now()/1000);
const validToken = x => typeof x === 'string' && /^[A-Za-z0-9_-]{43}$/.test(x);
const safeEqual = (a,b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a),Buffer.from(b));
const MAX_GRANT = 90 * 86400;
const ACCESS = 3600;
const REFRESH = 30 * 86400;
const esc = s => String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

export class PeterOAuth {
  constructor({ dbPath, issuer, resource, redirectUri, activationHashFile, now=seconds }) {
    this.issuer = issuer; this.resource = resource; this.redirectUri = redirectUri;
    this.activationHashFile = activationHashFile; this.now = now;
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS clients(id TEXT PRIMARY KEY, info TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pending(h TEXT PRIMARY KEY, client TEXT NOT NULL, state TEXT, scopes TEXT NOT NULL, challenge TEXT NOT NULL, redirect TEXT NOT NULL, resource TEXT NOT NULL, exp INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS used_activation(h TEXT PRIMARY KEY, used_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS codes(h TEXT PRIMARY KEY, client TEXT NOT NULL, scopes TEXT NOT NULL, challenge TEXT NOT NULL, redirect TEXT NOT NULL, resource TEXT NOT NULL, exp INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS grants(id TEXT PRIMARY KEY, client TEXT NOT NULL, resource TEXT NOT NULL, scopes TEXT NOT NULL, exp INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS tokens(h TEXT PRIMARY KEY, grant_id TEXT NOT NULL REFERENCES grants(id), typ TEXT NOT NULL, exp INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS tokens_grant ON tokens(grant_id);`);
    this.get = (sql,...args)=>this.db.prepare(sql).get(...args);
    this.run = (sql,...args)=>this.db.prepare(sql).run(...args);
    this.clientsStore = {
      getClient: async id => { if(typeof id!=='string'||id.length>100) return undefined; const row=this.get('SELECT info FROM clients WHERE id=?',id);return row?JSON.parse(row.info):undefined; },
      registerClient: async client => {
        if(client.token_endpoint_auth_method!=='none'||client.client_secret||
           !Array.isArray(client.redirect_uris)||client.redirect_uris.length!==1||client.redirect_uris[0]!==redirectUri||
           !client.grant_types?.includes('authorization_code')||client.grant_types.some(x=>!['authorization_code','refresh_token'].includes(x))||
           !client.response_types?.length||client.response_types.some(x=>x!=='code')) throw new InvalidClientMetadataError('Only the configured public PKCE client is allowed');
        if(this.get('SELECT count(*) AS n FROM clients').n>=100) throw new InvalidClientMetadataError('Registration limit reached');
        // Persist only fields used to authorize the client, not arbitrary supplied metadata.
        const info={client_id:client.client_id,client_id_issued_at:client.client_id_issued_at,redirect_uris:[redirectUri],token_endpoint_auth_method:'none',grant_types:['authorization_code','refresh_token'],response_types:['code']};
        this.run('INSERT INTO clients VALUES(?,?)',info.client_id,JSON.stringify(info));
        return info;
      }
    };
  }
  tx(f) { this.db.exec('BEGIN IMMEDIATE'); try { const r=f();this.db.exec('COMMIT');return r; } catch(e) { this.db.exec('ROLLBACK');throw e; } }
  sweep() {
    const n=this.now();
    this.run('DELETE FROM pending WHERE exp<=?',n);
    this.run('DELETE FROM codes WHERE exp<=?',n);
    // Keep used refresh token tombstones until grant expiry, to detect replay.
    this.run('DELETE FROM tokens WHERE grant_id IN (SELECT id FROM grants WHERE exp<=?)',n);
    this.run('DELETE FROM grants WHERE exp<=?',n);
  }
  validateScopes(scopes, defaultScopes=SCOPES) {
    const s=scopes?.length?Array.from(new Set(scopes)):defaultScopes;
    if(s.some(x=>!SCOPES.includes(x))||!s.includes(REQUIRED))
      throw new InvalidScopeError('Only event ingestion is allowed');
    return s;
  }
  requireResource(resource) {
    if (resource?.href!==this.resource) throw new InvalidRequestError('Resource must match the AMALia OAuth MCP endpoint');
  }
  async authorize(client, params, res) {
    this.requireResource(params.resource);
    const scopes=this.validateScopes(params.scopes);
    if (!/^[A-Za-z0-9_-]{43}$/.test(params.codeChallenge)||params.redirectUri!==this.redirectUri||
        (params.state?.length??0)>2048) throw new InvalidRequestError('Invalid authorization request');
    const flow=random();
    this.tx(()=>{this.sweep();if(this.get('SELECT count(*) AS n FROM pending').n>=100)throw new InvalidRequestError('Too many pending requests');
      this.run('INSERT INTO pending VALUES(?,?,?,?,?,?,?,?)',hash(flow),client.client_id,params.state??null,JSON.stringify(scopes),params.codeChallenge,params.redirectUri,this.resource,this.now()+600);
    });
    res.set({'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','Content-Security-Policy':`default-src 'none'; form-action 'self' ${this.redirectUri}; base-uri 'none'; frame-ancestors 'none'; style-src 'unsafe-inline'`});
    res.send(`<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>AMALia · Autorizar Peter</title><style>body{font:18px system-ui;max-width:640px;margin:50px auto;padding:24px;color:#21312e}input,button{font:inherit;padding:12px}button{background:#166a57;color:white;border:0;border-radius:8px}label{display:block;margin:20px 0}</style><h1>Conectar Peter con AMALia</h1><p>Permite buscar fuentes, comprobar duplicados y admitir eventos públicos. No permite retirar fichas, borrar, gestionar zonas ni editar otros agentes.</p><p>La autorización se vincula al acceso sources-peter. Usa el código de activación de un solo uso generado por el administrador en el servidor.</p><form method="post" action="${esc(new URL(this.issuer).pathname+'/consent')}"><input type="hidden" name="flow" value="${flow}"><label>Código de activación <input name="activation" type="password" maxlength="64" required autocomplete="off"></label><button name="decision" value="allow">Autorizar</button> <button formnovalidate name="decision" value="deny">Cancelar</button></form></html>`);
  }
  consent(flow,activation,decision) {
    if(!validToken(flow))throw new InvalidRequestError('Invalid request');
    return this.tx(()=>{
      const p=this.get('SELECT * FROM pending WHERE h=? AND exp>?',hash(flow),this.now());
      if(!p||p.redirect!==this.redirectUri||p.resource!==this.resource)throw new InvalidRequestError('Authorization request expired');
      const target=new URL(p.redirect);
      if(p.state)target.searchParams.set('state',p.state);
      target.searchParams.set('iss',this.issuer);
      if(decision==='deny'){this.run('DELETE FROM pending WHERE h=?',p.h);target.searchParams.set('error','access_denied');return target.href;}
      if(decision!=='allow'||!/^[a-f0-9]{64}$/.test(activation??''))throw new InvalidRequestError('Invalid activation code');
      const h=hash(activation);
      const configured=readFileSync(this.activationHashFile,'utf8').trim();
      if(!/^[a-f0-9]{64}$/.test(configured)||!safeEqual(h,configured)||this.get('SELECT h FROM used_activation WHERE h=?',h))
        throw new InvalidRequestError('Invalid or already used activation code');
      this.run('INSERT INTO used_activation VALUES(?,?)',h,this.now());
      this.run('DELETE FROM pending WHERE h=?',p.h);
      const code=random();
      this.run('INSERT INTO codes VALUES(?,?,?,?,?,?,?)',hash(code),p.client,p.scopes,p.challenge,p.redirect,p.resource,this.now()+180);
      target.searchParams.set('code',code);return target.href;
    });
  }
  async challengeForAuthorizationCode(client,code) {
    const c=validToken(code)?this.get('SELECT * FROM codes WHERE h=? AND client=? AND exp>?',hash(code),client.client_id,this.now()):null;
    if(!c)throw new InvalidGrantError('Invalid authorization code');
    return c.challenge;
  }
  issue(grant,scopes) {
    const at=random(), rt=random(), n=this.now();
    const ttl=Math.min(ACCESS,grant.exp-n);
    this.run('INSERT INTO tokens(h,grant_id,typ,exp,used) VALUES(?,?,?,?,0)',hash(at),grant.id,'access',n+ttl);
    // Refresh is issued even when a client omits offline_access, as allowed for OAuth;
    // all access remains bounded by the fixed grant expiration.
    this.run('INSERT INTO tokens(h,grant_id,typ,exp,used) VALUES(?,?,?,?,0)',hash(rt),grant.id,'refresh',Math.min(n+REFRESH,grant.exp));
    return {access_token:at,token_type:'Bearer',expires_in:ttl,refresh_token:rt,scope:scopes.join(' ')};
  }
  async exchangeAuthorizationCode(client,code,_verifier,redirectUri,resource) {
    this.requireResource(resource);
    return this.tx(()=>{
      const c=validToken(code)?this.get('SELECT * FROM codes WHERE h=? AND client=? AND exp>?',hash(code),client.client_id,this.now()):null;
      if(!c||c.redirect!==redirectUri||c.resource!==this.resource)throw new InvalidGrantError('Invalid authorization grant');
      // SDK tokenHandler validated PKCE. The atomic deletion below prevents a second exchange.
      this.run('DELETE FROM codes WHERE h=?',c.h);
      // One active authorization family for this single principal.
      this.run('UPDATE grants SET revoked=1 WHERE revoked=0');
      const grant={id:random(),exp:this.now()+MAX_GRANT};
      this.run('INSERT INTO grants(id,client,resource,scopes,exp,revoked) VALUES(?,?,?,?,?,0)',grant.id,client.client_id,this.resource,c.scopes,grant.exp);
      return this.issue(grant,JSON.parse(c.scopes));
    });
  }
  async exchangeRefreshToken(client,token,scopes,resource) {
    this.requireResource(resource);
    const result=this.tx(()=>{
      const t=validToken(token)?this.get('SELECT t.*,g.client,g.resource,g.scopes,g.exp AS grant_exp,g.revoked FROM tokens t JOIN grants g ON t.grant_id=g.id WHERE t.h=? AND t.typ=?',hash(token),'refresh'):null;
      if(!t||t.client!==client.client_id||t.resource!==this.resource||t.revoked||t.grant_exp<=this.now())return null;
      if(t.used){this.run('UPDATE grants SET revoked=1 WHERE id=?',t.grant_id);return null;}
      if(t.exp<=this.now())return null;
      const previous=JSON.parse(t.scopes);
      const next=this.validateScopes(scopes,previous);
      if(next.some(x=>!previous.includes(x)))throw new InvalidScopeError('Scope escalation is not allowed');
      this.run('UPDATE tokens SET used=1 WHERE grant_id=?',t.grant_id);
      this.run('UPDATE grants SET scopes=? WHERE id=?',JSON.stringify(next),t.grant_id);
      return this.issue({id:t.grant_id,exp:t.grant_exp},next);
    });
    if(!result)throw new InvalidGrantError('Invalid refresh grant');
    return result;
  }
  async verifyAccessToken(token) {
    const t=validToken(token)?this.get('SELECT t.*,g.client,g.resource,g.scopes,g.exp AS grant_exp,g.revoked FROM tokens t JOIN grants g ON t.grant_id=g.id WHERE t.h=? AND t.typ=?',hash(token),'access'):null;
    if(!t||t.used||t.revoked||t.exp<=this.now()||t.grant_exp<=this.now()||t.resource!==this.resource||!JSON.parse(t.scopes).includes(REQUIRED))
      throw new InvalidGrantError('Invalid access');
    return {token,clientId:t.client,scopes:JSON.parse(t.scopes),expiresAt:t.exp,resource:new URL(this.resource)};
  }
  async revokeToken(client, request) {
    const t=validToken(request.token)?this.get('SELECT t.grant_id,g.client FROM tokens t JOIN grants g ON t.grant_id=g.id WHERE t.h=?',hash(request.token)):null;
    if(t&&t.client===client.client_id)this.run('UPDATE grants SET revoked=1 WHERE id=?',t.grant_id);
  }
}
