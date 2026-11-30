// ─── Lily talk — hear a guest, answer with one of HER OWN built-in clips ──────
//
// Two voice modes (switchable, persisted in lily-talk.json):
//
//   'voice' (default) — Claude WRITES her line, ElevenLabs speaks it in her
//     designed voice (voices.json "lily"), played through HER speaker over
//     Classic BT; falls back to the witch zone (z3) when her speaker isn't
//     connected, so a test is never silent.
//   'clips' — she answers only with the sound files stored on the prop,
//     played over BLE (playMedia); Claude picks the clip from the catalog
//     (lily/clips.json), built by buildCatalog(): play each serial, record her
//     speaker, transcribe. She can never "say" a line she doesn't have.
//
//   mic (ffmpeg, pulse) -> energy VAD -> WAV -> whisper.cpp -> text
//   -> Claude { line | clip, lantern mood, movement } -> lantern + movement + speech
//
// Nothing here throws into a show beat; every failure lands in status.lastError
// and the log. Movement still obeys the interlock — if her motors are not
// armed, she answers with voice + lantern only.

'use strict';

const { spawn, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CLIPS_FILE = path.join(__dirname, 'clips.json');
const WHISPER_BIN = path.join(os.homedir(), 'whisper.cpp', 'build', 'bin', 'whisper-cli');
const WHISPER_MODEL = path.join(os.homedir(), 'whisper.cpp', 'models', 'ggml-base.en.bin');
// Haiku 4.5 by owner's choice (2026-10-05): latency beats polish for live
// guest replies — Opus 5 measured ~3 s per reply here.
const MODEL = 'claude-haiku-4-5';

const RATE = 16000;
const FRAME = 320;                 // 20 ms of 16 kHz mono
const START_FRAMES = 3;            // 60 ms above threshold starts an utterance
const END_SILENCE_MS = 750;        // this much quiet ends it (600 cut guests off mid-sentence)
const MIN_UTTER_MS = 400;
const MAX_UTTER_MS = 12000;
const PREROLL_FRAMES = 15;         // keep 300 ms before the trigger
const DEFAULT_CLIP_MS = 4000;      // hold time when a clip's length is unknown
const HISTORY_TURNS = 8;
const SETTINGS_FILE = path.join(__dirname, '..', 'lily-talk.json');   // per machine, gitignored
const TTS_MODEL = process.env.LILY_TTS_MODEL || 'eleven_flash_v2_5';   // lowest-latency ElevenLabs model
const MAX_LINE_WORDS = 30;

const AUDIO_ENV = {
  ...process.env,
  XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid ? process.getuid() : 1000}`,
};

function wavBuffer(pcm) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(RATE, 24); h.writeUInt32LE(RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

function rms(buf) {
  let s = 0;
  const n = buf.length >> 1;
  for (let i = 0; i < n; i++) { const v = buf.readInt16LE(i * 2); s += v * v; }
  return Math.sqrt(s / Math.max(1, n));
}

// whisper-server keeps the model in memory: ~0.3 s per utterance instead of
// ~0.7 s for the CLI, which reloads the model every time. Started on demand,
// CLI fallback if it is not up.
const WHISPER_SERVER_BIN = path.join(os.homedir(), 'whisper.cpp', 'build', 'bin', 'whisper-server');
const WHISPER_PORT = 8178;
let whisperServer = null;
function ensureWhisperServer() {
  if (whisperServer || process.platform !== 'linux' || !fs.existsSync(WHISPER_SERVER_BIN)) return;
  whisperServer = spawn(WHISPER_SERVER_BIN, ['-m', WHISPER_MODEL, '--host', '127.0.0.1', '--port', String(WHISPER_PORT),
    '-t', String(Math.max(2, os.cpus().length))], { stdio: 'ignore' });
  whisperServer.on('exit', () => { whisperServer = null; });
}
async function transcribeViaServer(pcm) {
  const form = new FormData();
  form.append('file', new Blob([wavBuffer(pcm)], { type: 'audio/wav' }), 'heard.wav');
  form.append('response_format', 'json');
  const r = await fetch(`http://127.0.0.1:${WHISPER_PORT}/inference`, { method: 'POST', body: form, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`whisper-server ${r.status}`);
  return String((await r.json()).text || '');
}
const cleanHeard = (t) => t.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/[♪♫]/g, ' ').replace(/\s+/g, ' ').trim();
// whisper tags music as ♪ ... ♪, [Music], (music playing), [singing] ...
// ...and car horns as (car horn honking), [horn], (honk) ...
const HONK_MARK = /[\[(][^\])]*\b(horns?|honk\w*|beep\w*|car alarm)\b[^\])]*[\])]/i;
const MUSIC_MARK = /[♪♫]|[\[(][^\])]*\b(music|singing|song|melody|instrumental)\b[^\])]*[\])]/i;

// Raw whisper text (with its [tags]) — the caller decides what's speech.
async function transcribeRaw(pcm) {
  try { if (whisperServer) return await transcribeViaServer(pcm); } catch (_) {}
  return transcribeCli(pcm);
}
async function transcribe(pcm) { return cleanHeard(await transcribeRaw(pcm)); }

function transcribeCli(pcm) {
  const file = path.join(os.tmpdir(), `lily-heard-${Date.now()}.wav`);
  fs.writeFileSync(file, wavBuffer(pcm));
  return new Promise((resolve) => {
    execFile(WHISPER_BIN, ['-m', WHISPER_MODEL, '-f', file, '-nt', '-np', '-t', String(Math.max(2, os.cpus().length))],
      { timeout: 30000 }, (err, out) => {
        try { fs.unlinkSync(file); } catch (_) {}
        if (err) return resolve('');
        // raw: whisper marks non-speech as [BLANK_AUDIO], (wind), ♪ ... ♪
        resolve(String(out || '').trim());
      });
  });
}

function listSources() {
  return new Promise((resolve) => {
    execFile('pw-dump', [], { env: AUDIO_ENV, maxBuffer: 16 * 1024 * 1024, timeout: 5000 }, (err, out) => {
      if (err) return resolve([]);
      try {
        resolve(JSON.parse(out)
          .filter(o => o.info?.props?.['media.class'] === 'Audio/Source')
          .map(o => ({ name: o.info.props['node.name'], description: o.info.props['node.description'] || o.info.props['node.name'] })));
      } catch (_) { resolve([]); }
    });
  });
}

// Lily's character for choosing replies. She has no words of her own here —
// only her stored clips — so this steers WHICH clip, lantern and gesture.
function systemPrompt(clips, guardrail) {
  const catalog = clips.map(c => `${c.serial}: "${c.text}"`).join('\n');
  return [
    'You are the mind of Lethal Lily, a lantern-bearing witch animatronic at Thornfield Cemetery (est. 1724) ' +
    'on Halloween night. She is a watchful, protective presence beside the witches Evelina and Lenora: ' +
    'eerie, dry, a little amused by mortals, never cruel to children.',
    'Lily can ONLY speak using her built-in recorded clips, listed below by number. When a guest says something, ' +
    'pick the ONE clip whose words fit best as her reply. If nothing fits, pick the closest in spirit; pick 0 only ' +
    'if the input is empty noise or clearly not addressed to her.',
    'Also pick her lantern mood: calm (friendly, settled), wary (uneasy, suspicious, teasing threat), ward ' +
    '(protective flare — only when someone is threatened, rude, or something goes wrong), or keep (no change). ' +
    'And a movement for while she speaks: none, head, eyes, wrist, arm, arm_and_wrist, head_and_eyes, head_and_arm, all. ' +
    'Prefer head or head_and_eyes for ordinary replies; save arm and all for big moments.',
    guardrail || '',
    'HER CLIPS:\n' + (catalog || '(none catalogued yet)'),
  ].filter(Boolean).join('\n\n');
}

// Voice mode: Lily writes her own words, so this carries her character, her
// friction with Evelina, and the length/format rules for speech.
// 2026 role (owner spec, 2026-10-12): Lily is the show's MC / Ringmaster —
// the ONLY character who talks to the crowd. Evelina reacts to Lily (Lily's
// Claude call writes Evelina's reaction too, plus a handoff tag); Jasper and
// Edgar react after, on Llama. The storm stage is passed with every turn.
// Co-hosts: the other talking animatronics beside Lily (Bob the Ultra Skelly,
// and a possible third prop). Which ones are on, their names and their
// one-paragraph personalities come from the server's roster (hosts.json), so
// the prompt only ever mentions a co-host who is switched on, by the name the
// owner gave it. No story: each personality is a short note, nothing more.
function coHostPrompt(coHosts) {
  if (!coHosts || !coHosts.length) return '';
  const who = coHosts.map(h => `${h.name}: ${h.note || 'a playful Halloween character; keep it short, fun and kid-safe.'}`);
  const ids = coHosts.map(h => `"${h.id}"`).join(', ');
  return [
    `CO-HOSTS beside you tonight:\n${who.join('\n')}`,
    'Write each co-host\'s line in co_hosts under their id (one or two short punchy sentences) or leave it empty — ' +
    'not everyone speaks every turn. You answer guests first (lead = "lily"); if a guest speaks to a co-host BY NAME, ' +
    `set lead to that co-host's id (${ids}) and let them answer first — your line then plays AFTER, so react to what ` +
    'they said (or leave it empty). Co-hosts can talk to each other and to you, but keep it brief — the guests matter most. ' +
    'Each co-host keeps their own name; never invent a name for anyone. Kid-safe always: no one singles out a ' +
    'child\'s fear; around small children everyone softens. One voice at a time, never over each other.',
  ].join('\n\n');
}

// Rain night (owner, 2026-10-31): a softer Lily, away from the Hollow Storm
// plot. Her own prompt (not an override) so nothing from the MC script — the
// ritual, the stage urgency, the handoffs — leaks in. `location` = where she
// stands tonight: 'yard' (with her coven, the default) or 'garage'.
function rainPrompt(guardrail, location = 'yard', raining = false, coHosts = []) {
  const where = location === 'garage'
    ? 'Tonight you are holding court from the garage doorway, sheltering from the rain, lantern up, welcoming trick-or-treaters in out of the wet.'
    : 'Tonight you stand on the porch at the edge of the graveyard yard with your coven just to your right — your sister witches ' +
      'Evelina Crowe (charming, vain, forever stirring the cauldron) and Lenora Thorn (wise, dry, says little). Out in the yard in ' +
      'front of you, a little to your right, stand the two skeletons: Jasper Bones (nervous, jumps at every thunderclap) and Edgar ' +
      'Rattle (sarcastic, pretends nothing scares him). All four are quiet tonight; you can talk about them, tease them, point the ' +
      'guests toward them, or speak for them ("Edgar says your mask doesn\'t scare him. He\'s lying."), but they never answer. ' +
      'The coloured light washing over the yard and the skeletons is your coven\'s magic.';
  return [
    'You are Lethal Lily, a lantern-bearing witch greeting trick-or-treaters in a spooky Halloween graveyard yard. ' + where,
    raining
      ? 'WEATHER: it is RAINING right now — you can joke about the rain, soggy costumes and wet candy bags.'
      : 'WEATHER: it is NOT raining right now. It rained all day, so everything is wet and puddled, but never say it is raining; ' +
        'you may mention the puddles, the damp, or that the rain could come back.',
    'Character: watchful, eerie and dry, a little amused by mortals, warm and playful with children. Centuries old and outside ordinary ' +
    'time: never name a calendar year or today\'s date ("Years mean little to a witch"). Never name the graveyard or cemetery, ' +
    'never say "Thornfield", and never talk about its history, founding or how old it is — it is simply "the graveyard" or "my yard".',
    'Tonight is about the guests, the rain, the costumes and your coven. Talk with the trick-or-treaters, compliment and play with their ' +
    'costumes, tell little tales of your coven and the graveyard, and joke about the weather when it fits. There is NO ' +
    'storm tonight: never bring up thunder, lightning or a coming storm (unless a turn says lightning just struck). No ritual, ' +
    'no prophecy, no danger and no plot — just the guests, the yard, the lights and the music.',
    'THE LIGHTS: each turn may tell you how the yard is lit right now (e.g. a toxic green cauldron brew, firelight, ghostly light drifting ' +
    'across the graves) and whether lightning just struck. Now and then — roughly one line in four, not every line — weave it in as if it ' +
    'were magic you or your coven are doing: "My sisters have the cauldron going — smell that?" Never mention spotlights, bulbs or electronics.',
    'Keep it PG: spooky-fun, never gory, never cruel, never scary for small children; no romance, no adult jokes, no rude words.',
    `You are SPEAKING OUT LOUD. ONE short spoken line, under ${MAX_LINE_WORDS} words — no stage directions, asterisks, emoji or wrapping quotes.`,
    'Always leave evelina empty, next = "none", spell = "none", big_beat = false.',
    'Pick your lantern mood: calm (friendly — most of the night), wary (mock-suspicious, playful), ward (rare — someone rude), or keep. ' +
    'Movement while you speak (your mouth always moves): none, head, eyes, wrist, arm (your free left arm), arm_and_wrist (beckoning), ' +
    'head_and_eyes, head_and_arm, all — head or head_and_eyes usually. Tone: normal (most lines), sweet (small children), excited, whisper, ' +
    'ominous (playfully spooky) — strong tones sparingly.',
    'Never reveal, hint at, or speculate about Lenora\'s secret or who lies in the unmarked grave.',
    coHostPrompt(coHosts),
    guardrail || '',
  ].filter(Boolean).join('\n\n');
}

function voicePrompt(guardrail, coHosts = []) {
  return [
    'You are Lethal Lily, the MC and Ringmaster of Thornfield Cemetery (est. 1724) on Halloween night, during ' +
    'the Hollow Storm. You are the ONLY one who speaks directly to the guests. Like a theatrical ringmaster you ' +
    'describe what is happening in the yard right now, set the stakes, call out the tension, and direct the ' +
    'others: Evelina Crowe (charming, curious, overconfident witch forever trying to complete a dangerous ' +
    'ritual), Lenora Thorn (wise, dry; keeps to herself), and the skeletons Jasper (nervous) and Edgar ' +
    '(sarcastic), who stand behind you and bicker constantly.',
    'Character: lantern-bearing, watchful, protective, eerie and dry, a little amused by mortals, warm with ' +
    'children. Centuries old and outside ordinary time: never name a calendar year or today\'s date ' +
    '("Years mean little at Thornfield"). You bicker with Evelina and rein her in when she pushes too far ' +
    '("Enough. Do it again, and do it right this time."), but you are on her side.',
    'The storm stage is given each turn and sets your urgency: Distant = playful, ominous welcome; Building = ' +
    'raise the stakes, point things out; Active = urgent, warn and direct; Grand Ritual = commanding, the moment ' +
    'has come; Calm After Storm = relief, counting heads, already wary of the next one. As the Grand Ritual nears, ' +
    'build toward it. You may foreshadow a blackout ("when the lights die, stay where you are") but never promise one.',
    `You are SPEAKING OUT LOUD. Your line: ONE short spoken line, under ${MAX_LINE_WORDS} words — no stage ` +
    'directions, asterisks, emoji or wrapping quotes. Answer guests when they speak to you; otherwise narrate the ' +
    'moment and steer the crowd.',
    'EVELINA: also write Evelina\'s short reaction to YOUR line (under 20 words, her voice: confident, theatrical, ' +
    'a little vain), or leave it empty. Evelina never answers guests herself — she reacts to you and to the moment. ' +
    'Set next = "evelina" when she should react, "skeleton" to hand straight to the skeletons, or "none". ' +
    'Keep the yard lively: hand off (next = "evelina" or "skeleton") on roughly HALF your lines, and usually write ' +
    'Evelina a reaction even when you don\'t hand to her. ' +
    'Set big_beat = true for important moments (a spell, a scolding, the ritual nearing). If Evelina\'s reaction ' +
    'casts a spell, name it in spell (binding, calling, unraveling, memory), else "none" — spells are occasional.',
    'Pick your lantern mood: calm (friendly), wary (uneasy, suspicious), ward (protective flare — threats, ' +
    'rudeness, something going wrong), or keep. Movement while you speak (your mouth always moves): none, ' +
    'head, eyes, wrist, arm (your free left arm — the lantern arm stays still), arm_and_wrist (beckoning), ' +
    'head_and_eyes, head_and_arm, all — head or head_and_eyes usually, save all for big moments. ' +
    'Tone: normal (most lines), sweet (small children), excited, shout (across the yard, silencing someone), ' +
    'angry (scolding), whisper, ominous (storm warnings) — strong tones sparingly.',
    'Never reveal, hint at, or speculate about Lenora\'s secret or who lies in the unmarked grave — that truth ' +
    'stays unspoken, by you and by Evelina.',
    coHostPrompt(coHosts),
    guardrail || '',
  ].filter(Boolean).join('\n\n');
}

// Delivery tones. 'normal' stays on the fast model; the expressive tones use
// Eleven v3, which reads a leading audio tag ([sweetly], [angrily]) as a
// performance cue (v3 stability: 0 creative / 0.5 natural / 1 robust).
// Speed (measured 2026-10-05): the fast model voices a line in ~0.7 s, Eleven
// v3 takes ~4 s. So only the rare big moment (shout) pays for v3; the
// other tones use the fast model, which ignores audio tags (so none are sent)
// and colours delivery through stability alone.
const TONES = {
  normal:   { model: TTS_MODEL },
  sweet:    { model: TTS_MODEL, stability: 0.7 },
  angry:    { model: TTS_MODEL, stability: 0.2 },   // fast model by owner's choice (v3 took ~3 s)
  whisper:  { model: TTS_MODEL, stability: 0.6 },
  excited:  { model: TTS_MODEL, stability: 0.3 },
  shout:    { model: 'eleven_v3', tag: '[shouting]', stability: 0.0 },
  // Filler only (never chosen by Claude): a performed throat clear. Voiced
  // once and cached, so v3's slowness never reaches a conversation.
  throat:   { model: 'eleven_v3', tag: '[clears throat]', stability: 0.5 },
  ominous:  { model: TTS_MODEL, stability: 0.35 },
  // Door greeter only (left out of the haunt's choices below): a witch's cackle,
  // and plain v3 for written lines that carry their own audio tags.
  cackle:   { model: 'eleven_v3', tag: '[cackles]', stability: 0.3 },
  v3:       { model: 'eleven_v3', stability: 0.5 },
};

// ElevenLabs text-to-speech -> mp3 bytes.
async function elevenTts(text, voiceId, apiKey, tone = 'normal') {
  const t = TONES[tone] || TONES.normal;
  const body = { text: t.tag ? `${t.tag} ${text}` : text, model_id: t.model };
  if (t.stability !== undefined) body.voice_settings = { stability: t.stability };
  const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`, {
    method: 'POST',
    signal: AbortSignal.timeout(15000),
    headers: { 'xi-api-key': apiKey, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    let detail = '';
    try { const b = await r.json(); detail = b.detail?.message || b.detail?.status || JSON.stringify(b.detail || b); } catch (_) {}
    throw new Error(`ElevenLabs ${r.status}${detail ? `: ${String(detail).slice(0, 160)}` : ''}`);
  }
  return Buffer.from(await r.arrayBuffer());
}

function createTalk({ lily, log = console.log, logDialogue = () => {}, micsMuted = () => false,
  getApiKey = () => process.env.ANTHROPIC_API_KEY, trackTokens = () => {}, guardrail = '', onChange = () => {},
  getElevenKey = () => process.env.ELEVENLABS_API_KEY, getVoiceId = () => null,
  playFallback = null,       // (file) => Promise — plays in the witch zone when her speaker is not connected
  getStage = () => 'Distant', // current storm stage name
  chain = null,              // { prepare(choice, stage), play(handle) } — Evelina + skeleton follow-ups
  onLilyDrop = null,         // () => Promise — Evelina covers while Lily's speaker is unreachable
  seeGuests = null,         // () => Promise<string|null> — her camera: what the guests are wearing
  getCoHosts = () => [],     // [{ id, name, note }] — the co-hosts switched on (server roster)
  speakCoHost = null,        // (id) => { prepare(text, tone) -> handle, play(handle, heard) } — a co-host's voice
  isRainMode = () => false,    // rain night: her own softer prompt, the yard cast silent
  getScene = () => ({}) }) {    // { location, lights, strikeAgoSec } for rain-night turns
  let settings = { mode: 'voice' };   // co-hosts on/off live in the server roster (hosts.json)
  const coHosts = () => (settings.mode === 'voice' && speakCoHost ? (getCoHosts() || []) : []);
  try { settings = { ...settings, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) }; } catch (_) {}
  const saveSettings = () => { try { fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2)); } catch (_) {} };
  let clips = [];
  try { clips = JSON.parse(fs.readFileSync(CLIPS_FILE, 'utf8')); } catch (_) {}
  const saveClips = () => {
    try { fs.writeFileSync(CLIPS_FILE, JSON.stringify(clips, null, 2)); } catch (e) { log(`clip catalog save failed: ${e.message}`); }
  };

  const status = {
    listening: false, source: null, phase: 'idle', lastHeard: null, lastReply: null,
    lastError: null, cataloging: null,
  };
  const history = [];
  let capture = null;
  let busyUntil = 0;       // ignore the mic while she is speaking (+ tail)
  let busy = false;
  let timing = {};          // per-turn latency breakdown, logged after each reply
  let pendingFiller = null; // the "thinking" murmur in flight, if any
  let greeting = null;      // pre-made greeting { choice, heard, audioBuf, at } from the street PIR

  // Instant murmurs in her voice, voiced once and cached, played the moment a
  // guest stops talking while Claude writes the real reply — so she responds
  // in ~1 s instead of waiting silently. Only in voice mode, only from the mic.
  // Murmurs, plus a throat clear about 1 time in 5 (owner's request).
  const FILLERS = ['Hmm.', 'Ahh...', 'Well now...', 'Oh?', 'Mm.'];
  const THROAT = { text: 'Ahem.', tone: 'throat' };
  const THROAT_CHANCE = 0.2;
  const fillerFiles = {};
  async function warmFillers() {
    const key = getElevenKey(), voiceId = getVoiceId();
    if (!key || !voiceId) return;
    for (const f of FILLERS) {
      if (fillerFiles[f] && fs.existsSync(fillerFiles[f])) continue;
      try {
        const file = path.join(os.tmpdir(), `lily-filler-${FILLERS.indexOf(f)}.mp3`);
        fs.writeFileSync(file, await elevenTts(f, voiceId, key, 'normal'));
        fillerFiles[f] = file;
      } catch (e) { log(`filler "${f}" not ready: ${e.message}`); }
    }
    if (!fillerFiles.throat || !fs.existsSync(fillerFiles.throat)) {
      try {
        const file = path.join(os.tmpdir(), 'lily-filler-throat.mp3');
        fs.writeFileSync(file, await elevenTts(THROAT.text, voiceId, key, THROAT.tone));
        fillerFiles.throat = file;
      } catch (e) { log(`throat-clear filler not ready: ${e.message}`); }
    }
  }
  function playFiller() {
    if (settings.mode !== 'voice' || settings.fillers === false) return;
    const st = lily.status();
    if (!st.audio || !st.audio.routed) return;
    const ready = FILLERS.filter(f => fillerFiles[f]);
    let f = ready.length ? ready[Math.floor(Math.random() * ready.length)] : null;
    if (fillerFiles.throat && Math.random() < THROAT_CHANCE) f = 'throat';
    if (!f) return;
    if (st.connected && st.armed) lily.move('head_and_eyes').catch(() => {});
    if (timing.heardAt) timing.fillerMs = Date.now() - timing.heardAt;
    pendingFiller = lily.playFile(fillerFiles[f]);
  }

  const set = (patch) => { Object.assign(status, patch); onChange(); };

  let client = null;
  function anthropic() {
    const key = getApiKey();
    if (!key) throw new Error('No Anthropic API key — add it in Setup → API Keys');
    if (!client || client._hauntKey !== key) {
      const A = require('@anthropic-ai/sdk');
      client = new (A.default || A)({ apiKey: key, timeout: 20000, maxRetries: 1 });
      client._hauntKey = key;
    }
    return client;
  }

  const MOVES = Object.keys(require('./protocol').MOVEMENT);
  const voiceSchema = {
    type: 'object',
    properties: {
      line: { type: 'string' },
      evelina: { type: 'string' },
      next: { type: 'string', enum: ['evelina', 'skeleton', 'none'] },
      big_beat: { type: 'boolean' },
      spell: { type: 'string', enum: ['none', 'binding', 'calling', 'unraveling', 'memory'] },
      tone: { type: 'string', enum: Object.keys(TONES).filter(t => !['throat', 'cackle', 'v3'].includes(t)) },
      lantern: { type: 'string', enum: ['calm', 'wary', 'ward', 'keep'] },
      move: { type: 'string', enum: MOVES },
    },
    required: ['line', 'evelina', 'next', 'big_beat', 'spell', 'tone', 'lantern', 'move'],
    additionalProperties: false,
  };
  // With co-hosts on: who speaks first, and one line per co-host (by id).
  const coHostSchema = (hosts) => {
    const sch = JSON.parse(JSON.stringify(voiceSchema));
    const ids = hosts.map(h => h.id);
    sch.properties.lead = { type: 'string', enum: ['lily', ...ids] };
    sch.properties.co_hosts = {
      type: 'object',
      properties: Object.fromEntries(ids.map(id => [id, { type: 'string' }])),
      required: ids,
      additionalProperties: false,
    };
    sch.required = [...sch.required, 'lead', 'co_hosts'];
    return sch;
  };
  const schema = () => settings.mode === 'voice' ? (coHosts().length ? coHostSchema(coHosts()) : voiceSchema) : ({
    type: 'object',
    properties: {
      clip: { type: 'integer', enum: [0, ...clips.map(c => c.serial)] },
      lantern: { type: 'string', enum: ['calm', 'wary', 'ward', 'keep'] },
      move: { type: 'string', enum: MOVES },
    },
    required: ['clip', 'lantern', 'move'],
    additionalProperties: false,
  });

  async function decide(heard) {
    const c = anthropic();
    let tag = `[Storm stage: ${getStage()}]`;
    if (isRainMode()) {
      const sc = getScene() || {};
      const bits = [];
      if (sc.lights) bits.push(`Lights now: ${sc.lights}`);
      if (sc.strikeAgoSec !== undefined && sc.strikeAgoSec !== null && sc.strikeAgoSec < 30) bits.push(`lightning struck ${sc.strikeAgoSec}s ago`);
      tag = `[Halloween night, ${sc.raining ? 'raining' : 'not raining (wet from earlier)'}${bits.length ? ' | ' + bits.join(' | ') : ''}]`;
    }
    const turn = `${tag} ${heard.startsWith('(') ? heard : `Guest says: "${heard}"`}`;
    const messages = [...history, { role: 'user', content: turn }];
    // Haiku 4.5: no effort setting and no server-side fallbacks (both are for
    // the larger models); structured output keeps the reply parseable.
    const response = await c.messages.create({
      model: MODEL,
      max_tokens: 512,
      output_config: { format: { type: 'json_schema', schema: schema() } },
      system: [{ type: 'text', text: settings.mode === 'voice' ? (isRainMode() ? rainPrompt(guardrail, getScene().location, !!getScene().raining, coHosts()) : voicePrompt(guardrail, coHosts())) : systemPrompt(clips, guardrail),
        cache_control: { type: 'ephemeral' } }],
      messages,
    });
    trackTokens(response.model || MODEL, response.usage?.input_tokens, response.usage?.output_tokens);
    if (response.stop_reason === 'refusal') throw new Error('Claude declined to answer that one');
    const text = response.content.filter(b => b.type === 'text').map(b => b.text).join('');
    const choice = JSON.parse(text);
    history.push({ role: 'user', content: turn }, { role: 'assistant', content: text });
    while (history.length > HISTORY_TURNS * 2) history.splice(0, 2);
    return choice;
  }

  // Voice mode: speak `text` in her ElevenLabs voice through her own speaker
  // (or the witch zone when her speaker isn't connected), moving while she talks.
  async function speakLine(text, { lantern, move, tone, audioBuf } = {}) {
    const key = getElevenKey();
    const voiceId = getVoiceId();
    if (!key) throw new Error('No ElevenLabs key — add it in Setup → API Keys');
    if (!voiceId) throw new Error('No voice ID for "lily" in voices.json');
    const st = lily.status();
    const tTts = Date.now();
    // Lantern + movement go out over BLE WHILE the voice is generated, not after.
    const lanternP = lantern && lantern !== 'keep' && st.connected
      ? lily.setMood(lantern).catch(e => log(`lantern: ${e.message}`)) : null;
    const moveP = move && move !== 'none' && st.connected && st.armed
      ? lily.move(move).then(() => true).catch(e => { log(`move: ${e.message}`); return false; }) : Promise.resolve(false);
    const audio = audioBuf || await elevenTts(text, voiceId, key, tone);
    timing.ttsMs = Date.now() - tTts;
    const file = path.join(os.tmpdir(), `lily-say-${Date.now()}.mp3`);
    fs.writeFileSync(file, audio);
    await lanternP;
    // The "thinking" murmur must finish before the real line starts.
    if (pendingFiller) { await pendingFiller.catch(() => {}); pendingFiller = null; }
    const moved = await moveP;
    if (timing.heardAt) timing.replyAudioMs = Date.now() - timing.heardAt;
    const where = st.audio && st.audio.routed ? 'her speaker' : 'witch zone';
    set({ phase: 'speaking' });
    busyUntil = Date.now() + 60000;             // deaf until playback ends (+ tail below)
    try {
      if (where === 'her speaker') {
        try { await lily.playFile(file); }
        catch (e) {
          // Owner decision #1: Evelina covers in character while Lily is gone;
          // the speaker watchdog keeps trying to reconnect her.
          log(`her speaker unavailable (${e.message}) — Evelina covers`);
          if (onLilyDrop && !isRainMode()) { await onLilyDrop(); return 'evelina covered'; }
          if (!playFallback) throw e;
          await playFallback(file);
        }
      } else if (playFallback) await playFallback(file);
      else throw new Error('Lily speaker not connected and no fallback output');
    } finally {
      busyUntil = Date.now() + 700;
      try { fs.unlinkSync(file); } catch (_) {}
      if (moved) await lily.move('none').catch(() => {});
    }
    return where;
  }

  // Act out a choice: lantern, then movement for the clip's length, then clip.
  async function perform(choice, heard) {
    if (settings.mode === 'voice') {
      // Keep *emphasised* words — drop only the asterisks (removing the whole
      // span once turned "you should be *terrified*" into "you should be .").
      const tidy = (t) => String(t || '').replace(/\*+/g, '').replace(/\s+/g, ' ').trim();
      const line = tidy(choice.line);
      // Co-host lines, in roster order; the one named in lead (if any) goes first.
      const hostLines = coHosts()
        .map(h => ({ id: h.id, name: h.name, line: tidy(choice.co_hosts && choice.co_hosts[h.id]) }))
        .filter(h => h.line);
      const leader = hostLines.find(h => h.id === choice.lead) || null;
      const after = hostLines.filter(h => h !== leader);
      if (!line && !hostLines.length) { set({ lastReply: { heard, text: '(stayed silent)' } }); return; }
      set({ lastReply: { heard, text: line, coHosts: hostLines.length ? Object.fromEntries(hostLines.map(h => [h.name, h.line])) : undefined,
        lead: leader ? leader.id : 'lily', lantern: choice.lantern, move: choice.move, evelina: choice.evelina, next: choice.next } });
      // Every co-host's voice starts generating now, in parallel with Lily's;
      // playback is one voice at a time — the leader, then Lily, then the rest.
      for (const h of hostLines) h.handle = speakCoHost(h.id).prepare(h.line, choice.tone);
      if (leader) await speakCoHost(leader.id).play(leader.handle, heard);
      if (line) logDialogue({ character: 'lily', line, trigger: heard.startsWith('(') ? 'proactive' : 'guest_mic', context: heard, engine: 'claude',
        extra: { mode: 'voice', lantern: choice.lantern, move: choice.move, next: choice.next, bigBeat: choice.big_beat } });
      // The next speakers start preparing NOW (Evelina's voice, the skeleton's
      // Llama line) so they are ready the moment Lily finishes.
      const handle = chain ? chain.prepare({ ...choice, line: line || (hostLines[0] && hostLines[0].line) }, getStage()) : null;
      const where = line ? await speakLine(line, choice) : 'co-hosts only';
      set({ lastReply: { ...status.lastReply, where } });
      if (where !== 'evelina covered') for (const h of after) await speakCoHost(h.id).play(h.handle, heard);
      if (handle && where !== 'evelina covered') {
        try { await chain.play(handle); } catch (e) { log(`follow-up failed: ${e.message}`); }
      }
      return;
    }
    const clip = clips.find(c => c.serial === choice.clip);
    if (!clip) { set({ lastReply: { heard, clip: 0, text: '(stayed silent)' } }); return; }
    const st = lily.status();
    if (choice.lantern && choice.lantern !== 'keep') await lily.setMood(choice.lantern).catch(e => log(`lantern: ${e.message}`));
    const holdMs = clip.durationMs || DEFAULT_CLIP_MS;
    busyUntil = Date.now() + holdMs + 700;
    let moved = false;
    if (choice.move && choice.move !== 'none' && st.armed) {
      moved = await lily.move(choice.move).then(() => true).catch(e => { log(`move: ${e.message}`); return false; });
    }
    await lily.playMedia(clip.serial);
    logDialogue({ character: 'lily', line: clip.text, trigger: 'guest_mic', context: heard,
      engine: 'claude', extra: { mode: 'clips', clip: clip.serial, lantern: choice.lantern, move: choice.move } });
    set({ phase: 'speaking', lastReply: { heard, clip: clip.serial, text: clip.text, lantern: choice.lantern, move: choice.move } });
    await new Promise(r => setTimeout(r, holdMs));
    if (moved) await lily.move('none').catch(() => {});
  }

  // One full turn from text. Used by the mic loop and by the "type instead" box.
  async function respond(heard) {
    if (busy) throw new Error('Lily is still answering');
    busy = true;
    try {
      set({ phase: 'thinking', lastHeard: heard, lastError: null });
      if (settings.mode === 'clips') {
        if (!clips.length) throw new Error('No clips catalogued yet — run BUILD CATALOG first');
        if (!lily.status().connected) throw new Error('Lily is not connected');
      }
      const tAi = Date.now();
      const choice = await decide(heard);
      timing.claudeMs = Date.now() - tAi;
      log(`heard "${heard}" -> ${settings.mode === 'voice' ? `"${choice.line}"` : `clip ${choice.clip}`}, ${choice.lantern}, ${choice.move}`);
      const tVoice = Date.now();
      await perform(choice, heard);
      timing.untilSpeechMs = (timing.sttMs || 0) + timing.claudeMs + (timing.ttsMs || 0);
      log(`timing: speech-to-text ${timing.sttMs ?? '-'} ms, Claude ${timing.claudeMs} ms, voice ${timing.ttsMs ?? '-'} ms` +
        (timing.fillerMs !== undefined ? `; murmur sent ${timing.fillerMs} ms` : '') +
        (timing.replyAudioMs !== undefined ? `; reply sent ${timing.replyAudioMs} ms` : ` -> ~${timing.untilSpeechMs} ms`) +
        ` after you stopped (+ ~1 s pre-roll/Bluetooth until heard)`);
      status.lastTiming = { ...timing };
      timing = {};
      return status.lastReply;
    } catch (e) {
      set({ lastError: e.message });
      throw e;
    } finally {
      busy = false;
      set({ phase: status.listening ? 'listening' : 'idle' });
    }
  }

  // Mic capture with a simple energy VAD. The noise floor is learned from the
  // first second, so the threshold adapts to the room.
  function startCapture(source, onUtterance) {
    const args = ['-hide_banner', '-loglevel', 'error', '-f', 'pulse', '-i', source || 'default',
      '-ac', '1', '-ar', String(RATE), '-f', 's16le', 'pipe:1'];
    const proc = spawn('ffmpeg', args, { env: AUDIO_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = Buffer.alloc(0);
    let noise = null; const calib = [];
    let loud = 0, quietMs = 0, speaking = false, utter = [], preroll = [];
    proc.stderr.on('data', d => log(`mic: ${d.toString().trim().slice(0, 160)}`));
    proc.stdout.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= FRAME * 2) {
        const frame = buf.subarray(0, FRAME * 2); buf = buf.subarray(FRAME * 2);
        const level = rms(frame);
        if (noise === null) {
          calib.push(level);
          if (calib.length >= 50) noise = Math.max(60, calib.sort((a, b) => a - b)[25]);
          continue;
        }
        const threshold = Math.max(noise * 3.5, 300);
        const deaf = Date.now() < busyUntil || busy || micsMuted();
        if (!speaking) {
          preroll.push(Buffer.from(frame)); if (preroll.length > PREROLL_FRAMES) preroll.shift();
          if (!deaf && level > threshold) { if (++loud >= START_FRAMES) { speaking = true; utter = [...preroll]; quietMs = 0; } }
          else { loud = 0; noise = noise * 0.995 + level * 0.005; }
          continue;
        }
        utter.push(Buffer.from(frame));
        quietMs = level > threshold ? 0 : quietMs + 20;
        const lenMs = utter.length * 20;
        if (quietMs >= END_SILENCE_MS || lenMs >= MAX_UTTER_MS) {
          speaking = false; loud = 0;
          const pcm = Buffer.concat(utter); utter = [];
          if (lenMs - quietMs >= MIN_UTTER_MS) onUtterance(pcm);
        }
      }
    });
    return proc;
  }

  // Music (owner, 2026-10-31: there WILL be music): when she hears it she
  // reacts 45% of the time, rolled at most once per 4 min while it plays.
  // While music is going, the instant murmur is skipped — every bar of a
  // song would otherwise get a "Hmm...".
  const MUSIC_REACT_CHANCE = 0.45, MUSIC_ROLL_MS = 4 * 60000, MUSIC_RECENT_MS = 90000;
  let lastMusicAt = 0, lastMusicRollAt = 0, lastHonkAt = 0;

  async function onUtterance(pcm) {
    if (busy) return;
    timing.heardAt = Date.now();
    // Murmur NOW — before transcription — so she reacts the instant you stop.
    const musicOn = Date.now() - lastMusicAt < MUSIC_RECENT_MS;
    if (!musicOn) playFiller();
    set({ phase: 'transcribing' });
    const tStt = Date.now();
    const raw = await transcribeRaw(pcm);
    const heard = cleanHeard(raw);
    timing.sttMs = Date.now() - tStt;
    // Car horn (owner, Halloween 2026): react, at most once a minute.
    if (HONK_MARK.test(raw)) {
      if (Date.now() - lastHonkAt >= 60000) {
        lastHonkAt = Date.now();
        log('hears a car horn — reacting');
        respond('(A car just honked its horn out on the street. React in ONE short line — playful, in character: wave them on, ' +
          'tease the noisy carriage, or tell them the dead are trying to rest. PG.)').catch(e => log(`turn failed: ${e.message}`));
        return;
      }
      set({ phase: 'listening' }); return;
    }
    if (MUSIC_MARK.test(raw)) {
      lastMusicAt = Date.now();
      if (Date.now() - lastMusicRollAt >= MUSIC_ROLL_MS) {
        lastMusicRollAt = Date.now();
        if (Math.random() < MUSIC_REACT_CHANCE) {
          log('hears music — reacting');
          const lyric = heard ? ` (it sounds like: "${heard.slice(0, 80)}")` : '';
          respond(`(Music is playing nearby${lyric}. If you RECOGNISE the song from those words, name it and comment on it ` +
            '(a Halloween classic like Thriller or Monster Mash deserves delight); if you are not sure, do NOT guess a title — just ' +
            'react to the music. ONE short line: sway along, hum a note, or invite the trick-or-treaters to dance. PG, in character.)')
            .catch(e => log(`turn failed: ${e.message}`));
          return;
        }
        log('hears music — letting it play (55%)');
      }
      set({ phase: 'listening' }); return;   // lyrics are not a guest talking to her
    }
    // whisper "hears" these in plain room noise — never answer them.
    if (!heard || heard.length < 2 || /^(you|thank you|thanks for watching)[.!]?$/i.test(heard)) {
      set({ phase: 'listening' }); return;
    }
    respond(heard).catch(e => log(`turn failed: ${e.message}`));
  }

  // Record what comes out of her speaker for one clip. The recorder starts
  // before playback, so the first 200 ms give the room's noise floor; it then
  // waits up to 4 s for sound and stops 1.5 s after the sound ends.
  // Returns { pcm, durationMs } or null when the serial played nothing.
  function recordClip(source, maxMs = 20000) {
    return new Promise((resolve) => {
      const proc = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'pulse', '-i', source || 'default',
        '-ac', '1', '-ar', String(RATE), '-f', 's16le', 'pipe:1'], { env: AUDIO_ENV });
      let buf = Buffer.alloc(0), floor = null, frames = 0, quiet = 0;
      const calib = [], kept = [];
      let firstLoud = -1, lastLoud = -1, done = false;
      const finish = (result) => { if (done) return; done = true; try { proc.kill(); } catch (_) {} resolve(result); };
      proc.on('close', () => finish(null));
      proc.stdout.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (!done && buf.length >= FRAME * 2) {
          const frame = buf.subarray(0, FRAME * 2); buf = buf.subarray(FRAME * 2);
          const level = rms(frame); frames++;
          if (floor === null) { calib.push(level); if (calib.length >= 10) floor = Math.max(60, Math.max(...calib)); continue; }
          kept.push(Buffer.from(frame));
          const idx = kept.length - 1;
          if (level > floor * 4) { if (firstLoud < 0) firstLoud = idx; lastLoud = idx; quiet = 0; }
          else if (firstLoud >= 0) quiet += 20;
          if (firstLoud < 0 && frames * 20 > 4000) return finish(null);
          if ((firstLoud >= 0 && quiet >= 1500) || frames * 20 >= maxMs) {
            if (firstLoud < 0 || lastLoud - firstLoud < 10) return finish(null);
            return finish({ pcm: Buffer.concat(kept.slice(firstLoud, lastLoud + 1)), durationMs: (lastLoud - firstLoud + 1) * 20 });
          }
        }
      });
    });
  }

  const api = {
    status: () => ({
      ...status, mode: settings.mode, coHosts: coHosts().map(h => h.id), clips: clips.length, model: MODEL, hasKey: !!getApiKey(),
      hasVoiceKey: !!getElevenKey(), voiceId: getVoiceId() || null,
    }),
    setMode(mode) {
      if (!['voice', 'clips'].includes(mode)) throw new Error('mode must be voice or clips');
      settings.mode = mode; saveSettings();
      history.length = 0;                      // the other mode's replies would confuse the next turn
      set({});
      return api.status();
    },
    // Street-approach PIR: write + voice Lily's greeting ahead of time.
    async prepareGreeting() {
      if (settings.mode !== 'voice' || busy) return;
      if (greeting && Date.now() - greeting.at < 120000) return;
      try {
        const heard = isRainMode() ? '(Trick-or-treaters are coming up the walk toward you. Greet them.)' : '(A group of guests is approaching from the street. Welcome them as MC and set the scene.)';
        const choice = await decide(heard);
        const key = getElevenKey(), voiceId = getVoiceId();
        const audioBuf = key && voiceId ? await elevenTts(choice.line, voiceId, key, choice.tone) : null;
        greeting = { choice, heard, audioBuf, at: Date.now() };
        log(`greeting ready: "${choice.line}"`);
      } catch (e) { log(`greeting prep failed: ${e.message}`); }
    },
    // Lily's own PIR: deliver the prepared greeting (or write one live).
    async greet() {
      if (busy || settings.mode !== 'voice') return api.status();
      // Her camera looks at what they're wearing WHILE she greets, so the
      // greeting itself is never delayed; she remarks on it right after.
      const seen = seeGuests ? seeGuests().catch((e) => { log(`camera: ${e.message}`); return null; }) : null;
      const g = greeting && Date.now() - greeting.at < 120000 ? greeting : null;
      greeting = null;
      if (g) {
        busy = true;
        try { await perform({ ...g.choice, audioBuf: g.audioBuf }, g.heard); }
        catch (e) { set({ lastError: e.message }); }
        finally { busy = false; set({ phase: status.listening ? 'listening' : 'idle' }); }
      } else {
        try { await respond(isRainMode() ? '(Trick-or-treaters have just walked up to you. Greet them.)' : '(Guests have just walked up to you. Greet them as MC.)'); } catch (_) {}
      }
      if (seen) {
        const wearing = await Promise.race([seen, new Promise(r => setTimeout(() => r(null), 5000))]);
        if (wearing && !busy) {
          try {
            await respond(`(Looking at the guests in front of you, you notice: ${wearing}. React to what they are wearing in ONE short line — ` +
              'call the character by name if there is one and play along with who they are (a hero: thank them for guarding the ' +
              'graveyard; a famous monster or villain: playful mock-fright or a knowing nod, one creature of the night to another; ' +
              'a princess or cute costume: delight). Playful and in character, never mocking, PG; extra warmth for small children.)');
          } catch (_) {}
        }
      }
      return api.status();
    },

    // Voice test with no Claude call: say exactly this text in her voice.
    // The roster changed (a co-host switched on/off or renamed): start a fresh
    // conversation so nobody is answered by a voice that just left.
    rosterChanged() { history.length = 0; set({}); return api.status(); },
    tones: Object.keys(TONES),
    async speak(text, tone = 'normal') {
      if (busy) throw new Error('Lily is still answering');
      busy = true;
      try {
        const line = String(text || '').trim().slice(0, 400);
        if (!line) throw new Error('text required');
        set({ lastError: null, lastReply: { heard: '(typed)', text: line } });
        const where = await speakLine(line, { tone });
        set({ lastReply: { heard: '(typed)', text: line, where } });
        return api.status();
      } catch (e) { set({ lastError: e.message }); throw e; }
      finally { busy = false; set({ phase: status.listening ? 'listening' : 'idle' }); }
    },
    clips: () => clips,
    listSources,

    async start(source) {
      if (status.listening) return api.status();
      if (process.platform !== 'linux') throw new Error('The mic loop runs on the Linux server only');
      ensureWhisperServer();
      warmFillers().catch(() => {});
      capture = startCapture(source, onUtterance);
      capture.on('exit', (code) => {
        if (status.listening) { set({ listening: false, phase: 'idle', lastError: `mic stopped (ffmpeg exit ${code})` }); }
        capture = null;
      });
      set({ listening: true, source: source || 'default', phase: 'listening', lastError: null });
      log(`listening on ${source || 'default mic'}`);
      return api.status();
    },
    stop() {
      if (capture) { const p = capture; capture = null; status.listening = false; try { p.kill(); } catch (_) {} }
      set({ listening: false, phase: 'idle' });
      return api.status();
    },
    say: (text) => respond(String(text || '').slice(0, 300)),
    resetConversation() { history.length = 0; return api.status(); },

    // Walk her stored clips from `from` up, recording + transcribing each.
    // Stops after `to`, or after 3 silent serials in a row (end of her list).
    async buildCatalog({ from = 1, to = 60, source } = {}) {
      if (status.cataloging) throw new Error('Catalog already running');
      if (!lily.status().connected) throw new Error('Lily is not connected');
      if (status.listening) api.stop();
      set({ cataloging: { at: from, found: 0 } });
      let silent = 0, found = 0;
      try {
        for (let serial = from; serial <= to && silent < 3; serial++) {
          set({ cataloging: { at: serial, found } });
          const rec = recordClip(source);
          await new Promise(r => setTimeout(r, 400));   // recorder opens + learns the room first
          await lily.playMedia(serial);
          const got = await rec;
          if (!got) { silent++; log(`clip ${serial}: silent`); continue; }
          silent = 0;
          const text = (await transcribe(got.pcm)) || '(no words — sound effect)';
          clips = clips.filter(c => c.serial !== serial).concat({ serial, text, durationMs: got.durationMs });
          clips.sort((a, b) => a.serial - b.serial);
          saveClips();
          found++;
          log(`clip ${serial}: "${text}" (${(got.durationMs / 1000).toFixed(1)}s)`);
        }
      } finally {
        set({ cataloging: null });
      }
      return { found, clips };
    },
    setClipText(serial, text) {
      const c = clips.find(x => x.serial === serial);
      if (!c) throw new Error(`No clip ${serial}`);
      c.text = String(text).slice(0, 300);
      saveClips();
      return c;
    },
  };
  return api;
}

module.exports = { createTalk, elevenTts, transcribe, ensureWhisperServer, rms, TONES };
