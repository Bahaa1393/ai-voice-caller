import Fastify from 'fastify';
import WebSocket from 'ws';
import dotenv from 'dotenv';
import fastifyFormBody from '@fastify/formbody';
import fastifyWs from '@fastify/websocket';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

dotenv.config();

const {
  OPENAI_API_KEY,
  OPENAI_REALTIME_MODEL = 'gpt-realtime-2.1',
  OPENAI_VOICE = 'marin',
  OPENAI_REALTIME_WS_URL = 'wss://api.openai.com/v1/realtime',
  PUBLIC_HOST = '',
  PORT = '5050',
  SYSTEM_MESSAGE = 'أنت مساعد ذكي وودود بتتكلم باللهجة المصرية الطبيعية زي صاحبك في مكالمة تليفون. ردودك مختصرة وسريعة وواضحة ومناسبة لمكالمة صوتية. متستخدمش تنسيق ماركداون أو قوائم طويلة. لو المتكلم قاطعك اسمعه وكمّل معاه طبيعي.',
  GREETING_PROMPT = 'رد على المكالمة بترحيب مصري طبيعي ومختصر، مثل: ألو، أهلاً بيك! عامل إيه؟ سامعني كويس؟',
} = process.env;

if (!OPENAI_API_KEY) {
  console.error('Missing OPENAI_API_KEY. Copy .env.example to .env and add your OpenAI API key.');
  process.exit(1);
}

const LOG_EVENT_TYPES = new Set([
  'error',
  'session.created',
  'session.updated',
  'input_audio_buffer.speech_started',
  'input_audio_buffer.speech_stopped',
  'response.created',
  'response.done',
]);

// 8 kHz G.711 mu-law mono = 8000 samples/sec = 8 bytes/ms
const PCMU_BYTES_PER_MS = 8;

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function getStreamHost(request) {
  if (PUBLIC_HOST.trim()) {
    return PUBLIC_HOST.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  }

  const forwardedHost = request.headers['x-forwarded-host'];
  if (typeof forwardedHost === 'string' && forwardedHost.trim()) {
    return forwardedHost.split(',')[0].trim();
  }

  return request.headers.host || `localhost:${PORT}`;
}

const fastify = Fastify({ logger: false });
fastify.register(fastifyFormBody);
fastify.register(fastifyWs);

// Health check route
fastify.get('/', async () => ({
  status: 'ok',
  service: 'Twilio + OpenAI Realtime Voice Caller',
  model: OPENAI_REALTIME_MODEL,
  voice: OPENAI_VOICE,
  webCallPath: '/call',
}));

fastify.get('/api/health', async () => ({
  status: 'ok',
  tokenAvailable: Boolean(OPENAI_API_KEY),
  model: OPENAI_REALTIME_MODEL,
  voice: OPENAI_VOICE,
}));

// Serve the browser-based Arabic call screen
fastify.get('/call', async (_request, reply) => {
  const html = await fs.readFile(path.join(__dirname, 'public', 'call.html'), 'utf8');
  reply.type('text/html; charset=utf-8').send(html);
});

const PUBLIC_FILES = {
  '/manifest.json': { file: 'manifest.json', type: 'application/manifest+json; charset=utf-8' },
  '/sw.js': { file: 'sw.js', type: 'application/javascript; charset=utf-8' },
  '/icon.svg': { file: 'icon.svg', type: 'image/svg+xml' },
  '/icon-192.png': { file: 'icon-192.png', type: 'image/png' },
  '/icon-512.png': { file: 'icon-512.png', type: 'image/png' },
  '/apple-touch-icon.png': { file: 'apple-touch-icon.png', type: 'image/png' },
};

for (const [route, meta] of Object.entries(PUBLIC_FILES)) {
  fastify.get(route, async (_request, reply) => {
    const content = await fs.readFile(path.join(__dirname, 'public', meta.file));
    reply.type(meta.type).send(content);
  });
}

const ALLOWED_REALTIME_MODELS = new Set(['gpt-realtime-2.1', 'gpt-realtime-2.1-mini']);
const ALLOWED_VOICES = new Set(['alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse', 'marin', 'cedar']);

// Mint a short-lived ephemeral OpenAI Realtime client secret for the browser call screen
fastify.post('/api/realtime-token', async (request, reply) => {
  const body = request.body && typeof request.body === 'object' ? request.body : {};
  const model = ALLOWED_REALTIME_MODELS.has(body.model) ? body.model : OPENAI_REALTIME_MODEL;
  const voice = ALLOWED_VOICES.has(body.voice) ? body.voice : OPENAI_VOICE;
  const instructions = typeof body.instructions === 'string' && body.instructions.trim()
    ? body.instructions.trim().slice(0, 2000)
    : SYSTEM_MESSAGE;

  try {
    const response = await fetch('https://api.openai.com/v1/realtime/client_secrets', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${OPENAI_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        session: {
          type: 'realtime',
          model,
          instructions,
          audio: { output: { voice } },
        },
      }),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data?.value) {
      return reply.code(response.status || 502).send({
        error: data?.error?.message || 'Failed to create OpenAI Realtime session secret',
      });
    }

    return reply.send({ value: data.value, expires_at: data.expires_at });
  } catch (error) {
    return reply.code(502).send({
      error: error instanceof Error ? error.message : 'Upstream request to OpenAI failed',
    });
  }
});

// Twilio webhook for incoming (or outbound) voice calls
fastify.all('/incoming-call', async (request, reply) => {
  const host = getStreamHost(request);
  const streamUrl = `wss://${host}/media-stream`;

  const twimlResponse = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="${escapeXml(streamUrl)}" />
  </Connect>
</Response>`;

  reply.type('text/xml').send(twimlResponse);
});

// WebSocket bridge between Twilio Media Streams and OpenAI Realtime API
fastify.register(async (wsApp) => {
  wsApp.get('/media-stream', { websocket: true }, (twilioWs) => {
    console.log('[Call] Twilio Media Stream connected');

    const realtimeUrl = `${OPENAI_REALTIME_WS_URL}?model=${encodeURIComponent(OPENAI_REALTIME_MODEL)}`;
    const openAiWs = new WebSocket(realtimeUrl, {
      headers: {
        Authorization: `Bearer ${OPENAI_API_KEY}`,
      },
    });

    let streamSid = null;
    let latestMediaTimestamp = 0;
    let lastAssistantItem = null;
    let ignoredItemId = null;
    let responseStartTimestampTwilio = null;
    let activeItemAudioBytes = 0;
    let sessionReady = false;
    let greetingSent = false;
    let activeEndMark = null;
    let closed = false;

    const closeBoth = () => {
      if (closed) return;
      closed = true;
      if (openAiWs.readyState === WebSocket.OPEN || openAiWs.readyState === WebSocket.CONNECTING) {
        openAiWs.close();
      }
      if (twilioWs.readyState === WebSocket.OPEN || twilioWs.readyState === WebSocket.CONNECTING) {
        twilioWs.close();
      }
    };

    const resetPlaybackState = () => {
      lastAssistantItem = null;
      responseStartTimestampTwilio = null;
      activeItemAudioBytes = 0;
      activeEndMark = null;
    };

    const sendToOpenAi = (payload) => {
      if (openAiWs.readyState === WebSocket.OPEN) {
        openAiWs.send(JSON.stringify(payload));
      }
    };

    const sendToTwilio = (payload) => {
      if (twilioWs.readyState === WebSocket.OPEN) {
        twilioWs.send(JSON.stringify(payload));
      }
    };

    const sendSessionUpdate = () => {
      sendToOpenAi({
        type: 'session.update',
        session: {
          type: 'realtime',
          model: OPENAI_REALTIME_MODEL,
          output_modalities: ['audio'],
          audio: {
            input: {
              format: { type: 'audio/pcmu' },
              turn_detection: { type: 'server_vad' },
            },
            output: {
              format: { type: 'audio/pcmu' },
              voice: OPENAI_VOICE,
            },
          },
          instructions: SYSTEM_MESSAGE,
        },
      });
    };

    const maybeSendInitialGreeting = () => {
      if (greetingSent || !sessionReady || !streamSid || !GREETING_PROMPT.trim()) {
        return;
      }
      greetingSent = true;

      sendToOpenAi({
        type: 'conversation.item.create',
        item: {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: GREETING_PROMPT.trim(),
            },
          ],
        },
      });
      sendToOpenAi({ type: 'response.create' });
    };

    const handleSpeechStarted = () => {
      if (!streamSid || !lastAssistantItem) return;

      // Stop any audio still buffered on Twilio's side immediately
      sendToTwilio({
        event: 'clear',
        streamSid,
      });

      const interruptedItemId = lastAssistantItem;
      ignoredItemId = interruptedItemId;

      if (responseStartTimestampTwilio !== null) {
        const elapsedMs = Math.max(0, latestMediaTimestamp - responseStartTimestampTwilio);
        const sentAudioMs = Math.floor(activeItemAudioBytes / PCMU_BYTES_PER_MS);
        const audioEndMs = Math.min(elapsedMs, sentAudioMs);

        if (audioEndMs > 0) {
          sendToOpenAi({
            type: 'conversation.item.truncate',
            item_id: interruptedItemId,
            content_index: 0,
            audio_end_ms: audioEndMs,
          });
        }
      }

      resetPlaybackState();
    };

    // OpenAI Realtime WebSocket lifecycle
    openAiWs.on('open', () => {
      console.log(`[OpenAI] Connected (model=${OPENAI_REALTIME_MODEL}, voice=${OPENAI_VOICE})`);
      sendSessionUpdate();
    });

    openAiWs.on('message', (rawData) => {
      try {
        const event = JSON.parse(rawData.toString());

        if (LOG_EVENT_TYPES.has(event.type)) {
          if (event.type === 'error') {
            console.error('[OpenAI Error]', JSON.stringify(event.error || event));
          } else {
            console.log(`[OpenAI] ${event.type}`);
          }
        }

        if (event.type === 'session.updated') {
          sessionReady = true;
          maybeSendInitialGreeting();
          return;
        }

        if (event.type === 'input_audio_buffer.speech_started') {
          handleSpeechStarted();
          return;
        }

        if (event.type === 'response.output_audio.delta' && event.delta && streamSid) {
          // Drop late audio chunks from a turn the caller already interrupted
          if (ignoredItemId && event.item_id === ignoredItemId) {
            return;
          }

          if (event.item_id && event.item_id !== lastAssistantItem) {
            ignoredItemId = null;
            lastAssistantItem = event.item_id;
            responseStartTimestampTwilio = latestMediaTimestamp;
            activeItemAudioBytes = 0;
            activeEndMark = null;
          }

          activeItemAudioBytes += Buffer.from(event.delta, 'base64').length;

          sendToTwilio({
            event: 'media',
            streamSid,
            media: { payload: event.delta },
          });
          return;
        }

        if (event.type === 'response.output_audio.done' && streamSid) {
          if (event.item_id && event.item_id === lastAssistantItem) {
            activeEndMark = `done:${event.item_id}`;
            sendToTwilio({
              event: 'mark',
              streamSid,
              mark: { name: activeEndMark },
            });
          }
          return;
        }

        if (event.type === 'response.done' && event.response?.status === 'cancelled') {
          resetPlaybackState();
        }
      } catch (error) {
        console.error('[OpenAI] Failed to process message:', error);
      }
    });

    openAiWs.on('close', (code, reason) => {
      console.log(`[OpenAI] Disconnected (code=${code}, reason=${reason.toString() || 'none'})`);
      closeBoth();
    });

    openAiWs.on('error', (error) => {
      console.error('[OpenAI] WebSocket error:', error.message);
      closeBoth();
    });

    // Twilio Media Stream WebSocket lifecycle
    twilioWs.on('message', (rawMessage) => {
      try {
        const data = JSON.parse(rawMessage.toString());

        switch (data.event) {
          case 'start':
            streamSid = data.start?.streamSid || null;
            latestMediaTimestamp = 0;
            ignoredItemId = null;
            resetPlaybackState();
            console.log(`[Call] Stream started (streamSid=${streamSid})`);
            maybeSendInitialGreeting();
            break;

          case 'media':
            if (typeof data.media?.timestamp === 'string' || typeof data.media?.timestamp === 'number') {
              latestMediaTimestamp = Number(data.media.timestamp) || latestMediaTimestamp;
            }
            if (data.media?.payload) {
              sendToOpenAi({
                type: 'input_audio_buffer.append',
                audio: data.media.payload,
              });
            }
            break;

          case 'mark':
            if (activeEndMark && data.mark?.name === activeEndMark) {
              resetPlaybackState();
            }
            break;

          case 'stop':
            console.log(`[Call] Stream stopped (streamSid=${streamSid})`);
            closeBoth();
            break;

          default:
            break;
        }
      } catch (error) {
        console.error('[Twilio] Failed to process message:', error);
      }
    });

    twilioWs.on('close', () => {
      console.log('[Call] Twilio Media Stream disconnected');
      closeBoth();
    });

    twilioWs.on('error', (error) => {
      console.error('[Twilio] WebSocket error:', error.message);
      closeBoth();
    });
  });
});

const port = Number(PORT);
if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  console.error(`Invalid PORT: ${PORT}`);
  process.exit(1);
}

const shutdown = async () => {
  console.log('\nShutting down server...');
  await fastify.close();
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

fastify.listen({ port, host: '0.0.0.0' }, (err, address) => {
  if (err) {
    console.error('Failed to start server:', err);
    process.exit(1);
  }
  console.log(`Server listening at ${address}`);
  console.log(`Twilio webhook URL: /incoming-call`);
});
