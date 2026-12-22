#!/usr/bin/env python3
"""Add only sources-peter to the verified active reader registry. Never prints secrets."""
import argparse, fcntl, hashlib, json, os, re, secrets, stat, subprocess, tempfile
from pathlib import Path

KEY = 'sources-peter'
PROFILE = 'ingesta_eventos'
PATH = Path('/etc/amalia-events-mcp/agent-access/readers.json')
MOUNT = '/run/amalia-agent-access'
HEX = re.compile(r'[a-f0-9]{64}')
def require(ok, label):
    if not ok:
        raise ValueError(label)
def plan(rows, fingerprint, revoke=False):
    require(isinstance(rows,list) and len(rows)<=50 and HEX.fullmatch(fingerprint),'registro_o_huella_invalidos')
    ids=set(); hashes=set(); existing=None
    for row in rows:
        require(isinstance(row,dict),'fila_invalida')
        key=row.get('id');h=row.get('tokenHash');profile=row.get('profile')
        require(isinstance(key,str) and re.fullmatch(r'sources-[a-z][a-z0-9-]{0,31}',key) and isinstance(h,str) and HEX.fullmatch(h) and key not in ids and h not in hashes,'identidad_o_huella_invalida')
        ids.add(key);hashes.add(h)
        fields=set(row);b=row.get('businesses')
        require(fields=={'id','tokenHash'} or
                (fields=={'id','tokenHash','profile'} and profile in ('ingesta_eventos','public_ingest')) or
                (fields=={'id','tokenHash','profile','businesses'} and profile=='ingest' and isinstance(b,list)
                 and 1<=len(b)<=20 and all(isinstance(v,str) and re.fullmatch(r'[a-zA-Z0-9_-]{4,80}',v) for v in b) and len(set(b))==len(b)),
                'perfil_desconocido')
        if key==KEY: existing=row
    require(any(r.get('profile')==PROFILE and r['id']!=KEY for r in rows),'perfil_comun_no_confirmado')
    if existing is not None:
        require(existing.get('profile')==PROFILE and existing['tokenHash']==fingerprint,'peter_ya_existe_no_se_rota')
        return [r for r in rows if r['id']!=KEY] if revoke else rows
    if revoke:
        return rows
    require(fingerprint not in hashes and len(rows)<50,'huella_ya_usada_o_registro_lleno')
    return rows+[{'id':KEY,'profile':PROFILE,'tokenHash':fingerprint}]
def verify_registry():
    c=json.loads(subprocess.run(['docker','inspect','--type','container','amalia-events-mcp'],check=True,capture_output=True,timeout=10).stdout)[0]
    require(c['State']['Running'] and 'AMALIA_SOURCE_ACCESS_REGISTRY='+MOUNT+'/readers.json' in c['Config']['Env'],'registro_activo_no_confirmado')
    require(any(m['Source']==str(PATH.parent) and m['Destination']==MOUNT and not m['RW'] for m in c['Mounts']),'montaje_no_confirmado')
    require(PATH.parent.resolve()==PATH.parent and PATH.parent.stat().st_uid==0 and not (PATH.parent.stat().st_mode & 0o022),'directorio_no_seguro')
    subprocess.run(['docker','exec',c['Id'],'grep','-Fq',"'ingesta_eventos'",'/app/amalia-events/sources-reader.mjs'],check=True,capture_output=True,timeout=10)
def preflight():
    require(os.geteuid()==0,'requiere_root')
    verify_registry()
    s=PATH.lstat()
    require(stat.S_ISREG(s.st_mode) and stat.S_IMODE(s.st_mode)==0o640 and s.st_uid==0 and s.st_size<=65536,'permisos_registro_inesperados')
    # Validate that the exact registry format and a free identity allow an append.
    # A hypothetical random fingerprint never goes to disk or the output.
    plan(json.loads(PATH.read_text()),secrets.token_hex(32))
    print('REGISTRO_COMPATIBLE; IDENTIDAD_LIBRE; SIN_CAMBIOS')
def apply(tokenfile, revoke=False, check=False):
    require(os.geteuid()==0,'requiere_root')
    verify_registry()
    require(tokenfile.is_absolute() and tokenfile.is_file() and not tokenfile.is_symlink(),'fichero_de_clave_invalido')
    require(not (tokenfile.stat().st_mode & 0o077),'clave_no_privada')
    token=tokenfile.read_text().strip()
    require(HEX.fullmatch(token),'formato_clave_invalido')
    fingerprint=hashlib.sha256(token.encode()).hexdigest()
    with open('/run/lock/amalia-tablon-release.lock','a') as release:
        fcntl.flock(release,fcntl.LOCK_EX|fcntl.LOCK_NB)
        lock=Path(str(PATH)+'.lock'); fd=os.open(lock,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600);tmp=None
        try:
            s=PATH.lstat()
            require(stat.S_ISREG(s.st_mode) and stat.S_IMODE(s.st_mode)==0o640 and s.st_uid==0 and s.st_size<=65536,'permisos_registro_inesperados')
            old=json.loads(PATH.read_text());new=plan(old,fingerprint,revoke)
            if check:
                print('REGISTRO_VERIFICADO; SIN_CAMBIOS')
                return
            if old==new:
                print('PETER_YA_EN_ESTADO_SOLICITADO; SIN_CAMBIOS')
                return
            encoded=(json.dumps(new,indent=2)+'\n').encode()
            require(len(encoded)<=65536,'registro_supera_limite')
            with tempfile.NamedTemporaryFile(dir=PATH.parent,prefix='.peter-',delete=False) as f:
                tmp=Path(f.name);os.fchown(f.fileno(),s.st_uid,s.st_gid);os.fchmod(f.fileno(),0o640);f.write(encoded);f.flush();os.fsync(f.fileno())
            sig=lambda v:(v.st_dev,v.st_ino,v.st_size,v.st_mtime_ns,v.st_ctime_ns)
            require(sig(PATH.lstat())==sig(s),'registro_cambio_en_paralelo')
            os.replace(tmp,PATH)
            print(('PETER_REVOCADO' if revoke else 'PETER_REGISTRADO')+'; RESTO_INTACTO; SIN_REINICIO; SIN_FIRESTORE')
        finally:
            if tmp: tmp.unlink(missing_ok=True)
            os.close(fd);lock.unlink(missing_ok=True)
if __name__=='__main__':
    p=argparse.ArgumentParser()
    p.add_argument('mode',choices=['preflight','check','add','revoke'])
    p.add_argument('tokenfile',type=Path,nargs='?')
    a=p.parse_args()
    try:
        if a.mode=='preflight': preflight()
        else:
            require(a.tokenfile is not None,'falta_fichero_clave')
            apply(a.tokenfile,revoke=a.mode=='revoke',check=a.mode=='check')
    except ValueError as e:
        # Only known plan/check labels are emitted, never raw registry content.
        print('NO_CONFIRMADO: '+(str(e) if re.fullmatch(r'[a-z_]+',str(e)) else 'validacion'))
        raise SystemExit(1)
    except Exception as e:
        print('NO_CONFIRMADO: '+type(e).__name__)
        raise SystemExit(1)
