'use strict';

process.env.RENDER_EXTERNAL_URL = 'https://app.test';
process.env.NODE_ENV = 'test';

const nock = require('nock');
const request = require('supertest');
const { createApp, computeTwilioSignature, activations } = require('../server');

const sid = (p, c) => p + c.repeat(32);
const AC1 = sid('AC', 'a'); const TOKEN1 = 't'.repeat(32);
const AC2 = sid('AC', 'b'); const TOKEN2 = 'u'.repeat(32);
const PN1 = sid('PN', '1'); const PN2 = sid('PN', '2');
const NUM1 = '+551140001111'; const NUM2 = '+551140002222';
const XE = sid('XE', 'c');
const T = 'https://api.twilio.com/2010-04-01';

const signed = (agent, token, pathAndQuery, params) =>
  agent.post(pathAndQuery).type('form').send(params)
    .set('X-Twilio-Signature', computeTwilioSignature(token, `https://app.test${pathAndQuery}`, params));

let app, voiceUrls;

function mockAccount(ac, token, pn, num, { calls = [], recordings = {} } = {}) {
  const api = nock('https://api.twilio.com', { reqheaders: { authorization: 'Basic ' + Buffer.from(`${ac}:${token}`).toString('base64') } }).persist();
  api.get(`/2010-04-01/Accounts/${ac}/IncomingPhoneNumbers.json`).query(q => q.PhoneNumber === num)
    .reply(200, { incoming_phone_numbers: [{ sid: pn, friendly_name: num }] });
  api.get(`/2010-04-01/Accounts/${ac}/IncomingPhoneNumbers.json`).query(true).reply(200, { incoming_phone_numbers: [] });
  api.post(`/2010-04-01/Accounts/${ac}/IncomingPhoneNumbers/${pn}.json`).reply((_u, body) => {
    voiceUrls[ac] = new URLSearchParams(body).get('VoiceUrl');
    return [200, { sid: pn }];
  });
  api.get(`/2010-04-01/Accounts/${ac}/Calls.json`).query(true).reply(() => [200, { calls: calls.slice() }]);
  api.get(`/2010-04-01/Accounts/${ac}/Recordings.json`).query(true)
    .reply(uri => [200, { recordings: recordings[new URL(uri, T).searchParams.get('CallSid')] || [] }]);
  api.get(new RegExp(`/2010-04-01/Accounts/${ac}/Recordings/RE[0-9a-f]+\\.mp3`)).reply(200, Buffer.from('ID3audio'), { 'Content-Type': 'audio/mpeg' });
  return { calls, recordings };
}

async function login() {
  const agent = request.agent(app);
  await agent.post('/api/login').send({ password: 'senha-forte-123' }).expect(200);
  return agent;
}

beforeAll(() => {
  nock.disableNetConnect();
  nock.enableNetConnect(h => h.startsWith('127.0.0.1') || h.startsWith('localhost'));
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
beforeEach(() => {
  nock.cleanAll();
  activations.clear();
  voiceUrls = {};
  app = createApp({ appPassword: 'senha-forte-123', sessionSecret: 'x'.repeat(40) });
});
afterAll(() => { nock.cleanAll(); nock.enableNetConnect(); console.log.mockRestore(); });

describe('acesso', () => {
  test('sem APP_PASSWORD o app não sobe (sem senha padrão no código)', () => {
    expect(() => createApp({ appPassword: '' })).toThrow(/APP_PASSWORD/);
  });
  test('senha errada → 401; APIs exigem login', async () => {
    await request(app).post('/api/login').send({ password: 'twilio2024' }).expect(401);
    await request(app).get('/api/recordings').expect(401);
  });
});

describe('isolamento das gravações por ativação', () => {
  test('cada analista só vê a gravação do PRÓPRIO número, depois do pedido do código', async () => {
    const now = Date.now();
    const acc1 = mockAccount(AC1, TOKEN1, PN1, NUM1);
    const acc2 = mockAccount(AC2, TOKEN2, PN2, NUM2);
    nock('https://messaging.twilio.com').persist().post('/v2/Channels/Senders').reply(201, { sid: XE, status: 'CREATING' });

    const a1 = await login(); const a2 = await login();
    const r1 = await a1.post('/api/setup-webhook').send({ accountSid: AC1, authToken: TOKEN1, phoneNumber: NUM1 }).expect(200);
    const r2 = await a2.post('/api/setup-webhook').send({ accountSid: AC2, authToken: TOKEN2, phoneNumber: NUM2 }).expect(200);
    const aid1 = r1.body.activationId; const aid2 = r2.body.activationId;
    expect(aid1).toMatch(/^[0-9a-f]{36}$/);
    expect(r1.body.webhookUrl).toBe('https://app.test/twiml/record'); // aid não é exibido na tela
    expect(voiceUrls[AC1]).toBe(`https://app.test/twiml/record?aid=${aid1}`);
    expect(JSON.stringify(r1.body)).not.toContain(TOKEN1);

    // Antes do pedido do código: nada (nem gravação antiga do número)
    acc1.calls.push({ sid: sid('CA', '0'), to: NUM1, from: '+1650', start_time: new Date(now - 3600e3).toUTCString() });
    acc1.recordings[sid('CA', '0')] = [{ sid: sid('RE', '0'), duration: '20', status: 'completed', date_created: new Date(now - 3600e3).toUTCString() }];
    let g = await a1.get('/api/recordings').query({ activationId: aid1 }).expect(200);
    expect(g.body).toEqual({ requested: false, recordings: [] });

    await a1.post('/api/request-verification').send({ activationId: aid1, senderName: 'LS Decor' }).expect(200);
    await a2.post('/api/request-verification').send({ activationId: aid2, senderName: 'Outro' }).expect(200);

    // Ligações da Meta chegam nos dois números
    acc1.calls.unshift({ sid: sid('CA', '1'), to: NUM1, from: '+1650', start_time: new Date().toUTCString() });
    acc1.recordings[sid('CA', '1')] = [{ sid: sid('RE', '1'), duration: '18', status: 'completed', date_created: new Date().toUTCString() }];
    acc2.calls.unshift({ sid: sid('CA', '2'), to: NUM2, from: '+1650', start_time: new Date().toUTCString() });
    acc2.recordings[sid('CA', '2')] = [{ sid: sid('RE', '2'), duration: '17', status: 'completed', date_created: new Date().toUTCString() }];

    g = await a1.get('/api/recordings').query({ activationId: aid1 }).expect(200);
    expect(g.body.recordings.map(r => r.sid)).toEqual([sid('RE', '1')]); // nem a antiga, nem a do outro número
    const g2 = await a2.get('/api/recordings').query({ activationId: aid2 }).expect(200);
    expect(g2.body.recordings.map(r => r.sid)).toEqual([sid('RE', '2')]);

    // Áudio: só da própria ativação; token nunca vai na URL
    const audio = await a1.get('/api/recording-audio').query({ activationId: aid1, sid: sid('RE', '1') }).expect(200);
    expect(audio.headers['content-type']).toMatch(/audio\/mpeg/);
    await a1.get('/api/recording-audio').query({ activationId: aid1, sid: sid('RE', '2') }).expect(404);

    // Um analista não usa a ativação do outro
    await a2.get('/api/recordings').query({ activationId: aid1 }).expect(401);
    await a2.post('/api/confirm-verification').send({ activationId: aid1, xeCode: XE, verificationCode: '123456' }).expect(401);
  });

  test('gravação pelo webhook: exige assinatura da Twilio e fica só na ativação dela', async () => {
    mockAccount(AC1, TOKEN1, PN1, NUM1);
    nock('https://messaging.twilio.com').post('/v2/Channels/Senders').reply(201, { sid: XE });
    const ag = await login();
    const { body } = await ag.post('/api/setup-webhook').send({ accountSid: AC1, authToken: TOKEN1, phoneNumber: NUM1 }).expect(200);
    const aid = body.activationId;
    await ag.post('/api/request-verification').send({ activationId: aid, senderName: 'LS Decor' }).expect(200);

    // TwiML do número: assinatura obrigatória; callback carrega o aid
    await request(app).post(`/twiml/record?aid=${aid}`).type('form').send({ CallSid: sid('CA', '5') }).expect(403);
    const tw = await signed(request(app), TOKEN1, `/twiml/record?aid=${aid}`, { CallSid: sid('CA', '5'), To: NUM1 }).expect(200);
    expect(tw.text).toContain(`recordingStatusCallback="https://app.test/twiml/recording-done?aid=${aid}"`);
    expect(tw.text).toContain('timeout="15"');

    const params = { AccountSid: AC1, CallSid: sid('CA', '5'), RecordingSid: sid('RE', '5'), RecordingDuration: '19', RecordingStatus: 'completed' };
    await request(app).post(`/twiml/recording-done?aid=${aid}`).type('form').send(params).expect(403); // falsa
    await signed(request(app), TOKEN2, `/twiml/recording-done?aid=${aid}`, params).expect(403);       // token errado
    await signed(request(app), TOKEN1, `/twiml/recording-done?aid=${aid}`, { ...params, AccountSid: AC2 }).expect(403);
    await signed(request(app), TOKEN1, `/twiml/recording-done?aid=${aid}`, params).expect(200);

    const g = await ag.get('/api/recordings').query({ activationId: aid }).expect(200);
    expect(g.body.recordings.map(r => r.sid)).toEqual([sid('RE', '5')]);
  });

  test('app reiniciou (ativação desconhecida): o número ainda grava, sem guardar nada', async () => {
    const tw = await request(app).post('/twiml/record?aid=desconhecido').type('form').send({}).expect(200);
    expect(tw.text).toContain('<Record');
    await request(app).post('/twiml/recording-done?aid=desconhecido').type('form').send({ RecordingSid: sid('RE', '9') }).expect(200);
  });

  test('número fora da conta → 404 com dica de subconta, sem ativação criada', async () => {
    mockAccount(AC1, TOKEN1, PN1, NUM1);
    const ag = await login();
    const r = await ag.post('/api/setup-webhook').send({ accountSid: AC1, authToken: TOKEN1, phoneNumber: '+551199999999' }).expect(404);
    expect(r.body.hint).toMatch(/subconta/);
    expect(activations.size).toBe(0);
  });

  test('confirmação valida formato e usa a credencial guardada', async () => {
    mockAccount(AC1, TOKEN1, PN1, NUM1);
    const auth = 'Basic ' + Buffer.from(`${AC1}:${TOKEN1}`).toString('base64');
    nock('https://messaging.twilio.com', { reqheaders: { authorization: auth } })
      .post(`/v2/Channels/Senders/${XE}`, { configuration: { verification_code: '654321' } }).reply(202, { sid: XE, status: 'VERIFYING' });
    const ag = await login();
    const { body } = await ag.post('/api/setup-webhook').send({ accountSid: AC1, authToken: TOKEN1, phoneNumber: NUM1 }).expect(200);
    await ag.post('/api/confirm-verification').send({ activationId: body.activationId, xeCode: XE, verificationCode: '12' }).expect(400);
    const r = await ag.post('/api/confirm-verification').send({ activationId: body.activationId, xeCode: XE, verificationCode: '654321' }).expect(200);
    expect(r.body.status).toBe('VERIFYING');
  });
});
