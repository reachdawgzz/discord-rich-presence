const {
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType
} = require('@discordjs/voice');
const { spawn } = require('child_process');
const path = require('path');
const ffmpegPath = require('ffmpeg-static');
const {
  attachAudioPlayer,
  getVoiceConnection,
  isVoiceReady
} = require('./voiceStay');

const ytdlpBinary = path.join(
  process.cwd(),
  'node_modules',
  'yt-dlp-exec',
  'bin',
  process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'
);

const player = createAudioPlayer({
  behaviors: {
    noSubscriber: NoSubscriberBehavior.Play
  }
});

attachAudioPlayer(player);

const queue = [];
const recentQueries = [];
let currentTrack = null;
let lastPlayedTrack = null;
let activeChannel = null;
let activeFfmpeg = null;
let activeYtdlp = null;
let playingSince = 0;

// 'off' | 'track' | 'queue'
let loopMode = 'off';
let autoPlay = true;

// Customize matching queries or direct audio URLs by style/vibe
const VIBE_RECOMMENDATIONS = [
  {
    keywords: ['wave to earth', 'w2e', 'seasons', 'love.', 'bad', 'annie', 'homesick'],
    suggestions: [
      'wave to earth seasons',
      'wave to earth bad',
      'wave to earth sunny days',
      'korean indie chill acoustic'
    ]
  },
  {
    keywords: ['lofi', 'lo-fi', 'chill', 'study', 'relax', 'ambient'],
    suggestions: [
      'lofi hip hop chill beats',
      'late night lofi study',
      'soft ambient piano chill'
    ]
  },
  {
    keywords: ['acoustic', 'indie', 'folk', 'guitar', 'soft'],
    suggestions: [
      'indie acoustic guitar',
      'soft indie folk songs',
      'chill acoustic cafe'
    ]
  }
];

function killActiveProcesses() {
  if (activeYtdlp && !activeYtdlp.killed) {
    activeYtdlp.kill('SIGKILL');
    activeYtdlp = null;
  }
  if (activeFfmpeg && !activeFfmpeg.killed) {
    activeFfmpeg.kill('SIGKILL');
    activeFfmpeg = null;
  }
}

function spawnPcmFfmpeg(inputArgs) {
  const ffmpeg = spawn(ffmpegPath, [
    ...inputArgs,
    '-analyzeduration', '0',
    '-loglevel', 'warning',
    '-f', 's16le',
    '-ar', '48000',
    '-ac', '2',
    'pipe:1'
  ]);

  activeFfmpeg = ffmpeg;

  ffmpeg.stderr.on('data', (chunk) => {
    const msg = chunk.toString().trim();
    if (msg) console.error('[ffmpeg stderr]:', msg);
  });

  ffmpeg.on('error', (err) => {
    console.error('[ffmpeg spawn error]:', err);
  });

  ffmpeg.on('close', (code, signal) => {
    if (code && code !== 0 && signal !== 'SIGKILL') {
      console.error(`[ffmpeg exited]: code=${code} signal=${signal}`);
    }
  });

  return ffmpeg.stdout;
}

function createToneFfmpegStream(seconds = 8) {
  killActiveProcesses();
  return spawnPcmFfmpeg([
    '-f', 'lavfi',
    '-i', `sine=frequency=440:duration=${seconds}`
  ]);
}

function createDirectUrlFfmpegStream(inputUrl) {
  killActiveProcesses();
  return spawnPcmFfmpeg([
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_delay_max', '5',
    '-user_agent', 'Mozilla/5.0',
    '-i', inputUrl
  ]);
}

function createYtdlpPipeStream(target) {
  killActiveProcesses();

  const ytdlp = spawn(ytdlpBinary, [
    target,
    '-f', 'bestaudio/best',
    '--no-playlist',
    '--no-check-certificates',
    '-o', '-',
    '--quiet',
    '--no-warnings'
  ]);

  activeYtdlp = ytdlp;

  ytdlp.stderr.on('data', (chunk) => {
    const msg = chunk.toString().trim();
    if (msg) console.error('[yt-dlp stderr]:', msg);
  });

  ytdlp.on('error', (err) => {
    console.error('[yt-dlp spawn error]:', err);
  });

  ytdlp.on('close', (code, signal) => {
    if (code && code !== 0 && signal !== 'SIGKILL') {
      console.error(`[yt-dlp exited]: code=${code} signal=${signal}`);
    }
  });

  const ffmpeg = spawn(ffmpegPath, [
    '-i', 'pipe:0',
    '-analyzeduration', '0',
    '-loglevel', 'warning',
    '-f', 's16le',
    '-ar', '48000',
    '-ac', '2',
    'pipe:1'
  ]);

  activeFfmpeg = ffmpeg;

  ytdlp.stdout.on('error', (err) => {
    console.error('[yt-dlp stdout error]:', err);
  });

  ytdlp.stdout.pipe(ffmpeg.stdin);

  ffmpeg.stdin.on('error', () => {});

  ffmpeg.stderr.on('data', (chunk) => {
    const msg = chunk.toString().trim();
    if (msg) console.error('[ffmpeg stderr]:', msg);
  });

  ffmpeg.on('error', (err) => {
    console.error('[ffmpeg spawn error]:', err);
  });

  ffmpeg.on('close', (code, signal) => {
    if (code && code !== 0 && signal !== 'SIGKILL') {
      console.error(`[ffmpeg exited]: code=${code} signal=${signal}`);
    }
  });

  return ffmpeg.stdout;
}

function buildAutoPlayTrack(sourceTrack) {
  if (!sourceTrack || sourceTrack.isToneTest) return null;

  const basis = `${sourceTrack.title || ''} ${sourceTrack.searchQuery || ''}`.toLowerCase();
  const matchedGroup = VIBE_RECOMMENDATIONS.find((group) =>
    group.keywords.some((kw) => basis.includes(kw))
  );

  const candidates = matchedGroup
    ? matchedGroup.suggestions
    : [sourceTrack.searchQuery || sourceTrack.title].filter(Boolean);

  const nextQuery =
    candidates.find((q) => !recentQueries.includes(q.toLowerCase())) ||
    candidates[Math.floor(Math.random() * candidates.length)];

  if (!nextQuery) return null;

  recentQueries.push(nextQuery.toLowerCase());
  if (recentQueries.length > 15) recentQueries.shift();

  return buildTrackFromInput(nextQuery, 'AutoPlay', { isAutoPlay: true });
}

function buildTrackFromInput(query, requestedBy, options = {}) {
  const trimmed = query.trim();

  if (trimmed.toLowerCase() === 'testtone') {
    return {
      title: 'Test Audio Tone (440Hz)',
      url: null,
      searchQuery: 'testtone',
      requestedBy,
      isDirectAudio: false,
      isToneTest: true,
      isAutoPlay: Boolean(options.isAutoPlay)
    };
  }

  if (/^https?:\/\/.+\.(mp3|ogg|wav|m4a|flac)(\?.*)?$/i.test(trimmed)) {
    return {
      title: trimmed.split('/').pop().split('?')[0],
      url: trimmed,
      searchQuery: trimmed,
      requestedBy,
      isDirectAudio: true,
      isToneTest: false,
      isAutoPlay: Boolean(options.isAutoPlay)
    };
  }

  if (/^https?:\/\/(m\.|on\.)?soundcloud\.com\//i.test(trimmed)) {
    return {
      title: trimmed,
      url: trimmed,
      searchQuery: trimmed,
      requestedBy,
      isDirectAudio: false,
      isToneTest: false,
      isAutoPlay: Boolean(options.isAutoPlay)
    };
  }

  return {
    title: options.isAutoPlay ? `AutoPlay: ${trimmed}` : `SoundCloud: ${trimmed}`,
    url: null,
    searchQuery: trimmed,
    requestedBy,
    isDirectAudio: false,
    isToneTest: false,
    isAutoPlay: Boolean(options.isAutoPlay)
  };
}

async function playNext() {
  if (queue.length === 0) {
    if (autoPlay && lastPlayedTrack) {
      const nextAuto = buildAutoPlayTrack(lastPlayedTrack);
      if (nextAuto) {
        queue.push(nextAuto);
      }
    }
  }

  if (queue.length === 0) {
    currentTrack = null;
    killActiveProcesses();
    player.stop();
    return;
  }

  currentTrack = queue.shift();
  lastPlayedTrack = { ...currentTrack };
  console.log(`[Music] Starting: ${currentTrack.title}`);

  try {
    const connection = getVoiceConnection();
    if (!connection) {
      throw new Error('Bot is not connected to voice channel 1409163859939557429.');
    }

    if (!isVoiceReady()) {
      console.log('[Music] Waiting for voice connection to become READY...');
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    let pcmStream;
    if (currentTrack.isToneTest) {
      pcmStream = createToneFfmpegStream(8);
    } else if (currentTrack.isDirectAudio) {
      pcmStream = createDirectUrlFfmpegStream(currentTrack.url);
    } else {
      const target = currentTrack.url || `scsearch1:${currentTrack.searchQuery}`;
      pcmStream = createYtdlpPipeStream(target);
    }

    const resource = createAudioResource(pcmStream, {
      inputType: StreamType.Raw,
      inlineVolume: true
    });

    resource.volume?.setVolume(1.0);
    attachAudioPlayer(player);
    player.play(resource);

    if (activeChannel) {
      activeChannel.send(`Now playing: **${currentTrack.title}**`).catch(() => {});
    }
  } catch (err) {
    console.error('[Music Stream Error]:', err);
    if (activeChannel) {
      activeChannel.send(`Failed to play **${currentTrack.title}**: \`${err.message.slice(0, 200)}\``).catch(() => {});
    }
    currentTrack = null;
    await playNext();
  }
}

player.on(AudioPlayerStatus.Playing, () => {
  playingSince = Date.now();
  console.log('[AudioPlayer] State: PLAYING audio packets to VC');
});

player.on(AudioPlayerStatus.Idle, () => {
  const durationMs = playingSince ? Date.now() - playingSince : 0;
  playingSince = 0;
  console.log(`[AudioPlayer] State: IDLE (played for ${durationMs}ms)`);

  if (currentTrack && !currentTrack.isToneTest) {
    if (loopMode === 'track') {
      queue.unshift({ ...currentTrack });
    } else if (loopMode === 'queue') {
      queue.push({ ...currentTrack });
    }
  }

  currentTrack = null;
  playNext();
});

player.on('error', (err) => {
  console.error('[AudioPlayer Error]:', err);
  if (activeChannel && currentTrack) {
    activeChannel.send(`Playback error on **${currentTrack.title}**: \`${err.message.slice(0, 180)}\``).catch(() => {});
  }
  currentTrack = null;
  playNext();
});

async function enqueueSong(query, requestedBy, textChannel = null) {
  if (textChannel) activeChannel = textChannel;
  const track = buildTrackFromInput(query, requestedBy);
  queue.push(track);
  if (!currentTrack) await playNext();
  return track;
}

function setLoopMode(mode) {
  const normalized = String(mode || '').toLowerCase();
  if (!['off', 'track', 'queue'].includes(normalized)) {
    throw new Error('Loop mode must be "off", "track", or "queue".');
  }
  loopMode = normalized;
  return loopMode;
}

function setAutoPlay(enabled) {
  autoPlay = Boolean(enabled);
  return autoPlay;
}

function skipSong() {
  if (!currentTrack) return null;
  const skipped = currentTrack.title;
  killActiveProcesses();
  currentTrack = null;
  player.stop(true);
  return skipped;
}

function stopMusic() {
  queue.length = 0;
  currentTrack = null;
  lastPlayedTrack = null;
  killActiveProcesses();
  player.stop(true);
}

function getQueueStatus() {
  return {
    current: currentTrack,
    upcoming: [...queue],
    loopMode,
    autoPlay
  };
}

module.exports = {
  enqueueSong,
  skipSong,
  stopMusic,
  getQueueStatus,
  setLoopMode,
  setAutoPlay
};
