'use strict';

const crypto   = require('crypto');
const express  = require('express');
const session  = require('express-session');
const axios    = require('axios');
const path     = require('path');

const PORT = parseInt(process.env.PORT || '3000', 10);
const TWILIO_API = 'https://api.twilio.com/2010-04-01';

// ── URL pública (Render injeta automaticamente em produção) ───────────────────
function getPublicUrl() {
  const host = process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL;
  if (host) return (host.startsWith('http') ? host : `https://${host}`).replace(/\/+$/, '');
  return `http://localhost:${PORT}`;
}

// ══════════════════════════════════════════════════════════════════════════════
//  ATIVAÇÕES — uma por número em verificação, isoladas entre si
// ══════════════════════════════════════════════════════════════════════════════
//  Antes, todas as gravações iam para UMA lista global: a tela mostrava o áudio
//  de qualquer número/conta/analista, e gravações antigas apareciam como "a
//  mais recente". Agora cada ativação tem um id opaco (aid), guardado no
//  servidor junto com a credencial (que não volta mais para o navegador). O
//  webhook do número carrega o aid, e as gravações também são buscadas direto
//  na Twilio: ligações recebidas PELO NÚMERO, NA CONTA dele, DEPOIS do pedido do
//  código — o que funciona mesmo que o app reinicie/durma no meio do processo.
const ACTIVATION_TTL_MS = 2 * 60 * 60 * 1000;   // 2h sem uso
const TWILIO_CACHE_MS   = 5_000;                // consulta à Twilio no máx. a cada 5s por ativação
const REQUEST_SLACK_MS  = 60_000;               // tolerância de relógio na janela da ligação
const activations = new Map();

function newActivation({ accountSid, authToken, phoneNumber }) {
  const id = crypto.randomBytes(18).toString('hex');
  const a = {
    id, accountSid, authToken, phoneNumber,
    numberSid: null, requestedAt: null,
    callbackRecordings: new Map(),     // sid → gravação (via webhook)
    twilioCache: { at: 0, items: [] },  // gravações via API da Twilio
    lastUsed: Date.now(),
  };
  activations.set(id, a);
  return a;
}

function sweepActivations(now = Date.now()) {
  for (const [id, a] of activations) if (now - a.lastUsed > ACTIVATION_TTL_MS) activations.delete(id);
}

/** Ativação da sessão atual (o aid só vale para a sessão que o criou). */
function getActivation(req, res) {
  const id = String(req.body?.activationId || req.query?.activationId || '');
  const a = activations.get(id);
  if (!a || !(req.session.activationIds || []).includes(id)) {
    res.status(401).json({ error: 'Ativação expirada ou inexistente. Volte ao passo 1.' });
    return null;
  }
  a.lastUsed = Date.now();
  return a;
}

const twilioAuth = a => ({ username: a.accountSid, password: a.authToken });

function twilioError(res, err) {
  const status = err.response?.status || 500;
  const data   = err.response?.data   || {};
  res.status(status).json(data.message ? { error: data.message, message: data.message, code: data.code } : { error: err.message });
}

// ── Assinatura X-Twilio-Signature (HMAC-SHA1 da URL + parâmetros POST ordenados)
function computeTwilioSignature(authToken, url, params = {}) {
  const data = Object.keys(params).sort().reduce((acc, k) => acc + k + params[k], url);
  return crypto.createHmac('sha1', authToken).update(Buffer.from(data, 'utf-8')).digest('base64');
}
function isValidTwilioSignature(req, authToken) {
  const sig = req.get('X-Twilio-Signature') || '';
  const url = getPublicUrl() + req.originalUrl;
  const expected = computeTwilioSignature(authToken, url, req.method === 'POST' ? req.body : {});
  const a = Buffer.from(sig), b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ── Gravações da ativação direto na Twilio ────────────────────────────────────
async function fetchTwilioRecordings(a) {
  if (!a.requestedAt) return [];
  if (Date.now() - a.twilioCache.at < TWILIO_CACHE_MS) return a.twilioCache.items;

  const since = a.requestedAt - REQUEST_SLACK_MS;
  const day = new Date(since).toISOString().slice(0, 10);
  const callsRes = await axios.get(`${TWILIO_API}/Accounts/${a.accountSid}/Calls.json`, {
    auth: twilioAuth(a), timeout: 15_000,
    params: { To: a.phoneNumber, 'StartTime>': day, PageSize: 20 },
  });
  const calls = (callsRes.data.calls || [])
    .filter(c => c.to === a.phoneNumber && Date.parse(c.start_time || c.date_created) >= since)
    .slice(0, 5);

  const items = [];
  for (const call of calls) {
    const recRes = await axios.get(`${TWILIO_API}/Accounts/${a.accountSid}/Recordings.json`, {
      auth: twilioAuth(a), timeout: 15_000, params: { CallSid: call.sid },
    });
    for (const r of recRes.data.recordings || []) {
      if (r.status && r.status !== 'completed') continue;
      items.push({
        sid: r.sid, callSid: call.sid, from: call.from,
        duration: parseInt(r.duration, 10) || 0,
        createdAt: new Date(r.date_created || call.start_time).toISOString(),
      });
    }
  }
  a.twilioCache = { at: Date.now(), items };
  return items;
}

async function listRecordings(a) {
  const bySid = new Map();
  for (const r of a.callbackRecordings.values()) bySid.set(r.sid, r);
  let twilioError = null;
  try {
    for (const r of await fetchTwilioRecordings(a)) bySid.set(r.sid, { ...bySid.get(r.sid), ...r });
  } catch (err) {
    twilioError = err.response?.data?.message || err.message;
  }
  const recordings = [...bySid.values()]
    .filter(r => a.requestedAt && Date.parse(r.createdAt) >= a.requestedAt - REQUEST_SLACK_MS)
    .sort((x, y) => Date.parse(y.createdAt) - Date.parse(x.createdAt));
  return { recordings, twilioError };
}

// ══════════════════════════════════════════════════════════════════════════════
//  APP
// ══════════════════════════════════════════════════════════════════════════════
function createApp({ appPassword = process.env.APP_PASSWORD, sessionSecret = process.env.SESSION_SECRET } = {}) {
  if (!appPassword) throw new Error('APP_PASSWORD não definida — configure a variável de ambiente (Render → Environment).');

  const app = express();
  app.set('trust proxy', 1); // atrás do proxy do Render (cookies HTTPS)
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));

  app.use(session({
    // Sem SESSION_SECRET: segredo aleatório por processo (sessões caem a cada reinício, mas nunca um segredo fixo).
    secret           : sessionSecret || crypto.randomBytes(32).toString('hex'),
    resave           : false,
    saveUninitialized: false,
    cookie: { secure: process.env.NODE_ENV === 'production', httpOnly: true, sameSite: 'lax', maxAge: 8 * 60 * 60 * 1000 },
  }));

  // ── AUTH ────────────────────────────────────────────────────────────────────
  // Rotas que a Twilio chama (sem sessão — validadas pela assinatura) + login.
  const PUBLIC_PATHS = ['/twiml/record', '/twiml/recording-done', '/login', '/api/login', '/api/logout'];
  function requireAuth(req, res, next) {
    if (PUBLIC_PATHS.some(p => req.path.startsWith(p))) return next();
    if (req.session?.authenticated) return next();
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Não autenticado.' });
    res.sendFile(path.join(__dirname, 'public', 'login.html'));
  }

  // Estáticos ANTES do requireAuth (senão CSS/JS do login ficaria bloqueado)
  app.use(express.static(path.join(__dirname, 'public')));
  app.use(requireAuth);

  app.get('/login', (req, res) => {
    if (req.session?.authenticated) return res.redirect('/');
    res.sendFile(path.join(__dirname, 'public', 'login.html'));
  });

  app.post('/api/login', (req, res) => {
    const given = Buffer.from(String(req.body?.password || ''));
    const want  = Buffer.from(appPassword);
    if (given.length === want.length && crypto.timingSafeEqual(given, want)) {
      req.session.authenticated = true;
      return res.json({ success: true });
    }
    res.status(401).json({ error: 'Senha incorreta.' });
  });

  app.post('/api/logout', (req, res) => {
    for (const id of req.session.activationIds || []) activations.delete(id);
    req.session.destroy(() => res.json({ success: true }));
  });

  app.get('/api/server-info', (_req, res) => res.json({ publicUrl: getPublicUrl() }));

  // ── TWIML — chamados pela Twilio ────────────────────────────────────────────
  // Ativação desconhecida (app reiniciou): ainda grava — a gravação é achada pela
  // consulta direta à Twilio. Ativação conhecida: exige assinatura válida.
  app.all('/twiml/record', (req, res) => {
    const aid = String(req.query.aid || '');
    const a = activations.get(aid);
    if (a && !isValidTwilioSignature(req, a.authToken)) return res.status(403).send('Assinatura inválida.');
    const callbackUrl = `${getPublicUrl()}/twiml/recording-done${aid ? `?aid=${encodeURIComponent(aid)}` : ''}`;
    res.set('Content-Type', 'text/xml');
    // timeout maior: a ligação da Meta pode demorar alguns segundos para começar a falar.
    res.send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Record maxLength="120"
          trim="do-not-trim"
          timeout="15"
          playBeep="false"
          transcribe="false"
          recordingStatusCallback="${callbackUrl.replace(/&/g, '&amp;')}"
          recordingStatusCallbackMethod="POST" />
</Response>`);
  });

  app.post('/twiml/recording-done', (req, res) => {
    const a = activations.get(String(req.query.aid || ''));
    if (!a) return res.status(200).send('<Response/>');                 // sem ativação: ignora
    if (!isValidTwilioSignature(req, a.authToken)) return res.status(403).send('Assinatura inválida.');
    const { RecordingSid, RecordingDuration, CallSid, AccountSid, RecordingStatus } = req.body;
    if (AccountSid !== a.accountSid) return res.status(403).send('Conta divergente.');
    if (RecordingSid && (!RecordingStatus || RecordingStatus === 'completed')) {
      a.callbackRecordings.set(RecordingSid, {
        sid: RecordingSid, callSid: CallSid,
        duration: parseInt(RecordingDuration, 10) || 0,
        createdAt: new Date().toISOString(),
      });
      console.log(`📼 Gravação recebida — ativação ${a.id.slice(0, 6)}… | ${parseInt(RecordingDuration, 10) || 0}s`);
    }
    res.status(200).send('<Response/>');
  });

  // ── API — frontend (sessão autenticada) ─────────────────────────────────────
  // Passo 1+2: cria a ativação (credencial fica no servidor) e aponta o webhook do número para ela.
  app.post('/api/setup-webhook', async (req, res) => {
    const { accountSid, authToken, phoneNumber } = req.body || {};
    if (!/^AC[0-9a-fA-F]{32}$/.test(String(accountSid || ''))) return res.status(400).json({ error: 'Account SID inválido.' });
    if (!authToken || String(authToken).length < 20) return res.status(400).json({ error: 'Auth Token inválido.' });
    if (!/^\+[1-9]\d{7,14}$/.test(String(phoneNumber || ''))) return res.status(400).json({ error: 'Número inválido (use E.164, ex.: +5511999999999).' });

    sweepActivations();
    const a = newActivation({ accountSid, authToken, phoneNumber });
    try {
      const listRes = await axios.get(`${TWILIO_API}/Accounts/${accountSid}/IncomingPhoneNumbers.json`,
        { auth: twilioAuth(a), params: { PhoneNumber: phoneNumber }, timeout: 15_000 });
      const numbers = listRes.data.incoming_phone_numbers;
      if (!numbers?.length) {
        activations.delete(a.id);
        return res.status(404).json({
          error: `Número ${phoneNumber} não encontrado nesta conta Twilio.`,
          hint : 'Verifique o formato (+5511...) e se o número pertence à conta informada (subconta do cliente, se for o caso).',
        });
      }
      const { sid: numberSid, friendly_name } = numbers[0];
      const webhookUrl = `${getPublicUrl()}/twiml/record?aid=${a.id}`;
      await axios.post(`${TWILIO_API}/Accounts/${accountSid}/IncomingPhoneNumbers/${numberSid}.json`,
        new URLSearchParams({ VoiceUrl: webhookUrl, VoiceMethod: 'POST' }),
        { auth: twilioAuth(a), timeout: 15_000 });
      a.numberSid = numberSid;
      req.session.activationIds = [...(req.session.activationIds || []), a.id].slice(-10);
      console.log(`✅ Webhook configurado — ativação ${a.id.slice(0, 6)}…`);
      res.json({ success: true, activationId: a.id, webhookUrl: `${getPublicUrl()}/twiml/record`, numberSid, friendlyName: friendly_name });
    } catch (err) {
      activations.delete(a.id);
      twilioError(res, err);
    }
  });

  app.post('/api/request-verification', async (req, res) => {
    const a = getActivation(req, res); if (!a) return;
    const senderName = String(req.body?.senderName || '').trim();
    if (senderName.length < 3) return res.status(400).json({ error: 'Informe o nome do sender.' });
    a.requestedAt = Date.now();             // só ligações a partir daqui contam
    a.callbackRecordings.clear();
    a.twilioCache = { at: 0, items: [] };
    try {
      const response = await axios.post('https://messaging.twilio.com/v2/Channels/Senders',
        { sender_id: `whatsapp:${a.phoneNumber}`, configuration: { verification_method: 'voice' }, profile: { name: senderName } },
        { auth: twilioAuth(a), timeout: 20_000 });
      console.log(`📞 Verificação solicitada — Sender: ${response.data.sid}`);
      res.json(response.data);
    } catch (err) {
      twilioError(res, err);
    }
  });

  app.get('/api/recordings', async (req, res) => {
    const a = getActivation(req, res); if (!a) return;
    const { recordings, twilioError: warn } = await listRecordings(a);
    res.json({ requested: Boolean(a.requestedAt), recordings, warning: warn || undefined });
  });

  app.get('/api/recording-audio', async (req, res) => {
    const a = getActivation(req, res); if (!a) return;
    const sid = String(req.query.sid || '');
    const known = a.callbackRecordings.has(sid) || a.twilioCache.items.some(r => r.sid === sid);
    if (!/^RE[0-9a-fA-F]{32}$/.test(sid) || !known) return res.status(404).json({ error: 'Gravação não pertence a esta ativação.' });
    try {
      const audioRes = await axios.get(`${TWILIO_API}/Accounts/${a.accountSid}/Recordings/${sid}.mp3`,
        { auth: twilioAuth(a), responseType: 'stream', timeout: 20_000 });
      res.set('Content-Type', 'audio/mpeg');
      res.set('Cache-Control', 'no-store');
      audioRes.data.pipe(res);
    } catch (err) {
      res.status(err.response?.status || 500).json({ error: err.message });
    }
  });

  app.post('/api/confirm-verification', async (req, res) => {
    const a = getActivation(req, res); if (!a) return;
    const xeCode = String(req.body?.xeCode || '').trim();
    const verificationCode = String(req.body?.verificationCode || '').trim();
    if (!/^XE[0-9a-fA-F]{32}$/.test(xeCode)) return res.status(400).json({ error: 'Código XE inválido.' });
    if (!/^\d{6}$/.test(verificationCode)) return res.status(400).json({ error: 'O código deve ter 6 dígitos.' });
    try {
      const response = await axios.post(`https://messaging.twilio.com/v2/Channels/Senders/${xeCode}`,
        { configuration: { verification_code: verificationCode } },
        { auth: twilioAuth(a), timeout: 20_000 });
      console.log(`🎉 Código confirmado — Sender: ${xeCode}`);
      res.json(response.data);
    } catch (err) {
      twilioError(res, err);
    }
  });

  return app;
}

// ══════════════════════════════════════════════════════════════════════════════
//  START
// ══════════════════════════════════════════════════════════════════════════════
if (require.main === module) {
  if (!process.env.SESSION_SECRET) console.warn('⚠️  SESSION_SECRET não definida — usando segredo aleatório (sessões caem a cada reinício).');
  const app = createApp();
  setInterval(sweepActivations, 10 * 60 * 1000).unref();
  app.listen(PORT, () => {
    console.log(`\n${'═'.repeat(55)}`);
    console.log(`  🚀  Servidor : http://localhost:${PORT}`);
    console.log(`  🌍  URL pub  : ${getPublicUrl()}`);
    console.log(`${'═'.repeat(55)}\n`);
  });
}

module.exports = { createApp, computeTwilioSignature, activations, _internals: { getPublicUrl, sweepActivations } };
