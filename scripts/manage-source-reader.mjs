import { closeSync, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { randomBytes } from 'node:crypto';
import { readSourceReaders } from '../sources-reader.mjs';

const [verb, id, ...businesses] = process.argv.slice(2);
const file = process.env.AMALIA_SOURCE_ACCESS_REGISTRY;
const hashPattern = /^[0-9a-f]{64}$/;
let lock, tmp;
try {
  if (!file || !isAbsolute(file) || !['grant','grant-ingest','grant-public-ingest','revoke'].includes(verb) || !/^sources-[a-z][a-z0-9-]{0,31}$/.test(id ?? '') || (verb === 'grant-ingest' ? !(businesses.length >= 1 && businesses.length <= 20 && new Set(businesses).size === businesses.length && businesses.every(x=>/^[a-zA-Z0-9_-]{4,80}$/.test(x))) : businesses.length !== 0))
    throw Error('Uso: grant sources-AGENTE | grant-ingest sources-AGENTE NEGOCIO... | grant-public-ingest sources-AGENTE | revoke sources-AGENTE. Las altas leen una huella SHA-256 por stdin.');
  lock = openSync(file + '.lock', 'wx', 0o600);
  const old = lstatSync(file);
  if (!old.isFile() || old.size > 64 * 1024 || (old.mode & 0o037)) throw Error('Archivo de acceso no válido o con permisos excesivos.');
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const validated = readSourceReaders(file, { cacheMs: 0 })();
  if (!Array.isArray(raw) || validated.length !== raw.length) throw Error('El registro de acceso está corrupto.');
  const current = raw.find(x => x.id === id);
  const rows = raw.filter(x => x.id !== id);
  if (verb !== 'revoke') {
    const buf = Buffer.alloc(66);
    // Closed pipe or a single line, not a credential in argv or logs.
    const n = readSync(0, buf, 0, buf.length, null);
    const tokenHash = buf.subarray(0,n).toString().trim();
    if (!hashPattern.test(tokenHash)) throw Error('Se esperaba una huella SHA-256 en hexadecimal, no un token.');
    if (rows.some(x => x.tokenHash === tokenHash) || rows.length >= 50) throw Error('Huella repetida o límite del registro.');
    const next = { id, tokenHash, ...(verb === 'grant-ingest' ? { profile: 'ingest', businesses } : verb === 'grant-public-ingest' ? {profile:'public_ingest'} : {}) };
    rows.push(next);
    if (current && current.tokenHash === tokenHash && (current.profile ?? null) === (next.profile ?? null)
        && JSON.stringify(current.businesses ?? []) === JSON.stringify(businesses)) { console.log('SIN_CAMBIOS ' + id); process.exitCode = 0; }
  } else if (!current) {
    console.log('SIN_CAMBIOS ' + id); process.exitCode = 0;
  }
  if (process.exitCode !== 0) {
    const temporary = file + '.tmp-' + randomBytes(8).toString('hex');
    const fd = openSync(temporary, 'wx', 0o600);
    tmp = temporary;
    try {
      const currentFile = fstatSync(fd);
      if (currentFile.uid !== old.uid || currentFile.gid !== old.gid) throw Error('Ejecuta con el propietario y grupo del registro existente.');
      fchmodSync(fd, old.mode & 0o640);
      writeFileSync(fd, JSON.stringify(rows, null, 2) + '\n');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(tmp, file); tmp = undefined;
    console.log(verb.toUpperCase() + ' OK ' + id);
  }
} catch (error) {
  console.error(error?.code === 'EEXIST' ? 'Hay una operación de acceso en curso.' : error?.code ? 'No se pudo actualizar el registro de acceso.' : error.message);
  process.exitCode = 1;
} finally {
  if (tmp) try { unlinkSync(tmp); } catch {}
  if (lock !== undefined) { closeSync(lock); try { unlinkSync(file + '.lock'); } catch {} }
}
