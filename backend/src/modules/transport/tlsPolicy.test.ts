import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import tls from 'node:tls';
import { configureTlsGroups, postgresTlsOptions, PREFERRED_GROUPS } from '../../config/tlsPolicy.js';

test('strict PostgreSQL groups cannot opt a plaintext or unverified deployment into TLS', () => {
  for (const PGSSLMODE of [undefined,'disable','prefer','require','verify-ca','no-verify']) {
    assert.deepEqual(postgresTlsOptions({PGSSLMODE}), {});
    assert.throws(() => postgresTlsOptions({PGSSLMODE,LOGPULSE_PG_TLS_GROUPS:'require-hybrid'}), /verify-full/);
  }
  assert.deepEqual(postgresTlsOptions({PGSSLMODE:'verify-full'}), {});
  assert.throws(() => postgresTlsOptions({LOGPULSE_PG_TLS_GROUPS:'invalid'}), /LOGPULSE_PG_TLS_GROUPS/);
});

test('a strict PostgreSQL build refuses downgrade or unverified transport', () => {
  assert.throws(() => postgresTlsOptions({},true), /verify-full/);
  assert.throws(() => postgresTlsOptions({PGSSLMODE:'require'},true), /verify-full/);
  assert.throws(() => postgresTlsOptions({PGSSLMODE:'verify-full',LOGPULSE_PG_TLS_GROUPS:'inherit'},true), /requires/);
});

test('prefer hybrid without replacing a configured policy or enabling another transport', () => {
  const env = {...process.env};
  const probes: string[] = [];
  const fake = {
    DEFAULT_ECDH_CURVE: 'auto',
    createSecureContext(options?: tls.SecureContextOptions) {
      probes.push(String(options?.ecdhCurve));
      return {} as tls.SecureContext;
    },
  };
  assert.equal(configureTlsGroups('native', fake), 'native');
  assert.equal(fake.DEFAULT_ECDH_CURVE, 'auto');
  fake.DEFAULT_ECDH_CURVE = 'P-256';
  assert.equal(configureTlsGroups('prefer-hybrid', fake), 'custom');
  assert.equal(fake.DEFAULT_ECDH_CURVE, 'P-256');
  assert.throws(() => configureTlsGroups('unknown', fake), /LOGPULSE_TLS_GROUPS/);
  fake.DEFAULT_ECDH_CURVE = 'auto';
  assert.equal(configureTlsGroups('prefer-hybrid', fake), 'prefer-hybrid');
  assert.equal(configureTlsGroups('prefer-hybrid', fake), 'prefer-hybrid');
  assert.deepEqual(probes, [PREFERRED_GROUPS]);
  assert.equal(fake.DEFAULT_ECDH_CURVE, '*X25519MLKEM768:*X25519:DEFAULT');
  assert.deepEqual({...process.env}, env);
});

test('a runtime without hybrid groups keeps its own settings', () => {
  const old = {DEFAULT_ECDH_CURVE:'auto', createSecureContext():never {throw Error('unsupported group')}};
  assert.equal(configureTlsGroups('prefer-hybrid', old), 'unavailable');
  assert.equal(old.DEFAULT_ECDH_CURVE, 'auto');
});

test('real TLS clients interoperate with hybrid-only and classical peers and validate the certificate', async t => {
  const saved = tls.DEFAULT_ECDH_CURVE;
  t.after(() => { tls.DEFAULT_ECDH_CURVE = saved; });
  if (configureTlsGroups('prefer-hybrid') !== 'prefer-hybrid') {
    t.skip('Hybrid TLS groups are unavailable in this Node build');
    return;
  }
  if (spawnSync('openssl', ['version'], {stdio:'ignore'}).error) {
    t.skip('The OpenSSL CLI is needed to issue a temporary loopback certificate');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'logpulse-tls-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const file = join(dir, 'test.key');
  const cert = execFileSync('openssl', ['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256',
    '-nodes','-keyout',file,'-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost'],
    {stdio:['ignore','pipe','pipe'],timeout:10000});
  const key = readFileSync(file);
  async function check(group:string,version:tls.SecureVersion,serverName='localhost',trust=true,strict=false) {
    const server = tls.createServer({cert,key,ecdhCurve:group,minVersion:version,maxVersion:version},
      socket=>socket.end());
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const addr=server.address();
    assert.ok(addr && typeof addr !== 'string');
    const client=tls.connect({host:'127.0.0.1',port:addr.port,servername:serverName,
      ca:trust ? cert : [],rejectUnauthorized:true,
      ...(strict ? postgresTlsOptions({PGSSLMODE:'verify-full', LOGPULSE_PG_TLS_GROUPS:'require-hybrid'}).ssl : {})});
    client.setTimeout(4000,()=>client.destroy(new Error('local handshake timed out')));
    try {
      await once(client,'secureConnect');
      assert.ok(client.authorized);
      assert.equal(client.getProtocol(),version);
    } finally {
      client.destroy();
      await new Promise<void>(resolve=>server.close(()=>resolve()));
    }
  }
  assert.deepEqual(postgresTlsOptions({PGSSLMODE:'verify-full'},true),
    postgresTlsOptions({PGSSLMODE:'verify-full',LOGPULSE_PG_TLS_GROUPS:'require-hybrid'}));
  await check('X25519MLKEM768','TLSv1.3');
  await check('X25519MLKEM768','TLSv1.3','localhost',true,true);
  await assert.rejects(check('P-256','TLSv1.3','localhost',true,true), /handshake failure|alert/i);
  await assert.rejects(check('X25519MLKEM768','TLSv1.3','wrong.invalid',true,true),{code:'ERR_TLS_CERT_ALTNAME_INVALID'});
  await check('P-256','TLSv1.3');
  await check('X25519','TLSv1.2');
  await assert.rejects(check('X25519MLKEM768','TLSv1.3','wrong.invalid'),{code:'ERR_TLS_CERT_ALTNAME_INVALID'});
  await assert.rejects(check('X25519MLKEM768','TLSv1.3','localhost',false),/self.signed|certificate/i);
});
